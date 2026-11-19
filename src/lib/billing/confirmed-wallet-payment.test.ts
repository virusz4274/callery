import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmManualWalletPurchase } from './confirmed-wallet-payment';
import { externalReference, type PaymentSnapshot } from './providers/contract';
import { settleWalletReservation, walletBalance } from './retail-wallet';

const scope = { provider: 'test-provider', merchantAccount: 'merchant-a', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'buyer');
const checkout = externalReference(scope, 'checkout', 'checkout');
const offer = externalReference(scope, 'offer', 'usage-credit');
const intent = { operationId: 'wallet-purchase', customer, checkout, offer, credit: { currency: 'usd', amountMinor: 500 } };
const paid: PaymentSnapshot = {
    payment: externalReference(scope, 'payment', 'payment-1'), customer, checkout,
    status: 'succeeded', reversals: 'none', kind: 'one_time', netMinor: 500, taxMinor: 40,
    total: { currency: 'USD', amountMinor: 540 }, correlation: { operationId: intent.operationId, purpose: 'wallet_topup' },
    products: [{ offer, quantity: 1 }], servicePeriods: [],
};

test('confirmed wallet credit uses the agreed principal and a provider-scoped payment identity', () => {
    const receipt = confirmManualWalletPurchase(intent, paid);
    assert.equal(receipt.amountMicros, 5_000_000);
    assert.deepEqual(confirmManualWalletPurchase(intent, { ...paid }), receipt);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, payment: { ...paid.payment, environment: 'live' } }), /saved/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, customer: { ...customer, id: 'someone-else' } }), /saved/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, products: [{ offer, quantity: 2 }] }), /saved/);
});

test('pending, reversed, or unproven payments cannot fund the wallet', () => {
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, status: 'pending' }), /confirmed/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, reversals: 'full' }), /unreversed/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, kind: 'authorization' }), /one-time/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, netMinor: undefined }), /cover/);
    assert.throws(() => confirmManualWalletPurchase(intent, { ...paid, netMinor: 420 }), /cover/);
});

test('retail settlement moves a hold to usage without consuming subscription money or needing fee evidence', () => {
    const wallet = { prepaidFundedMicros: 5_000_000, prepaidSpentMicros: 0, prepaidReservedMicros: 50_000 };
    const lots = {
        subscription: { kind: 'base' as const, amountMicros: 10_000_000, creditedMicros: 0, spentMicros: 0 },
        deposit: { kind: 'prepaid' as const, amountMicros: 5_000_000, creditedMicros: 0, spentMicros: 0 },
    };
    settleWalletReservation(wallet, lots, 50_000, 40_000);
    assert.equal(walletBalance(wallet).availableMicros, 4_960_000);
    assert.equal(lots.subscription.spentMicros, 0);
    assert.equal(lots.deposit.spentMicros, 40_000);
    assert.throws(() => settleWalletReservation(wallet, lots, 50_000, 40_000), /reservation/);
});
