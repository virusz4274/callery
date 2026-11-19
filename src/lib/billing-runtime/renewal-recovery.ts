import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { expectedRenewalTarget } from '@/lib/billing/renewal-boundary';
import { sameExternalReference, type LocalRenewalRecovery } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError, type PaymentProviderAdapter, type RenewalRecoveryTarget } from '@/lib/billing/providers/contract';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { RenewalRecoveryStatus } from '@/lib/billing/public-types';
import { withBillingLease, billingFence, BillingBusyError } from './account-lock';
import { applyLocalPaymentChange } from './fulfillment';
import { isPendingLocalPlanChange } from './scheduled-plan-change';

const quoteLifetime = 5 * 60_000;

export function dodoRenewalRetryEnabled(environment: string | undefined, settings = process.env) {
    return environment === 'test' && settings.DODO_PAYMENTS_TEST_RENEWAL_RETRY_ENABLED === 'true';
}

function renewalTarget(user: User, now: Date): RenewalRecoveryTarget | undefined {
    const account = user.localBilling;
    const start = account?.paidThrough?.end;
    if (!account?.subscription || account.subscription.provider !== 'dodo' || account.source !== 'subscription' || account.state !== 'active'
        || account.terms.interval === 'lifetime' || !start || start > now || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
        || user.billingRecovery?.purgingAt || account.cancelAtPeriodEnd || isPendingLocalPlanChange(account.planChange)
        || (account.pendingRenewal && account.pendingRenewal.adverse !== 'refunded')
        || hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(user.billingAccount)) return;
    return expectedRenewalTarget(account);
}

function currentRecovery(user: User, target: RenewalRecoveryTarget | undefined) {
    const operation = user.localBilling?.renewalRecovery;
    return operation && target && operation.target.startsAt === target.startsAt && operation.target.endsAt === target.endsAt
        && operation.target.principal.currency === target.principal.currency && operation.target.principal.amountMinor === target.principal.amountMinor
        && sameExternalReference(operation.target.customer, target.customer) && sameExternalReference(operation.target.subscription, target.subscription)
        && sameExternalReference(operation.target.offer, target.offer) ? operation : undefined;
}

function publicQuote(operation: LocalRenewalRecovery): RenewalRecoveryStatus {
    return {
        state: 'ready', id: operation.id, amountMinor: operation.quote.due.amountMinor, currency: operation.quote.due.currency,
        startsAt: operation.target.startsAt, endsAt: operation.target.endsAt, expiresAt: operation.expiresAt.toISOString(),
    };
}

export function publicRenewalRecovery(user: User, canStart: boolean, now = new Date()): RenewalRecoveryStatus | undefined {
    const target = renewalTarget(user, now);
    const operation = currentRecovery(user, target);
    if (operation && operation.state !== 'quoted') return { state: operation.state === 'declined' ? 'declined' : 'pending' };
    if (!target || !canStart) return;
    return operation && operation.expiresAt > now ? publicQuote(operation) : { state: 'available' };
}

function recoveryAdapter(adapter: PaymentProviderAdapter, target: RenewalRecoveryTarget) {
    assertProviderReference(adapter.scope, 'customer', target.customer);
    assertProviderReference(adapter.scope, 'subscription', target.subscription);
    assertProviderReference(adapter.scope, 'offer', target.offer);
    if (adapter.scope.provider !== 'dodo' || adapter.scope.environment !== 'test' || !adapter.renewalRecovery) {
        throw new PaymentProviderError('unsupported', 'Manual renewal retry is unavailable for this account.');
    }
    return adapter.renewalRecovery;
}

function priorOperation(user: User, now: Date): { target: RenewalRecoveryTarget; previous?: LocalRenewalRecovery } {
    const target = renewalTarget(user, now);
    if (!target) throw new PaymentProviderError('unsupported', 'There is no overdue renewal eligible for this action.');
    return { target, previous: currentRecovery(user, target) };
}

async function saveRecovery(db: Db, user: User, owner: string, operation: LocalRenewalRecovery | undefined) {
    const updated = await db.collection<User>(Collections.USERS).updateOne({
        ...billingFence(user, owner), localBilling: user.localBilling,
        billingReview: user.billingReview ?? { $exists: false }, teamInvitationPending: { $ne: true },
        ...(user.billingAccount ? { 'billingAccount.revision': user.billingAccount.revision } : { billingAccount: { $exists: false } }),
    }, operation
        ? { $set: { 'localBilling.renewalRecovery': operation, updatedAt: new Date() } }
        : { $unset: { 'localBilling.renewalRecovery': '' } });
    if (!updated.matchedCount) throw new BillingBusyError();
}

export async function previewRenewalRecovery(db: Db, adapter: PaymentProviderAdapter, subject: string, now = new Date()): Promise<RenewalRecoveryStatus> {
    return withBillingLease(db, subject, async (user, owner) => {
        const { target, previous } = priorOperation(user, now);
        const provider = recoveryAdapter(adapter, target);
        if (previous && previous.state !== 'quoted') return { state: previous.state === 'declined' ? 'declined' : 'pending' };
        const observed = await provider.quote(target);
        if (observed.state !== 'ready') {
            if (previous) await saveRecovery(db, user, owner, undefined);
            return observed;
        }
        assertProviderReference(adapter.scope, 'invoice', observed.quote.invoice);
        assertProviderReference(adapter.scope, 'payment', observed.quote.failedPayment);
        if (observed.quote.due.currency !== target.principal.currency || !Number.isSafeInteger(observed.quote.due.amountMinor)
            || observed.quote.due.amountMinor < target.principal.amountMinor || !Number.isSafeInteger(observed.quote.sendsUsed)
            || observed.quote.sendsUsed < 0 || target.principal.amountMinor <= 0) {
            throw new PaymentProviderError('invalid_response', 'The overdue renewal amount could not be verified.');
        }
        const operation: LocalRenewalRecovery = { id: randomUUID(), state: 'quoted', target, quote: observed.quote,
            expiresAt: new Date(now.valueOf() + quoteLifetime) };
        await saveRecovery(db, user, owner, operation);
        return publicQuote(operation);
    });
}

