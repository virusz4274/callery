import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { sameExternalReference } from '@/lib/billing/local-account';
import type { RetiredLifetimeReview } from '@/lib/billing/financial-review';
import type { StripeLifetimePaymentEvidence } from '@/lib/billing-runtime/migration-types';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, BillingBusyError, withBillingLease } from './billing-lock';
import { getBillingAccount } from './ledger';
import { stripeObjectId } from './objects';
import { readRetiredStripeChargeReversals, type RetiredStripeReversalInput, type StripeReversalReads } from './retired-wallet-reversal';

export type StripeLifetimeReversalReads = StripeReversalReads & Partial<Pick<Stripe, 'invoices' | 'creditNotes'>>;
type LifetimeReversalInput = RetiredStripeReversalInput & { creditNoteId?: string };

async function hasOriginalInvoiceCredit(stripe: StripeLifetimeReversalReads, source: StripeLifetimePaymentEvidence, customer: string,
    observedCreditNote?: string) {
    if (!source.invoice) return false;
    if (!stripe.invoices || !stripe.creditNotes) throw new Error('The retired Lifetime invoice evidence needs reconciliation.');
    const invoiceId = source.invoice.id;
    const [invoice, notes] = await Promise.all([stripe.invoices.retrieve(invoiceId), stripe.creditNotes.list({ invoice: invoiceId, limit: 30 })]);
    const live = source.payment.environment === 'live';
    if (invoice.id !== invoiceId || invoice.livemode !== live || stripeObjectId(invoice.customer) !== customer || invoice.currency !== 'usd'
        || invoice.status !== 'paid' || invoice.amount_paid !== source.amountMinor
        || (invoice.metadata?.billingOperationId || invoice.parent?.subscription_details?.metadata?.billingOperationId) !== source.invoice.conversionOperationId
        || notes.has_more !== false || notes.data.length > 30 || new Set(notes.data.map(note => note.id)).size !== notes.data.length
        || observedCreditNote && !notes.data.some(note => note.id === observedCreditNote)
        || notes.data.some(note => stripeObjectId(note.invoice) !== invoiceId || stripeObjectId(note.customer) !== customer || note.livemode !== live
            || note.currency !== 'usd' || !['issued', 'void'].includes(note.status) || !Number.isSafeInteger(note.pre_payment_amount)
            || !Number.isSafeInteger(note.post_payment_amount) || note.pre_payment_amount < 0 || note.post_payment_amount < 0)) {
        throw new Error('The original Lifetime invoice credit evidence is incomplete.');
    }
    const issued = notes.data.filter(note => note.status === 'issued');
    if (issued.reduce((amount, note) => amount + note.pre_payment_amount, 0) !== invoice.pre_payment_credit_notes_amount
        || issued.reduce((amount, note) => amount + note.post_payment_amount, 0) !== invoice.post_payment_credit_notes_amount) {
        throw new Error('The original Lifetime invoice credit amounts do not reconcile.');
    }
    return issued.length > 0;
}

async function observeLifetimeReversal(stripe: StripeLifetimeReversalReads, source: StripeLifetimePaymentEvidence, input: LifetimeReversalInput) {
    const charge = await stripe.charges.retrieve(input.chargeId);
    if (charge.id !== input.chargeId || charge.livemode !== (source.payment.environment === 'live')
        || stripeObjectId(charge.customer) !== input.customer || stripeObjectId(charge.payment_intent) !== source.payment.id) {
        throw new Error('The Stripe charge does not match the retired Lifetime purchase.');
    }
    if (!charge.paid || charge.status !== 'succeeded' || charge.currency !== 'usd' || source.currency !== 'USD'
        || !Number.isSafeInteger(source.amountMinor) || source.amountMinor <= 0 || charge.amount_captured !== source.amountMinor
        || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 || charge.amount_refunded > charge.amount_captured) return [null, false] as const;
    return Promise.all([readRetiredStripeChargeReversals(stripe, charge, source.payment.id, input.isDispute),
        hasOriginalInvoiceCredit(stripe, source, input.customer, input.creditNoteId)]);
}

/** Re-read the original payment. Keep the ownership record and pause new work if its funding is in doubt. */
export async function reconcileRetiredLifetimeReversal(db: Db, stripe: StripeLifetimeReversalReads, input: LifetimeReversalInput) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const migration = user.billingMigration, local = user.localBilling;
        if (migration?.state !== 'applied' || migration.sourceKind !== 'lifetime' || migration.authorizationId !== input.authorizationId
            || migration.retiredStripe.stripeCustomerId !== input.customer || migration.sourceLifetimePayment.chargeId !== input.chargeId
            || local?.source !== 'lifetime' || local.contractId !== migration.destinationContractId
            || !sameExternalReference(local.initialPayment, migration.sourceLifetimePayment.payment)
            || !sameExternalReference(local.customer, migration.destinationCustomer)) return { status: 'unrelated' } as const;

        const source = migration.sourceLifetimePayment;
        const validScope = source.payment.provider === 'stripe' && source.payment.merchantAccount === migration.sourceScope.merchantAccount
            && source.payment.environment === migration.sourceScope.environment;
        let retryableFailure: unknown;
        const [proof, credited] = validScope ? await observeLifetimeReversal(stripe, source, input)
            .catch(error => { retryableFailure = error; return [null, false] as const; }) : [null, false] as const;
        const account = getBillingAccount(user), prior = account.retiredLifetimeReview;
        let reason: RetiredLifetimeReview['reason'] | undefined;
        if (!proof) reason = 'unverified';
        else if (proof.amountMicros) reason = 'refunded';
        else if (proof.lostDispute) reason = 'lost_dispute';
        else if (proof.disputed) reason = 'disputed';
        else if (proof.pending) reason = 'pending_refund';
        else if (proof.unmatchedChargeRefund) reason = 'unverified';
        else if (credited) reason = 'credited';
        // A confirmed loss remains a review even if a later provider list no longer contains the original reversal.
        if (prior?.reason === 'refunded' || prior?.reason === 'lost_dispute') reason = prior.reason;

        if (reason !== prior?.reason) {
            if (reason) account.retiredLifetimeReview = { reason, evidenceId: input.eventId };
            else delete account.retiredLifetimeReview;
            const users = db.collection<User>(Collections.USERS);
            const collection = await users.findOne({ _id: user._id }) ? users : db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
            const result = await collection.updateOne({
                ...billingFence(user, owner), billingMigration: migration, localBilling: local,
                ...(user.billingAccount ? { 'billingAccount.revision': account.revision } : { billingAccount: { $exists: false } }),
            }, { $set: { billingAccount: { ...account, revision: account.revision + 1 }, updatedAt: new Date() } });
            if (!result.matchedCount) throw new BillingBusyError();
        }
        if (retryableFailure) throw retryableFailure;
        return reason ? { status: 'review', reason } as const : { status: 'cleared' } as const;
    });
}
