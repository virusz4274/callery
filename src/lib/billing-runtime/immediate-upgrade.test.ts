import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Db } from 'mongodb';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, ensureLocalPeriod, quoteLocalStorageHold, syncLocalStorage } from '@/lib/billing/local-usage';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type PaymentProviderAdapter, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import type { UpgradeInvoiceObservation } from '@/lib/billing/upgrade-invoice';
import type { User } from '@/lib/db/types/user';
import { getBillingAccount } from '@/lib/stripe/ledger';
import { financialAccountSnapshot } from '@/lib/stripe/financial-settlement';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { applyLocalPaymentChange } from './fulfillment';
import {
    cancelImmediateUpgrade, checkImmediateUpgrade, confirmImmediateUpgrade, previewImmediateUpgrade, processImmediateUpgrades,
} from './immediate-upgrade';

const now = new Date();
const GiB = 1024 ** 3;
const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const subscription = externalReference(scope, 'subscription', 'subscription');
const original = externalReference(scope, 'payment', 'base_payment');
const adjustment = externalReference(scope, 'payment', 'adjustment');
const invoice = externalReference(scope, 'invoice', 'adjustment_invoice');
const refund = externalReference(scope, 'refund', 'adjustment_refund');
const url = 'https://test.example.invalid/approved-invoice';

