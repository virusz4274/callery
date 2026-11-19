import { sameExternalReference } from './local-account';
import type { ExternalReference, PaymentSnapshot } from './providers/contract';

export interface WalletRefundOperation {
    id: string;
    payment: ExternalReference<'payment'>;
    customer: ExternalReference<'customer'>;
    principalMicros: number;
    grossMinor: number;
    partial?: { lineItemId: string; capturedMinor: number; alreadyRefundedMinor: number };
    startedAt: Date;
    state: 'reserved' | 'submitting' | 'submitted';
    refund?: ExternalReference<'refund'>;
    nextCheckAt?: Date;
}

export type WalletRefundReceipt = Omit<WalletRefundOperation, 'state' | 'nextCheckAt'> & {
    state: 'refunded' | 'failed';
    finishedAt: Date;
};

/** Exact cumulative customer-currency refunds of a tax-free captured wallet payment. */
export function confirmedTaxFreeWalletRefunds(payment: PaymentSnapshot): number | undefined {
    if (payment.status !== 'succeeded' || payment.correlation?.purpose !== 'wallet_topup'
        || !['one_time', 'on_demand'].includes(payment.kind) || payment.total.currency !== 'USD'
        || !Number.isSafeInteger(payment.total.amountMinor) || payment.total.amountMinor <= 0
        || payment.taxMinor !== 0 || payment.total.amountMinor !== payment.netMinor
        || (payment.reversals !== 'none' && payment.reversals !== 'partial')) return;
    const details = (payment.reversalDetails ?? []).filter(row => row.status !== 'cleared');
    if (payment.reversals === 'none') return details.length === 0 ? 0 : undefined;
    const seen = new Set<string>();
    let total = 0;
    for (const detail of details) {
        if (detail.status !== 'reversed' || detail.full || detail.reference.kind !== 'refund'
            || !sameExternalReference(detail.reference, { ...payment.payment, kind: 'refund', id: detail.reference.id })
            || seen.has(detail.reference.id) || detail.amount?.currency !== 'USD'
            || !Number.isSafeInteger(detail.amount.amountMinor) || detail.amount.amountMinor <= 0) return;
        seen.add(detail.reference.id);
        total += detail.amount.amountMinor;
        if (!Number.isSafeInteger(total) || total >= payment.total.amountMinor) return;
    }
    return total > 0 ? total : undefined;
}
