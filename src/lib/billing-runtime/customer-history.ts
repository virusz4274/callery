import 'server-only';
import { createHash } from 'node:crypto';
import type { ArchivedBillingHistory, BillingHistoryInvoice, BillingHistoryResponse } from '@/lib/billing/public-types';
import { sameExternalReference } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';

function paymentStatus(payment: PaymentSnapshot): BillingHistoryInvoice['status'] {
    if (payment.reversals === 'full') return 'Refunded';
    if (payment.reversals === 'partial') return 'Partially refunded';
    if (payment.reversals === 'disputed') return 'Disputed';
    if (payment.reversals === 'pending' || payment.reversals === 'unknown') return 'Under review';
    if (payment.status === 'succeeded') return 'Paid';
    if (payment.status === 'failed' || payment.status === 'canceled') return 'Failed';
    return 'Pending';
}

function paymentLabel(payment: PaymentSnapshot) {
    if (payment.correlation?.purpose === 'wallet_topup' || payment.kind === 'on_demand') return 'Usage credit purchase';
    if (payment.kind === 'renewal') return 'Subscription renewal';
    if (payment.kind === 'subscription_start') return 'Subscription purchase';
    if (payment.correlation?.purpose === 'lifetime') return 'Lifetime purchase';
    return 'Payment';
}

export async function listCustomerPaymentHistory(adapter: PaymentProviderAdapter, customer: ExternalReference<'customer'>, limit: number, page: number) {
    assertProviderReference(adapter.scope, 'customer', customer);
    if (!adapter.paymentHistory) throw new PaymentProviderError('unsupported', 'Payment history is unavailable for this account.');
    const { payments, nextPage } = await adapter.paymentHistory.list({ customer, limit, page });
    const invoices = await Promise.all(payments.map(async (ref): Promise<BillingHistoryInvoice | null> => {
        assertProviderReference(adapter.scope, 'payment', ref);
        const payment = await adapter.retrievePayment(ref);
        if (!sameExternalReference(payment.payment, ref) || !sameExternalReference(payment.customer, customer)) {
            throw new PaymentProviderError('invalid_response', 'Payment history could not be verified.');
        }
        if (payment.kind === 'authorization') return null;
        const date = payment.createdAt && new Date(payment.createdAt);
        if (!date || !Number.isFinite(date.valueOf()) || payment.total.currency !== 'USD') {
            throw new PaymentProviderError('invalid_response', 'Payment history could not be verified.');
        }
        return {
            id: createHash('sha256').update(JSON.stringify([ref.provider, ref.merchantAccount, ref.environment, ref.id])).digest('hex'),
            reference: paymentLabel(payment),
            date: date.toISOString(),
            amount: payment.total.amountMinor / 100,
            currency: payment.total.currency,
            status: paymentStatus(payment),
        };
    }));
    return { invoices: invoices.filter(invoice => invoice !== null), nextPage };
}


export async function collectBillingHistory(
    current: () => Promise<Pick<BillingHistoryResponse, 'invoices' | 'nextPage'>>,
    archived?: () => Promise<ArchivedBillingHistory>,
    archivedTopups?: () => Promise<ArchivedBillingHistory>,
): Promise<BillingHistoryResponse> {
    const [payments, invoices, topups] = await Promise.allSettled([
        Promise.resolve().then(current),
        archived ? Promise.resolve().then(archived) : undefined,
        archivedTopups ? Promise.resolve().then(archivedTopups) : undefined,
    ]);
    const unavailable = { invoices: [], unavailable: true as const };
    return {
        ...(payments.status === 'fulfilled' ? payments.value : unavailable),
        ...(archived ? { archived: invoices.status === 'fulfilled' ? invoices.value : unavailable } : {}),
        ...(archivedTopups ? { archivedTopups: topups.status === 'fulfilled' ? topups.value : unavailable } : {}),
    };
}
