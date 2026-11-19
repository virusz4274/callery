import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import type { RetiredWalletReview } from '@/lib/billing/financial-review';
import { reconcileRefundedPrincipal } from '@/lib/billing/retail-wallet';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, BillingBusyError, withBillingLease } from './billing-lock';
import { getBillingAccount, ledgerKey } from './ledger';
import { stripeObjectId } from './objects';
import type { PrepaidTopup } from './prepaid-topup';

export type StripeReversalReads = Pick<Stripe, 'charges' | 'disputes' | 'refunds'>;

export interface RetiredStripeReversalInput {
    subject: string;
    authorizationId: string;
    customer: string;
    chargeId: string;
    eventId: string;
    isDispute: boolean;
}

export async function readRetiredStripeChargeReversals(stripe: StripeReversalReads, charge: Stripe.Charge, intent: string, checkDisputes: boolean) {
    const [refunds, disputes] = await Promise.all([
        stripe.refunds.list({ charge: charge.id, limit: 100 }),
        checkDisputes || charge.disputed ? stripe.disputes.list({ charge: charge.id, limit: 100 }) : null,
    ]);
    const matchesCharge = (row: Stripe.Refund | Stripe.Dispute) => Boolean(row.id) && stripeObjectId(row.charge) === charge.id
        && (!row.payment_intent || stripeObjectId(row.payment_intent) === intent) && row.currency === 'usd'
        && Number.isSafeInteger(row.amount) && row.amount > 0 && row.amount <= charge.amount_captured;
    if (refunds.has_more || disputes?.has_more || (charge.disputed && !disputes?.data.length)
        || refunds.data.some(row => !matchesCharge(row)) || disputes?.data.some(row => !matchesCharge(row) || row.livemode !== charge.livemode)
        || new Set(refunds.data.map(row => row.id)).size !== refunds.data.length) return null;

    const refunded = refunds.data.filter(row => row.status === 'succeeded');
    const amountMinor = refunded.reduce((total, row) => total + row.amount, 0);
    if (amountMinor > charge.amount_captured || amountMinor > charge.amount_refunded) return null;
    return {
        amountMicros: amountMinor * 10_000,
        refundIds: refunded.map(row => row.id).sort(),
        lostDispute: Boolean(disputes?.data.some(row => row.status === 'lost')),
        disputed: Boolean(disputes?.data.some(row => !['won', 'lost', 'warning_closed'].includes(row.status))),
        pending: refunds.data.some(row => row.status !== 'succeeded' && row.status !== 'canceled' && row.status !== 'failed'),
        unmatchedChargeRefund: charge.amount_refunded > amountMinor,
    };
}

/** Reconcile an original Stripe deposit inside the same wallet that carried it to Dodo. */
export async function reconcileRetiredWalletReversal(db: Db, stripe: StripeReversalReads, input: RetiredStripeReversalInput) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const migration = user.billingMigration;
        if (migration?.state !== 'applied' || migration.authorizationId !== input.authorizationId
            || !migration.walletRetirementReviewId || migration.retiredStripe.stripeCustomerId !== input.customer) return { status: 'unrelated' } as const;
        const charge = await stripe.charges.retrieve(input.chargeId);
        if (charge.id !== input.chargeId || charge.livemode !== (migration.sourceScope.environment === 'live')
            || stripeObjectId(charge.customer) !== input.customer) throw new Error('The reversed Stripe charge does not match the retired wallet owner.');
        const intent = stripeObjectId(charge.payment_intent);
        if (!intent) return { status: 'unrelated' } as const;
        const topups = await db.collection<PrepaidTopup>('billing_prepaid_topups').find({
            authSubject: user.authSubject, customerId: input.customer, paymentIntentId: intent, state: 'complete',
        }).limit(2).toArray();
        if (!topups.length) return { status: 'unrelated' } as const;

        const original = getBillingAccount(user), account = structuredClone(original);
        const deposit = topups[0];
        const lots = Object.values(account.fundingLots).filter(lot => lot.kind === 'prepaid' && lot.source === 'stripe' && lot.reference === deposit.creditGrantId);
        const lot = lots[0];
        const consistent = topups.length === 1 && lots.length === 1 && charge.paid && charge.status === 'succeeded'
            && charge.currency === 'usd' && deposit.currency === 'usd' && Number.isSafeInteger(deposit.amountMinor)
            && deposit.amountMinor > 0 && charge.amount_captured === deposit.amountMinor && lot.amountMicros === deposit.amountMinor * 10_000
            && Number.isSafeInteger(charge.amount_refunded) && charge.amount_refunded >= 0 && charge.amount_refunded <= charge.amount_captured;
        let retryableFailure: unknown;
        const proof = consistent ? await readRetiredStripeChargeReversals(stripe, charge, intent, input.isDispute).catch(error => {
            retryableFailure = error;
            return null;
        }) : null;
        let review: RetiredWalletReview | undefined;
        if (!proof) review = { reason: 'unverified', evidenceId: input.eventId };
        else {
            const { consumedMicros, reservedMicros } = reconcileRefundedPrincipal(account, lot, proof.amountMicros);
            if (proof.refundIds.length) lot.reversalReceipts = [...new Set([...(lot.reversalReceipts ?? []), ...proof.refundIds])];
            const reason = consumedMicros ? 'consumed_wallet_value' : reservedMicros ? 'reserved_wallet_value'
                : proof.lostDispute ? 'lost_dispute' : proof.disputed ? 'disputed'
                : proof.pending ? 'pending_refund' : proof.unmatchedChargeRefund ? 'unverified' : undefined;
            if (reason) review = { reason, evidenceId: input.eventId, ...(consumedMicros ? { debtMicros: consumedMicros } : {}) };
        }
        const key = ledgerKey(intent), prior = original.retiredWalletReviews?.[key];
        if (review && prior?.reason === review.reason && prior.debtMicros === review.debtMicros) review = prior;
        if (review) (account.retiredWalletReviews ??= {})[key] = review;
        else if (prior) {
            delete account.retiredWalletReviews![key];
            if (!Object.keys(account.retiredWalletReviews!).length) delete account.retiredWalletReviews;
        }
        if (!isDeepStrictEqual(original, account)) {
            const users = db.collection<User>(Collections.USERS);
            const collection = await users.findOne({ _id: user._id }) ? users : db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
            const result = await collection.updateOne({
                ...billingFence(user, owner), billingMigration: migration,
                ...(user.billingAccount ? { 'billingAccount.revision': original.revision } : { billingAccount: { $exists: false } }),
            }, { $set: { billingAccount: { ...account, revision: original.revision + 1 }, updatedAt: new Date() } });
            if (!result.matchedCount) throw new BillingBusyError();
        }
        if (retryableFailure) throw retryableFailure;
        if (review) return { status: 'review', reason: review.reason } as const;
        return { status: proof?.amountMicros ? 'applied' : 'cleared' } as const;
    });
}