export async function confirmRenewalRecovery(db: Db, adapter: PaymentProviderAdapter, subject: string, operationId: string, now = new Date()): Promise<RenewalRecoveryStatus> {
    return withBillingLease(db, subject, async (user, owner) => {
        const { target, previous } = priorOperation(user, now);
        if (!previous || previous.id !== operationId) throw new PaymentProviderError('invalid_request', 'Review the exact renewal before confirming payment.');
        if (previous.state !== 'quoted') return { state: previous.state === 'declined' ? 'declined' : 'pending' };
        if (previous.expiresAt <= now) throw new PaymentProviderError('invalid_request', 'This confirmation expired. Review the renewal again.');
        const provider = recoveryAdapter(adapter, target);
        const submitting: LocalRenewalRecovery = { ...previous, state: 'submitting', confirmedAt: now };
        await saveRecovery(db, user, owner, submitting);
        // From this point onward an uncertain submission remains fenced. Only a
        // provider response known to precede the first write can clear it.
        let retryPayment;
        const pendingUser = { ...user, localBilling: { ...user.localBilling!, renewalRecovery: submitting } };
        try {
            retryPayment = await provider.retry(target, previous.quote);
            assertProviderReference(adapter.scope, 'payment', retryPayment);
            if (sameExternalReference(retryPayment, previous.quote.failedPayment)) return { state: 'pending' };
        } catch (error) {
            if (error instanceof PaymentProviderError && ['preflight_failed', 'unsupported', 'invalid_request'].includes(error.code)) {
                await saveRecovery(db, pendingUser, owner, undefined);
                throw error;
            }
            return { state: 'pending' };
        }
        await saveRecovery(db, pendingUser, owner, { ...submitting, state: 'submitted', retryPayment });
        return { state: 'pending' };
    });
}

/** Read settlement of the exact saved invoice. An uncertain response never resubmits its charge. */
export async function reconcileRenewalRecovery(db: Db, adapter: PaymentProviderAdapter, user: User, now = new Date()): Promise<RenewalRecoveryStatus | undefined> {
    const account = user.localBilling;
    const stored = account?.renewalRecovery;
    if (!stored || stored.state === 'quoted') return;
    if (account?.paidThrough && account.paidThrough.start.valueOf() === Date.parse(stored.target.startsAt)
        && account.paidThrough.end.valueOf() === Date.parse(stored.target.endsAt)) return { state: 'paid' };
    const target = renewalTarget(user, now);
    const operation = currentRecovery(user, target);
    if (!target || !operation) return;
    const provider = recoveryAdapter(adapter, target);
    const observed = await provider.inspect(target, operation.quote.invoice);
    const result = operation.retryPayment && observed.payments.find(payment => sameExternalReference(payment.ref, operation.retryPayment));
    if (!observed.paid) {
        if (!result || (result.status !== 'failed' && result.status !== 'canceled')) {
            return { state: operation.state === 'declined' ? 'declined' : 'pending' };
        }
        if (operation.state !== 'declined') {
            await db.collection<User>(Collections.USERS).updateOne({
                _id: user._id, localBilling: account, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
            }, { $set: { 'localBilling.renewalRecovery.state': 'declined' } });
        }
        return { state: 'declined' };
    }
    const succeeded = observed.payments.filter(payment => payment.status === 'succeeded');
    if (succeeded.length !== 1) return { state: 'pending' };
    const ref = succeeded[0].ref;
    assertProviderReference(adapter.scope, 'payment', ref);
    const evidence = await adapter.retrievePayment(ref);
    const [period] = evidence.servicePeriods;
    if (!sameExternalReference(ref, evidence.payment) || !sameExternalReference(target.customer, evidence.customer)
        || evidence.invoiceReference !== operation.quote.invoice.id || evidence.kind !== 'renewal' || evidence.status !== 'succeeded'
        || evidence.reversals !== 'none' || evidence.netMinor !== target.principal.amountMinor
        || evidence.total.currency !== operation.quote.due.currency || evidence.total.amountMinor !== operation.quote.due.amountMinor
        || evidence.servicePeriods.length !== 1 || !sameExternalReference(period.subscription, target.subscription)
        || Date.parse(period.startsAt) !== Date.parse(target.startsAt) || Date.parse(period.endsAt) !== Date.parse(target.endsAt)) {
        return { state: 'pending' };
    }
    await applyLocalPaymentChange(db, adapter, evidence, providerPurchaseReceiptId(ref, 'wallet_topup'), now);
    const updated = await db.collection<User>(Collections.USERS).findOne({ authSubject: user.authSubject });
    return { state: sameExternalReference(updated?.localBilling?.paidThrough?.payment, ref) ? 'paid' : 'pending' };
}
