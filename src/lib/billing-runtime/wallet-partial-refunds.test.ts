import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import { settleWalletReservation } from '@/lib/billing/retail-wallet';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { getBillingAccount, getPrepaidState, ledgerKey, mutateBillingAccount } from './account-ledger';
import { applyLocalPaymentChange } from './fulfillment';
import { previewWalletRefund, readWalletRefund, reconcileWalletRefund, startWalletRefund } from './wallet-refunds';

const scope = { provider: 'dodo', merchantAccount: 'fixture_business', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'cus_fixture');
const payment = externalReference(scope, 'payment', 'pay_original_wallet_purchase');
const refund = externalReference(scope, 'refund', 'original_partial_refund');
const receiptId = providerPurchaseReceiptId(payment, 'wallet_topup'), lotKey = ledgerKey(receiptId);
const subject = 'owner';
const input = { subject, payment, operationId: randomUUID(), grossMinor: 200, partial: true } as const;
const now = new Date('2026-11-18T20:00:00Z');
const offer = prepareOfferPublication({
    offers: [{ key: 'standard', name: 'Fixture', description: '', features: [], amountMinor: 1000, interval: 'month',
        storageBytes: 1024, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'standard', productId: 'prod_fixture' }],
}, scope).offers[0];

function owner() {
    const ledger = getBillingAccount({});
    ledger.prepaidFundedMicros = 5_000_000;
    ledger.prepaidSpentMicros = 2_000_000;
    ledger.prepaidReservedMicros = 1_000_000;
    ledger.fundingLots[lotKey] = { id: receiptId, source: 'dodo', reference: payment.id, kind: 'prepaid',
        amountMicros: ledger.prepaidFundedMicros, spentMicros: ledger.prepaidSpentMicros, creditedMicros: 0, createdAt: now };
    return userFixture({ billingProviderSelection: 'dodo', billingAccount: ledger, localBilling: {
        version: 1, contractId: 'base', source: 'subscription', state: 'active', customer, offer: externalReference(scope, 'offer', 'prod_fixture'),
        terms: offer, tariffs: offer.tariffs, allowance: offer.allowance, initialPayment: externalReference(scope, 'payment', 'pay_initial'), activatedAt: now,
    } });
}

function transport() {
    const state = { submitted: 0, loseResponse: false, callback: async () => {} };
    const original: PaymentSnapshot = { payment, customer, status: 'succeeded', correlation: { purpose: 'wallet_topup', operationId: 'original' },
        kind: 'one_time', reversals: 'none', netMinor: 500, taxMinor: 0, total: { currency: 'USD', amountMinor: 500 }, products: [], servicePeriods: [] };
    type Refund = Awaited<ReturnType<NonNullable<PaymentProviderAdapter['refunds']>['retrieve']>>;
    const remote: Refund = { refund, payment, customer, operationId: input.operationId, full: false,
        lineItemId: 'single-original-line', status: 'pending', amount: { currency: 'USD', amountMinor: input.grossMinor } };
    const unexpected = async () => { throw new Error('Unexpected provider method'); };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpected, retrieveCheckout: unexpected, verifyWebhook: unexpected,
        retrievePayment: async () => structuredClone(original), refunds: {
            quotePartial: async target => {
                assert.deepEqual(target, { payment, customer, capturedMinor: 500,
                    alreadyRefundedMinor: original.reversalDetails?.reduce((sum, row) => sum + (row.amount?.amountMinor ?? 0), 0) ?? 0,
                    amount: remote.amount });
                return { lineItemId: remote.lineItemId! };
            },
            createPartial: async target => {
                state.submitted++;
                assert.equal(target.lineItemId, remote.lineItemId);
                assert.deepEqual(target.amount, remote.amount);
                assert.equal(target.operationId, remote.operationId);
                await state.callback();
                if (state.loseResponse) throw new Error('Lost response');
                return remote.refund;
            },
            createFull: unexpected,
            retrieve: async ref => {
                assert.deepEqual(ref, remote.refund);
                return structuredClone(remote);
            },
            listForPayment: async () => [remote.refund],
        },
    };
    function confirm() {
        remote.status = 'reversed';
        original.reversals = 'partial';
        original.reversalDetails = [...(original.reversalDetails ?? []), { reference: remote.refund, status: 'reversed', amount: remote.amount }];
    }
    return { adapter, original, remote, state, confirm };
}