async function fixture(database?: Db) {
    const memory = new MemoryBillingDatabase(), db = database ?? memory.asDb();
    const common = { description: '', features: [], interval: 'month', storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' };
    const draft = prepareOfferPublication({ offers: [{ ...common, key: 'standard', name: 'Standard', amountMinor: 1000, storageBytes: 2 * GiB, weightedSeconds: 300 },
        { ...common, key: 'pro', name: 'Pro', amountMinor: 2000, storageBytes: 4 * GiB, weightedSeconds: 600 }],
    bindings: [{ key: 'standard', productId: 'prod_standard' }, { key: 'pro', productId: 'prod_pro' }] }, scope);
    const published = await publishOfferCatalog(db, draft, null, 'fixture', async () => {});
    const [source, target] = ['standard', 'pro'].map(key => findPublishedOffer(published, key,
        draft.offers.find(offer => offer.planKey === key)!.catalogVersion));
    const activatedAt = new Date(+now - 86_400_000), end = new Date(+now + 86_400_000);
    const localBilling: LocalBillingAccount = { version: 1, source: 'subscription', state: 'active', contractId: 'owned', activatedAt,
        customer, subscription, initialPayment: original, offer: source.offer, terms: source, tariffs: source.tariffs, allowance: source.allowance,
        paidThrough: { start: activatedAt, end, payment: original } };
    const ledger = getBillingAccount({});
    ledger.fundingLots.funded = { id: 'deposit', reference: 'wallet', kind: 'prepaid', source: 'dodo', amountMicros: 5_000_000, creditedMicros: 0, createdAt: now };
    ledger.prepaidFundedMicros = 5_000_000;
    const current = ensureLocalPeriod(ledger, localBilling, now);
    syncLocalStorage(ledger, current, 3 * GiB, true);
    current.includedSeconds = 60;
    current.consumedSeconds = 75;
    const user = userFixture({ billingProviderSelection: 'dodo', localBilling, planKey: 'standard', billingAccount: ledger,
        storageUsed: 3 * GiB, transcriptionUsed: 75, billingSettings: { allowOverage: true } });
    delete user.stripeCustomerId;
    await db.collection<User>('users').insertOne(user);
    const saved = async () => (await db.collection<User>('users').findOne({ _id: user._id }))!;
    let remote: SubscriptionSnapshot = { subscription, customer, offer: source.offer, status: 'active', cancelAtPeriodEnd: false,
        nextBillingAt: end.toISOString(), interval: 'month' };
    const controls = { observation: { state: 'draft' } as UpgradeInvoiceObservation, voidOutcome: { state: 'void' } as UpgradeInvoiceObservation,
        hostedExpiresAt: undefined as string | undefined, loseLink: false, loseSwitch: false, loseVoid: false, reverseOnSwitch: false,
        refunded: false, draft: 0, payable: 0, switched: 0, voided: 0, refunds: 0 };
    const unexpected = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, startCheckout: unexpected, retrieveCheckout: unexpected, verifyWebhook: unexpected,
        retrievePayment: async () => ({ payment: adjustment, customer, status: 'succeeded', total: { amountMinor: 490, currency: 'USD' }, netMinor: 450,
            taxMinor: 40, kind: 'one_time', products: [], servicePeriods: [], reversals: controls.refunded ? 'full' : 'none', invoiceReference: invoice.id }),
        catalog: { verifyOffer: async () => {} }, recurring: { retrieve: async () => remote, cancelAtPeriodEnd: unexpected },
        previewImmediatePlanChange: async () => ({ due: { currency: 'USD', amountMinor: 490 }, taxMinor: 40, effectiveAt: now.toISOString() }),
        immediateUpgradeInvoices: {
            createDraft: async terms => {
                assert.equal(terms.gross.amountMinor, 490);
                assert.equal(terms.principal.amountMinor, 450);
                controls.draft++;
                return { invoice, revision: '1' };
            },
            makePayable: async terms => {
                assert.equal((await saved()).billingImmediateUpgrade?.phase, 'finalizing');
                controls.payable++;
                controls.observation = { state: 'unpaid' };
                if (controls.loseLink) throw new Error('Lost finalize response');
                return { invoice, redirectUrl: url, expiresAt: controls.hostedExpiresAt ?? terms.expiresAt };
            },
            inspect: async () => controls.observation,
            voidUnpaid: async () => {
                assert.equal((await saved()).billingImmediateUpgrade?.phase, 'voiding');
                controls.voided++;
                if (controls.loseVoid && controls.voided === 1) throw new Error('Void request could not be submitted');
                return controls.observation = controls.voidOutcome;
            },
            switchPaid: async () => {
                assert.equal((await saved()).billingImmediateUpgrade?.phase, 'switching');
                controls.switched++;
                remote = { ...remote, offer: target.offer };
                if (controls.reverseOnSwitch) controls.observation = { state: 'pending' };
                if (controls.loseSwitch) throw new Error('Lost switch response');
                return remote;
            },
            verifyAppliedSwitch: async () => remote.offer.id === target.offer.id ? remote : undefined,
        },
        refunds: {
            createFull: async () => { controls.refunds++; return refund; },
            retrieve: async () => ({ refund, payment: adjustment, customer, full: true,
                operationId: (await db.collection<User>('users').findOne({ _id: user._id }))?.billingImmediateUpgrade?.id
                    ?? (await db.collection<User>('billing_deleted_accounts').findOne({ _id: user._id }))?.billingImmediateUpgrade?.id,
                amount: { currency: 'USD', amountMinor: 490 }, status: controls.refunded ? 'reversed' : 'pending' }),
        },
    };
    const preview = () => previewImmediateUpgrade(db, adapter, user.authSubject, target.planKey, target.catalogVersion, now);
    const confirm = (id: string, amount = 490) => confirmImmediateUpgrade(db, adapter, user.authSubject,
        { quoteId: id, amountMinor: amount, currency: 'USD', accepted: true }, now);
    const check = () => checkImmediateUpgrade(db, adapter, user.authSubject, now);
    return { db, adapter, user, saved, preview, confirm, check, controls, ledger, localBilling, target };
}

