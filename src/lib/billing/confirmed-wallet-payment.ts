import { createHash } from 'node:crypto';
import type { ExternalReference, Money, PaymentSnapshot } from './providers/contract';
import { assertWalletAmount } from './retail-wallet';

interface WalletPurchaseIntent {
    operationId: string;
    checkout: ExternalReference<'checkout'>;
    customer: ExternalReference<'customer'>;
    offer: ExternalReference<'offer'>;
    credit: Money;
}

function matches<K extends ExternalReference['kind']>(expected: ExternalReference<K>, actual: ExternalReference<K> | undefined) {
    return !!actual && actual.kind === expected.kind && actual.id === expected.id && sameProvider(expected, actual);
}

function sameProvider(left: ExternalReference, right: ExternalReference) {
    return left.provider === right.provider && left.merchantAccount === right.merchantAccount && left.environment === right.environment;
}

/** The caller retrieves fresh provider evidence and atomically posts the receipt
 * against the saved purchase owner. A successful webhook alone supplies no credit. */
export function confirmManualWalletPurchase(intent: WalletPurchaseIntent, payment: PaymentSnapshot) {
    if (payment.status !== 'succeeded' || payment.reversals !== 'none' || payment.kind !== 'one_time'
        || payment.authorization || payment.servicePeriods.length !== 0) {
        throw new Error('Usage credit requires a confirmed, unreversed one-time payment.');
    }
    if (!payment.payment.id.trim() || !sameProvider(intent.checkout, payment.payment)
        || !matches(intent.checkout, payment.checkout) || !sameProvider(intent.checkout, intent.customer)
        || !matches(intent.customer, payment.customer) || !sameProvider(intent.checkout, intent.offer)
        || payment.correlation?.operationId !== intent.operationId || payment.correlation.purpose !== 'wallet_topup'
        || payment.products.length !== 1 || payment.products[0].quantity !== 1 || !matches(intent.offer, payment.products[0].offer)) {
        throw new Error('The payment does not match the saved usage-credit purchase.');
    }
    if (intent.credit.currency.toUpperCase() !== 'USD' || payment.total.currency.toUpperCase() !== 'USD'
        || !Number.isSafeInteger(intent.credit.amountMinor) || intent.credit.amountMinor <= 0
        || payment.netMinor !== intent.credit.amountMinor || !Number.isSafeInteger(payment.total.amountMinor)
        || payment.total.amountMinor < intent.credit.amountMinor) {
        throw new Error('The confirmed payment does not cover the purchased usage credit.');
    }

    const { provider, merchantAccount, environment, id } = payment.payment;
    const paymentKey = createHash('sha256').update(JSON.stringify([provider, merchantAccount, environment, id])).digest('hex');
    return { id: `wallet-payment:${paymentKey}`, source: provider, reference: id, amountMicros: assertWalletAmount(intent.credit.amountMinor * 10_000) };
}
