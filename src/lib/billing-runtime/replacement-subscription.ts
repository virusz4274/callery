import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { immediateUpgradeInProgress } from '@/lib/billing/immediate-upgrade-state';
import { sameExternalReference, type LocalBillingAccount, type ReplacementSubscriptionCheckout } from '@/lib/billing/local-account';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { findActiveReplacementPurchase, hasUnresolvedProviderPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { PaymentProviderError, type ExternalReference, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, withBillingLease } from './account-lock';
import type { ConfiguredDodoRuntime } from './dodo-config';
import { isPendingLocalPlanChange } from './scheduled-plan-change';
import { isOwnedTerminalSubscription, verifyClosedSubscription as verifyReplacementSource } from './subscription-closure-proof';

export { verifyClosedSubscription as verifyReplacementSource } from './subscription-closure-proof';

const unavailable = (message: string) => new PaymentProviderError('unsupported', message);
const sourceHistory = 'billing_replaced_subscriptions';
const hostedSessionMs = 24 * 60 * 60_000;

function eligibleSubscription(user: User, now: Date) {
    const account = user.localBilling, coverage = account?.paidThrough;
    const automatic = user.localAutomaticTopup;
    if (user.billingProviderSelection !== 'dodo' || user.billingEntitlement?.source !== 'subscription'
        || account?.source !== 'subscription' || !account.subscription || !coverage || account.state === 'review' || !(coverage.end <= now)
        || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
        || hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(user.billingAccount) || user.billingAccount?.walletRefund
        || user.stripeSubscriptionId || user.pendingCheckout || user.billingOperation || user.billingMigrationActiveCutover
        || immediateUpgradeInProgress(user.billingImmediateUpgrade) || account.lifetimeConversion || isPendingLocalPlanChange(account.planChange)
        || account.renewalRecovery?.state === 'submitted' || account.renewalRecovery?.state === 'submitting'
        || automatic?.charge || automatic?.enrollment || automatic?.closedAccountCharge && !automatic.closedAccountCharge.confirmedRefund) return;
    return { account, coverage, subscription: account.subscription };
}

function snapshotSource(verified: NonNullable<ReturnType<typeof eligibleSubscription>>): ReplacementSubscriptionCheckout {
    const { account, subscription, coverage } = verified;
    return {
        sourceContractId: account.contractId, sourceSubscription: subscription, sourceOffer: account.offer,
        sourceInitialPayment: account.initialPayment, sourceCoverage: {
            startsAt: coverage.start.toISOString(), endsAt: coverage.end.toISOString(), payment: coverage.payment,
        },
    };
}

export function matchesReplacementSource(user: User, source: ReplacementSubscriptionCheckout, customer: ExternalReference<'customer'>, now = new Date()) {
    const local = eligibleSubscription(user, now);
    return Boolean(local && local.account.contractId === source.sourceContractId && sameExternalReference(local.account.customer, customer)
        && sameExternalReference(local.subscription, source.sourceSubscription) && sameExternalReference(local.account.offer, source.sourceOffer)
        && sameExternalReference(local.account.initialPayment, source.sourceInitialPayment)
        && sameExternalReference(local.coverage.payment, source.sourceCoverage.payment)
        && +local.coverage.start === Date.parse(source.sourceCoverage.startsAt) && +local.coverage.end === Date.parse(source.sourceCoverage.endsAt));
}

async function resumableReplacement(runtime: ConfiguredDodoRuntime, user: User, pending: NonNullable<Awaited<ReturnType<typeof findActiveReplacementPurchase>>>, now: Date) {
    const account = user.localBilling!;
    const { status, checkout } = pending;
    if (!status.url || !checkout || +pending.createdAt + hostedSessionMs <= +now
        || !matchesReplacementSource(user, pending.source, account.customer, now)) return;
    const current = await runtime.adapter.retrieveCheckout(checkout);
    if (!sameExternalReference(current.checkout, checkout) || current.closedWithoutPayment || current.status === 'succeeded'
        || current.expiresAt && !(Date.parse(current.expiresAt) > +now)) return;
    if (status.status === 'checkout_ready') {
        if (current.status !== 'pending' || current.payment) return;
    } else {
        if (!current.payment || !sameExternalReference(current.payment, pending.payment)) return;
        const payment = await runtime.adapter.retrievePayment(current.payment);
        if (!sameExternalReference(payment.payment, current.payment) || !sameExternalReference(payment.customer, account.customer)
            || !sameExternalReference(payment.checkout, checkout) || payment.customerActionUrl !== status.url
            || !['action_required', 'failed', 'canceled'].includes(payment.status) || payment.reversals !== 'none') return;
    }
    return await verifyReplacementSource(runtime.adapter, account) ? status.url : undefined;
}

export async function readReplacementSubscription(db: Db, user: User, runtime: ConfiguredDodoRuntime | null, now = new Date()):
Promise<{ available: boolean; purchase?: ProviderPurchaseStatus } | undefined> {
    const account = user.localBilling;
    if (account?.source !== 'subscription' || account.customer.provider !== 'dodo' || !(account.paidThrough && account.paidThrough.end <= now)) return;
    const pending = await findActiveReplacementPurchase(user.authSubject, account.contractId, db);
    if (pending) {
        const { url: _url, ...status } = pending.status;
        const url = runtime && await resumableReplacement(runtime, user, pending, now).catch(() => undefined);
        return { available: false, purchase: { ...status, ...(url ? { url } : {}) } };
    }
    // Discover terminal availability with one read. Collection always verifies the full scoped payment history.
    const available = Boolean(eligibleSubscription(user, now) && runtime?.collectionEnabled && runtime.adapter.recurring
        && runtime.publication?.offers.some(offer => offer.interval !== 'lifetime') && !(await hasUnresolvedProviderPurchase(db, user.authSubject))
        && await runtime.adapter.recurring.retrieve(account.subscription!).then(remote => isOwnedTerminalSubscription(remote, account)).catch(() => false));
    return { available };
}

export async function startDodoReplacementCheckout(db: Db, runtime: ConfiguredDodoRuntime | null, subject: string,
    planKey: string, catalogVersion: string, urls: { success: string; cancel: string }, now = new Date()) {
    return withBillingLease(db, subject, async (user, owner) => {
        const local = eligibleSubscription(user, now);
        if (!runtime || !local) throw unavailable('The previous subscription must end and any outstanding payment must be resolved first.');
        const pending = await findActiveReplacementPurchase(subject, local.account.contractId, db);
        if (pending) {
            const { url: _url, ...status } = pending.status;
            const url = await resumableReplacement(runtime, user, pending, now);
            return { ...status, ...(url ? { url } : {}) };
        }
        if (!runtime.collectionEnabled || !runtime.publication || await hasUnresolvedProviderPurchase(db, subject)
            || !await verifyReplacementSource(runtime.adapter, local.account)) {
            throw unavailable('The previous subscription and any outstanding payment must be resolved before you can pay again.');
        }
        const target = findPublishedOffer(runtime.publication, planKey, catalogVersion);
        if (target.interval === 'lifetime') throw unavailable('Choose a recurring subscription.');
        const source = snapshotSource(local), operationId = randomUUID();
        const redirect = (url: string) => {
            const target = new URL(url);
            target.searchParams.delete('success');
            target.searchParams.delete('canceled');
            target.searchParams.set('paymentOperation', operationId);
            return target.href;
        };
        return startProviderPurchase({ subject, offerVersion: target.catalogVersion, terms: { ...target, replacement: source }, request: {
            purpose: 'subscription', operationId, offer: target.offer, customer: local.account.customer, price: target.price, interval: target.interval,
            returnUrl: redirect(urls.success), cancelUrl: redirect(urls.cancel),
        } }, { db, adapter: runtime.adapter, beforeCheckout: async () => {
            const current = await db.collection<User>(Collections.USERS).findOne({ ...billingFence(user, owner), localBilling: local.account });
            if (!current || !matchesReplacementSource(current, source, local.account.customer)) {
                throw new PaymentProviderError('preflight_failed', 'The previous subscription changed before checkout.');
            }
        } });
    });
}

interface ArchivedSource {
    _id: string;
    subject: string;
    source: LocalBillingAccount;
    replacementContractId: string;
    archivedAt: Date;
}

function scopedHash(ref: ExternalReference) {
    return createHash('sha256').update(JSON.stringify([ref.provider, ref.merchantAccount, ref.environment, ref.id])).digest('hex');
}

/** Save historical evidence before swapping the active account. The source is retired only after the swap. */
export async function retainReplacedSubscription(db: Db, subject: string, source: LocalBillingAccount, replacementContractId: string) {
    const rows = db.collection<ArchivedSource>(sourceHistory), _id = scopedHash(source.subscription!);
    await rows.updateOne({ _id }, { $setOnInsert: { subject, source, replacementContractId, archivedAt: new Date() } }, { upsert: true });
    const saved = await rows.findOne({ _id });
    if (saved?.subject !== subject || saved.source.contractId !== source.contractId || saved.replacementContractId !== replacementContractId
        || !sameExternalReference(saved.source.customer, source.customer)) throw unavailable('The old subscription history has conflicting ownership.');
}

/** Financial changes on a retired subscription never apply coverage to its replacement. */
export async function recordReplacedSubscriptionPayment(db: Db, payment: PaymentSnapshot) {
    if (!['subscription_start', 'renewal', 'plan_change'].includes(payment.kind)) return false;
    const subscription = payment.subscription ?? (payment.servicePeriods.length === 1 ? payment.servicePeriods[0].subscription : undefined);
    if (!subscription) return false;
    const archived = await db.collection<ArchivedSource>(sourceHistory).findOne({ _id: scopedHash(subscription) });
    if (!archived || !sameExternalReference(archived.source.subscription, subscription)
        || !sameExternalReference(archived.source.customer, payment.customer)) return false;
    const match = { authSubject: archived.subject };
    const account = await db.collection<User>(Collections.USERS).findOne(match) ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(match);
    if (!account?.localBilling || account.localBilling.contractId === archived.source.contractId) return false;
    const laterPayment = payment.status === 'succeeded' && payment.servicePeriods.some(period => Date.parse(period.endsAt) > +archived.source.paidThrough!.end);
    if (laterPayment || payment.reversals !== 'none' || payment.reversalDetails?.length) {
        const now = new Date();
        await db.collection<{ _id: string }>('billing_replaced_subscription_payments').updateOne({ _id: scopedHash(payment.payment) }, {
            $setOnInsert: { subject: archived.subject, subscription, payment: payment.payment, firstObservedAt: now },
            $set: { total: payment.total, status: payment.status, reversals: payment.reversals, reversalDetails: payment.reversalDetails ?? [],
                laterPayment, lastObservedAt: now },
        }, { upsert: true });
    }
    return true;
}
