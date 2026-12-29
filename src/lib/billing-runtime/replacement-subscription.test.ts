import assert from 'node:assert/strict';
import test from 'node:test';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { reconcileProviderPurchase } from '@/lib/billing/purchases';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { getBillingAccount, ledgerKey } from './account-ledger';
import { applyInitialPaymentReversal, applyPurchasedBilling } from './fulfillment';
import { reconcilePostpaidPayment } from './postpaid-collections';
import { readReplacementSubscription, readRetiredPostpaidReceipts, startDodoReplacementCheckout } from './replacement-subscription';

const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'same-customer');
const offer = externalReference(scope, 'offer', 'monthly-product');
const authorization = externalReference(scope, 'authorization', 'retired-authorization');
const newAuthorization = externalReference(scope, 'authorization', 'replacement-authorization');
const original = externalReference(scope, 'payment', 'original-payment');
const interim = externalReference(scope, 'payment', 'earlier-charge');
const payment = externalReference(scope, 'payment', 'replacement-payment');
const checkout = externalReference(scope, 'checkout', 'replacement-checkout');
const app = 'https://app.example.test/settings';
const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };

async function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    Object.assign(memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    const start = utcMonthBoundary(new Date(), -2), end = utcMonthBoundary(start, 1);
    const contract = contractFixture({ state: 'ended', customer, offer, initialPayment: original,
        activatedAt: start, paidThrough: { start, end, payment: original }, cancelAtPeriodEnd: true });
    const account = getBillingAccount({});
    const owner = { contractId: contract.contractId, customer, offer, authorization, purchaseOperationId: contract.contractId };
    const cycle = { start, end };
    const usage = createPostpaidUsage({ usagePlan: 'standard', ...owner, baseMinor: 1000, cycle });
    usage.closedAt = end;
    usage.receipts = { [ledgerKey('settled-usage')]: { ...owner, cycle, payment: interim, kind: 'threshold',
        startedAt: start, paidAt: start, operationId: 'settled-usage', amountMinor: 500, baseMinor: 0, usageMinor: 500, grossMinor: 500 } };
    account.postpaidUsage = usage;
    await memory.collection('users').insertOne({ ...userFixture({ localBilling: contract, billingAccount: account,
        billingEntitlement: { source: 'subscription', reference: contract.contractId, grantedAt: start } }) });
    const publication = await publishOfferCatalog(db, prepareOfferPublication({ offers: [{
        key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000,
        storageBytes: 1000, weightedSeconds: 300, storageCentsPerMilliGiB: '0.1', transcriptionCentsPerWeightedBlock: '0.25', postpaid: true,
    }], bindings: [{ key: 'standard', productId: offer.id }] }, scope), null, 'fixture-admin', async () => {});
    let terminal = false, started = 0, operationId = '';
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpected, verifyWebhook: unexpected,
        retrieveCheckout: async () => ({ checkout, status: 'succeeded', payment }),
        retrievePayment: async () => ({ payment, checkout, customer, kind: 'on_demand', authorization: newAuthorization,
            status: 'succeeded', createdAt: new Date().toISOString(), total: { currency: 'USD', amountMinor: 1000 },
            netMinor: 1000, taxMinor: 0, reversals: 'none', products: [], servicePeriods: [], postpaidCorrelation: { operationId, purpose: 'setup' } }),
        postpaid: {
            verifyOffer: unexpected, listAuthorizations: unexpected, listPayments: unexpected, charge: unexpected, revokeAuthorization: unexpected,
            async startCheckout(input) {
                started++;
                operationId = input.operationId;
                assert.deepEqual(input.customer, customer);
                assert.equal(input.price.amountMinor, 1000);
                assert.equal(input.mandateOnly, false);
                return { checkout, redirectUrl: 'https://checkout.example.test/ready' };
            },
            async retrieveAuthorization(ref) {
                const old = ref.id === authorization.id;
                return { authorization: ref, customer, offer, operationId: old ? contract.contractId : operationId,
                    status: old ? 'unavailable' : 'ready', hasPaymentMethod: !old, ...(old && terminal ? { terminal: true as const } : {}) };
            },
        },
    };
    const runtime = { adapter, publication, scope, collectionStatus: 'ready' as const };
    return { db, memory, adapter, runtime, contract, terminal: () => { terminal = true; }, submissions: () => started,
        open: () => startDodoReplacementCheckout(db, runtime, 'owner', 'standard', publication.offers[0].catalogVersion, { success: app, cancel: app }) };
}

