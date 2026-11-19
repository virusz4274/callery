import { sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { PaymentProviderAdapter, PaymentSnapshot, SubscriptionSnapshot } from '@/lib/billing/providers/contract';

function matchesTerminalSubscription(remote: SubscriptionSnapshot, account: LocalBillingAccount) {
    return remote.status === 'ended' && remote.terminalForReplacement === true && !remote.scheduledChange
        && sameExternalReference(remote.subscription, account.subscription) && sameExternalReference(remote.customer, account.customer)
        && sameExternalReference(remote.offer, account.offer) && remote.interval === account.terms.interval;
}

export function isOwnedTerminalSubscription(remote: SubscriptionSnapshot, account: LocalBillingAccount) {
    return matchesTerminalSubscription(remote, account)
        && Boolean(account.paidThrough && Date.parse(remote.nextBillingAt) <= +account.paidThrough.end);
}

export function isFullyRefundedPayment(payment: PaymentSnapshot) {
    const details = (payment.reversalDetails ?? []).filter(item => item.status !== 'cleared');
    const [refund] = details;
    return payment.reversals === 'full' && details.length === 1 && refund.reference.kind === 'refund'
        && refund.status === 'reversed' && refund.full === true && refund.amount?.currency === payment.total.currency
        && refund.amount.amountMinor === payment.netMinor && refund.reference.provider === payment.payment.provider
        && refund.reference.environment === payment.payment.environment && refund.reference.merchantAccount === payment.payment.merchantAccount;
}

/** An ended contract alone does not prove that the old renewal cannot still collect. */
export async function verifyClosedSubscription(adapter: PaymentProviderAdapter, account: LocalBillingAccount, now = new Date()) {
    return !(await closedSubscriptionReview(adapter, account, now));
}

export async function closedSubscriptionReview(adapter: PaymentProviderAdapter, account: LocalBillingAccount, now: Date,
    { allowRefundedLateRenewal = false } = {}) {
    const { subscription, paidThrough, customer } = account;
    const unverified = 'renewal_history_unverified';
    if (!subscription || !paidThrough || !Number.isFinite(+paidThrough.start) || !Number.isFinite(+paidThrough.end)
        || paidThrough.start >= paidThrough.end || paidThrough.end > now || !adapter.recurring || !adapter.paymentHistory
        || !sameExternalReference(subscription, { ...adapter.scope, kind: 'subscription', id: subscription.id })) return unverified;
    const terminal = await adapter.recurring.retrieve(subscription);
    if (!matchesTerminalSubscription(terminal, account)
        || (!allowRefundedLateRenewal && !(Date.parse(terminal.nextBillingAt) <= +paidThrough.end))) return unverified;
    const successfulInvoices = new Set<string>(), unsuccessful: PaymentSnapshot[] = [], seen = new Set<string>();
    const deadline = Date.now() + 20_000;
    let currentPaymentVerified = false;
    let lastVerifiedPeriodEnd = +paidThrough.end;
    const staged = account.pendingRenewal;
    if (staged) {
        if (!sameExternalReference(staged.payment, { ...adapter.scope, kind: 'payment', id: staged.payment.id })
            || +staged.start !== +paidThrough.end || !Number.isFinite(+staged.end) || staged.end <= staged.start) return unverified;
        const returned = account.refundedEarlyRenewals?.[providerPurchaseReceiptId(staged.payment, 'subscription')];
        if (!allowRefundedLateRenewal && (staged.adverse !== 'refunded' || !returned || !sameExternalReference(returned.payment, staged.payment)
            || +returned.start !== +staged.start || +returned.end !== +staged.end)) return unverified;
        // The exact early capture can fall outside the retrospective history filter.
        const payment = await adapter.retrievePayment(staged.payment).catch(() => undefined);
        const period = payment?.servicePeriods[0];
        if (!payment || !period || !sameExternalReference(payment.payment, staged.payment) || !sameExternalReference(payment.customer, customer)
            || payment.status !== 'succeeded' || payment.kind !== 'renewal' || payment.servicePeriods.length !== 1
            || (payment.subscription && !sameExternalReference(payment.subscription, subscription))
            || !sameExternalReference(period.subscription, subscription) || Date.parse(period.startsAt) !== +staged.start
            || Date.parse(period.endsAt) !== +staged.end) return unverified;
        if (!isFullyRefundedPayment(payment)) return 'renewal_payment_after_closure';
        if (allowRefundedLateRenewal) lastVerifiedPeriodEnd = +staged.end;
        if (payment.invoiceReference) successfulInvoices.add(payment.invoiceReference);
    }
    let page: number | undefined = 0;
    for (let pages = 0; pages < 3 && page !== undefined; pages++) {
        if (Date.now() > deadline) return unverified;
        const result = await adapter.paymentHistory.list({ customer, subscription, since: new Date(+paidThrough.start - 7 * 86_400_000), limit: 16, page });
        if (result.payments.length > 16) return unverified;
        const payments = await Promise.all(result.payments.map(async ref => {
            if (!sameExternalReference(ref, { ...adapter.scope, kind: 'payment', id: ref.id })) return undefined;
            const payment = await adapter.retrievePayment(ref);
            return sameExternalReference(payment.payment, ref) && sameExternalReference(payment.customer, customer) ? payment : undefined;
        }));
        for (const payment of payments) {
            if (!payment || seen.has(payment.payment.id)) return unverified;
            seen.add(payment.payment.id);
            if ((payment.status === 'failed' || payment.status === 'canceled') && payment.invoiceReference
                && sameExternalReference(payment.subscription, subscription) && !payment.customerActionUrl && payment.reversals === 'none') {
                unsuccessful.push(payment);
                continue;
            }
            const [period] = payment.servicePeriods;
            if (payment.status !== 'succeeded' || !['subscription_start', 'renewal', 'plan_change'].includes(payment.kind)
                || payment.servicePeriods.length !== 1 || !sameExternalReference(period.subscription, subscription)
                || !(Date.parse(period.startsAt) < Date.parse(period.endsAt))) return unverified;
            const periodEnd = Date.parse(period.endsAt);
            const returned = account.refundedEarlyRenewals?.[providerPurchaseReceiptId(payment.payment, 'subscription')];
            if (returned && sameExternalReference(returned.payment, payment.payment)) {
                if (payment.kind !== 'renewal' || Date.parse(period.startsAt) !== +returned.start || periodEnd !== +returned.end
                    || !isFullyRefundedPayment(payment)) return unverified;
                if (payment.invoiceReference) successfulInvoices.add(payment.invoiceReference);
                continue;
            }
            if (periodEnd > +paidThrough.end) {
                if (!allowRefundedLateRenewal || payment.kind === 'subscription_start') return unverified;
                if (!isFullyRefundedPayment(payment)) return 'renewal_payment_after_closure';
                lastVerifiedPeriodEnd = Math.max(lastVerifiedPeriodEnd, periodEnd);
            } else if (payment.reversals !== 'none') return unverified;
            if (payment.invoiceReference) successfulInvoices.add(payment.invoiceReference);
            if (sameExternalReference(payment.payment, paidThrough.payment) && Date.parse(period.startsAt) === +paidThrough.start
                && periodEnd === +paidThrough.end) currentPaymentVerified = true;
        }
        if (result.nextPage !== undefined && result.nextPage !== page + 1) return unverified;
        page = result.nextPage;
    }
    if (page !== undefined || Date.now() > deadline) return unverified;
    if (!currentPaymentVerified) {
        // A paid period can begin long after capture. Preserve the same ownership
        // and settlement proof even when the payment falls outside list filters.
        const ref = paidThrough.payment;
        if (!sameExternalReference(ref, { ...adapter.scope, kind: 'payment', id: ref.id })) return unverified;
        const payment = await adapter.retrievePayment(ref).catch(() => undefined);
        const period = payment?.servicePeriods[0];
        if (!payment || !period || !sameExternalReference(payment.payment, ref) || !sameExternalReference(payment.customer, customer)
            || payment.status !== 'succeeded' || payment.reversals !== 'none' || !['subscription_start', 'renewal', 'plan_change'].includes(payment.kind)
            || payment.servicePeriods.length !== 1 || !sameExternalReference(period.subscription, subscription)
            || Date.parse(period.startsAt) !== +paidThrough.start || Date.parse(period.endsAt) !== +paidThrough.end) return unverified;
        if (payment.invoiceReference) successfulInvoices.add(payment.invoiceReference);
    }
    const unaccounted = unsuccessful.filter(payment => !successfulInvoices.has(payment.invoiceReference!));
    if (unaccounted.length > 4 || (unaccounted.length > 0 && !adapter.recurring.verifyVoidedRenewal)) return unverified;
    if (unaccounted.length && !(await Promise.all(unaccounted.map(payment => adapter.recurring!.verifyVoidedRenewal!(payment, subscription)))).every(Boolean)) return unverified;
    const confirmed = await adapter.recurring.retrieve(subscription);
    if (Date.now() > deadline || !matchesTerminalSubscription(confirmed, account)
        || !(Date.parse(terminal.nextBillingAt) <= lastVerifiedPeriodEnd && Date.parse(confirmed.nextBillingAt) <= lastVerifiedPeriodEnd)) return unverified;
}