test('the accepted total is exact and successful upgrade preserves paid coverage, usage counters, and earned wallet money', async () => {
    const f = await fixture();
    const quote = (await f.preview()).operation!;
    assert.equal(quote.grossMinor, 490);
    assert.equal(quote.taxMinor, 40);
    await assert.rejects(f.confirm(quote.id, 491), /exact upgrade amount/);
    assert.equal(f.controls.draft, 0);
    assert.equal((await f.confirm(quote.id)).operation?.url, url);
    assert.equal((await f.confirm(quote.id)).operation?.url, url);
    assert.equal((await f.saved()).planKey, 'standard');
    f.controls.observation = { state: 'pending' };
    assert.equal((await f.check()).operation?.url, undefined);
    assert.equal(f.controls.switched, 0);
    f.controls.observation = { state: 'paid', payment: adjustment };
    assert.equal((await f.check()).operation?.state, 'applied');
    await f.check();
    const ending = await f.saved();
    assert.equal(ending.planKey, 'pro');
    assert.deepEqual(ending.localBilling?.paidThrough, f.localBilling.paidThrough);
    assert.equal(ending.storageAllocation, 4 * GiB);
    assert.equal(ending.transcriptionUsed, 75);
    assert.equal(ending.billingAccount?.prepaidFundedMicros, f.ledger.prepaidFundedMicros);
    assert.equal(ending.billingAccount?.prepaidSpentMicros, f.ledger.prepaidSpentMicros);
    const period = currentLocalUsagePeriod(ending.billingAccount, ending.localBilling!, now)!;
    assert.equal(period.includedSeconds, 60);
    assert.equal(quoteLocalStorageHold(ending.billingAccount!, period, 4 * GiB).chargedMicros, 0);
    assert.ok(quoteLocalStorageHold(ending.billingAccount!, period, 5 * GiB).chargedMicros > 0);
    assert.deepEqual([f.controls.draft, f.controls.payable, f.controls.switched], [1, 1, 1]);
});

test('a lost finalize response yields no pay link and voids the exact unpaid invoice before a new quote', async () => {
    const f = await fixture();
    f.controls.loseLink = true;
    const first = (await f.preview()).operation!;
    const result = await f.confirm(first.id);
    assert.equal(result.operation?.url, undefined);
    assert.equal((await f.preview()).operation?.id, first.id);
    assert.equal((await f.check()).operation?.state, 'canceled');
    const newer = (await f.preview()).operation!;
    assert.notEqual(first.id, newer.id);
    await assert.rejects(cancelImmediateUpgrade(f.db, f.adapter, f.user.authSubject, first.id, now), /upgrade changed/);
    assert.equal((await f.saved()).planKey, 'standard');
    assert.deepEqual([f.controls.draft, f.controls.payable, f.controls.voided], [1, 1, 1]);
});

test('an already settled payment that wins the cancellation race is refunded once without applying the upgrade', async () => {
    const f = await fixture();
    const quote = (await f.preview()).operation!;
    await f.confirm(quote.id);
    f.controls.voidOutcome = { state: 'paid', payment: adjustment };
    await cancelImmediateUpgrade(f.db, f.adapter, f.user.authSubject, quote.id, now);
    await f.check();
    await f.check();
    f.controls.refunded = true;
    assert.equal((await f.check()).operation?.state, 'canceled');
    assert.equal(f.controls.refunds, 1);
    assert.equal(f.controls.switched, 0);
    assert.equal((await f.saved()).planKey, 'standard');
});

test('a fresh unpaid observation permits another conditional void after a lost cancellation reply', async () => {
    const f = await fixture();
    const quote = (await f.preview()).operation!;
    await f.confirm(quote.id);
    f.controls.loseVoid = true;
    assert.equal((await cancelImmediateUpgrade(f.db, f.adapter, f.user.authSubject, quote.id, now)).operation?.state, 'needs_review');
    assert.equal((await f.check()).operation?.state, 'canceled');
    assert.equal(f.controls.voided, 2);
    assert.equal(f.controls.payable, 1);
});

test('a shorter hosted deadline controls the displayed expiry and closes the still-unpaid invoice', async () => {
    const f = await fixture();
    const quote = (await f.preview()).operation!;
    f.controls.hostedExpiresAt = new Date(+now + 30_000).toISOString();
    const accepted = (await f.confirm(quote.id)).operation!;
    assert.equal(accepted.acceptanceExpiresAt, f.controls.hostedExpiresAt);
    assert.equal((await checkImmediateUpgrade(f.db, f.adapter, f.user.authSubject, new Date(+now + 30_001))).operation?.state, 'canceled');
    assert.equal(f.controls.voided, 1);
    assert.equal(f.controls.switched, 0);
});