test('replacement checkout requires enough prepaid capacity for retained bytes and accepted uploads', async () => {
    const f = await fixture();
    f.terminal();
    f.memory.user().storageUsed = 1001;
    await assert.rejects(f.open(), /plan includes 1,000 bytes/);
    f.memory.user().storageUsed = 999;
    f.memory.user().uploadReservations = { staged: 2 };
    await assert.rejects(f.open(), /recordings and pending uploads/);
    assert.equal(f.submissions(), 0);
    assert.equal(f.memory.collection('billing_provider_purchases').values.length, 0);
    f.memory.user().uploadReservations = { staged: 1 };
    assert.equal((await f.open()).status, 'checkout_ready');
    assert.equal(f.submissions(), 1);
});

test('a settled recurring customer restarts on fresh payment and retains old postpaid receipts and reversals', async () => {
    const f = await fixture();
    assert.deepEqual(await readReplacementSubscription(f.db, f.memory.user(), f.runtime), { available: false });
    await assert.rejects(f.open(), /previous subscription/);
    assert.equal(f.submissions(), 0);
    f.terminal();
    f.memory.user().billingRecovery = { startedAt: new Date(), purgeAt: new Date(Date.now() + 30 * 86400_000),
        endedContractId: f.contract.contractId, warnings: [0] };
    assert.deepEqual(await readReplacementSubscription(f.db, f.memory.user(), f.runtime), { available: true });
    const started = await f.open();
    assert.equal(started.status, 'checkout_ready');
    assert.equal((await f.open()).operationId, started.operationId);
    assert.equal(f.submissions(), 1);
    const deps = { db: f.db, adapter: f.adapter, fulfill: (proof: Parameters<typeof applyPurchasedBilling>[0]) => applyPurchasedBilling(proof, f.db, f.adapter) };
    assert.equal((await reconcileProviderPurchase('owner', started.operationId, deps))?.status, 'paid');
    const current = f.memory.user().localBilling!;
    assert.equal(current.contractId, started.operationId);
    assert.equal(current.state, 'active');
    assert.equal(f.memory.user().billingRecovery, undefined);
    assert.deepEqual(current.initialPayment, payment);
    assert.deepEqual(f.memory.user().billingAccount?.postpaidUsage?.authorization, newAuthorization);
    assert.ok(current.paidThrough && current.paidThrough.start >= f.contract.paidThrough!.end);
    assert.equal((await readRetiredPostpaidReceipts(f.db, 'owner'))[0].payment.id, interim.id);

    const reversal: PaymentSnapshot = { payment: interim, customer, authorization, kind: 'on_demand', status: 'succeeded',
        total: { currency: 'USD', amountMinor: 500 }, netMinor: 500, taxMinor: 0, reversals: 'full', products: [], servicePeriods: [],
        postpaidCorrelation: { operationId: 'settled-usage', purpose: 'charge' } };
    assert.equal(await reconcilePostpaidPayment(f.db, f.adapter, reversal), true);
    assert.equal((await readRetiredPostpaidReceipts(f.db, 'owner'))[0].reversal, 'full');
    assert.deepEqual(f.memory.user().localBilling, current);
    assert.equal(f.memory.user().billingAccount?.postpaidUsage?.outstandingMicros, 0);
});

test('a known dispute on an upfront charge pauses the same contract until its exact evidence clears', async () => {
    const f = await fixture();
    f.terminal();
    const started = await f.open();
    await reconcileProviderPurchase('owner', started.operationId, { db: f.db, adapter: f.adapter,
        fulfill: proof => applyPurchasedBilling(proof, f.db, f.adapter) });
    const initial = await f.adapter.retrievePayment(payment);
    const dispute = externalReference(scope, 'dispute', 'exact-dispute');
    await applyInitialPaymentReversal(f.db, { ...initial, reversals: 'disputed', reversalDetails: [{ reference: dispute, status: 'pending' }] });
    assert.equal(f.memory.user().localBilling?.state, 'review');
    await applyInitialPaymentReversal(f.db, { ...initial, reversalDetails: [{ reference: { ...dispute, id: 'different' }, status: 'cleared' }] });
    assert.equal(f.memory.user().localBilling?.state, 'review');
    await applyInitialPaymentReversal(f.db, { ...initial, reversalDetails: [{ reference: dispute, status: 'cleared' }] });
    assert.equal(f.memory.user().localBilling?.state, 'active');
    assert.equal(f.memory.user().billingReview, undefined);
});