test('partial operator quotes require unheld principal and tax-free captured customer currency', async () => {
    const memory = new MemoryBillingDatabase();
    memory.collection(Collections.USERS).values.push(owner() as unknown as Record<string, unknown>);
    const db = memory.asDb(), { adapter, original, state } = transport();
    assert.deepEqual(await previewWalletRefund(db, adapter, subject, payment, 200), { grossMinor: 200, principalMicros: 2_000_000, currency: 'USD' });
    for (const amount of [0, -1, 23.5]) await assert.rejects(previewWalletRefund(db, adapter, subject, payment, amount), /positive whole-cent USD/);
    await assert.rejects(startWalletRefund(db, adapter, { ...input, grossMinor: 201 }, now), /unused and unreserved principal/);
    await assert.rejects(previewWalletRefund(db, adapter, subject, payment), /whole unspent wallet deposit/);
    original.taxMinor = 10;
    original.total.amountMinor += 10;
    await assert.rejects(startWalletRefund(db, adapter, input, now), /tax-free original payment/);
    assert.equal(state.submitted, 0);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 1_000_000);
});

test('lost partial-refund response holds exact principal, preserves accepted spend, and reconciles once across worker replay', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
    const db = client.db(`partial_return_${randomUUID().replaceAll('-', '')}`);
    const users = db.collection<User>(Collections.USERS);
    try {
        await users.insertOne(owner());
        const { adapter, state, remote, original, confirm } = transport();
        const latest = async () => (await users.findOne({ authSubject: subject }))!;
        state.loseResponse = true;
        state.callback = async () => {
            const profile = await latest();
            assert.equal(profile.billingAccount?.walletRefund?.state, 'submitting');
            assert.equal(profile.billingAccount?.fundingLots[lotKey].refundHeldMicros, 2_000_000);
            assert.equal(getPrepaidState(profile).reservedMicros, 3_000_000);
            await mutateBillingAccount(subject, ledger => settleWalletReservation(ledger, ledger.fundingLots, 1_000_000, 250_000), db);
        };
        assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitting');
        assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitting');
        assert.equal(state.submitted, 1);
        remote.status = 'reversed';
        assert.equal((await reconcileWalletRefund(db, adapter, subject, now))?.state, 'submitted'); // No capture-side confirmation yet.
        confirm();
        remote.amount = { currency: 'USD', amountMinor: 201 };
        assert.equal((await reconcileWalletRefund(db, adapter, subject, now))?.state, 'submitted');
        remote.amount = { currency: 'USD', amountMinor: 200 };
        assert.equal((await reconcileWalletRefund(db, adapter, subject, now))?.state, 'refunded');
        await applyLocalPaymentChange(db, adapter, original, receiptId);
        const first = (await latest()).billingAccount!;
        assert.equal(first.prepaidFundedMicros, 3_000_000);
        assert.equal(first.prepaidSpentMicros, 2_250_000);
        assert.equal(first.prepaidReservedMicros, 0);
        assert.equal(first.fundingLots[lotKey].revokedMicros, 2_000_000);
        assert.deepEqual(first.fundingLots[lotKey].reversalReceipts, [refund.id]);
        await assert.rejects(readWalletRefund(db, { ...input, partial: undefined }), /different wallet refund/);

        const second = { ...input, operationId: randomUUID(), grossMinor: 50 };
        remote.operationId = second.operationId;
        remote.refund = externalReference(scope, 'refund', 'second_partial_refund');
        remote.status = 'pending';
        remote.amount = { currency: 'USD', amountMinor: 50 };
        state.loseResponse = false;
        state.callback = async () => {};
        assert.equal((await startWalletRefund(db, adapter, second, now)).state, 'submitted');
        confirm();
        assert.equal((await reconcileWalletRefund(db, adapter, subject, now))?.state, 'refunded');
        await applyLocalPaymentChange(db, adapter, original, receiptId);
        const after = (await latest()).billingAccount!;
        assert.equal(after.prepaidFundedMicros, 2_500_000);
        assert.equal(after.fundingLots[lotKey].revokedMicros, 2_500_000);
        assert.equal(after.fundingLots[lotKey].spentMicros, 2_250_000);
        assert.equal((await readWalletRefund(db, input))?.state, 'refunded');
        assert.equal(state.submitted, 2);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