test('payment reversal during the remote switch withholds local entitlement and a later untyped invoice reversal is scoped', async () => {
    const interrupted = await fixture();
    const pending = (await interrupted.preview()).operation!;
    await interrupted.confirm(pending.id);
    interrupted.controls.observation = { state: 'paid', payment: adjustment };
    interrupted.controls.reverseOnSwitch = true;
    assert.equal((await interrupted.check()).operation?.state, 'needs_review');
    assert.equal((await interrupted.saved()).planKey, 'standard');
    assert.equal(interrupted.controls.switched, 1);
    assert.equal(interrupted.controls.refunds, 0);

    const confirmed = await fixture();
    const quote = (await confirmed.preview()).operation!;
    await confirmed.confirm(quote.id);
    confirmed.controls.observation = { state: 'paid', payment: adjustment };
    assert.equal((await confirmed.check()).operation?.state, 'applied');
    confirmed.controls.refunded = true;
    const reversed = { ...await confirmed.adapter.retrievePayment(adjustment), kind: 'unknown' as const };
    await applyLocalPaymentChange(confirmed.db, confirmed.adapter, { ...reversed, invoiceReference: 'wrong_invoice' }, 'adjustment_receipt');
    assert.equal((await confirmed.saved()).billingReview, undefined);
    await applyLocalPaymentChange(confirmed.db, confirmed.adapter, reversed, 'adjustment_receipt');
    assert.equal((await confirmed.saved()).billingReview?.reason, 'provider_payment_reversed');
});

test('standalone Mongo resumes a lost no-charge switch and reconciles refunds after account erasure', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`upgrade_fixture_${randomUUID().replaceAll('-', '')}`);
    const erasedDb = client.db(`upgrade_erase_${randomUUID().replaceAll('-', '')}`);
    try {
        const f = await fixture(db);
        const quote = (await f.preview()).operation!;
        await f.confirm(quote.id);
        f.controls.observation = { state: 'paid', payment: adjustment };
        f.controls.loseSwitch = true;
        assert.equal((await f.check()).operation?.state, 'needs_review');
        assert.equal((await f.saved()).planKey, 'standard');
        assert.equal((await processImmediateUpgrades(db, f.adapter, new Date(+f.localBilling.paidThrough!.end + 1))).checked, 1);
        assert.equal((await f.saved()).planKey, 'pro');
        assert.equal(f.controls.switched, 1);

        const erased = await fixture(erasedDb);
        const pending = (await erased.preview()).operation!;
        await erased.confirm(pending.id);
        const snapshot = financialAccountSnapshot(await erased.saved());
        assert.equal(snapshot.billingImmediateUpgrade?.url, undefined);
        await erasedDb.collection('billing_deleted_accounts').insertOne(snapshot);
        await erasedDb.collection('users').deleteOne({ _id: erased.user._id });
        erased.controls.observation = { state: 'paid', payment: adjustment };
        assert.equal((await processImmediateUpgrades(erasedDb, erased.adapter, new Date(+now + 60_001))).checked, 1);
        erased.controls.refunded = true;
        assert.equal((await processImmediateUpgrades(erasedDb, erased.adapter, new Date(+now + 120_002))).checked, 1);
        assert.equal((await erasedDb.collection<User>('billing_deleted_accounts').findOne({ _id: erased.user._id }))?.billingImmediateUpgrade?.phase, 'canceled');
        assert.equal(await erasedDb.collection('users').countDocuments(), 0);
        assert.equal(erased.controls.refunds, 1);
        assert.equal(erased.controls.switched, 0);
    } finally { await db.dropDatabase(); await erasedDb.dropDatabase(); await client.close(); }
});
