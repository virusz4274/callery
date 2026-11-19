import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import {
    externalReference, type CheckoutRequest, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot,
} from '@/lib/billing/providers/contract';
import { findActiveProviderPurchase, reconcileProviderPurchase, startProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { getBillingAccount } from '@/lib/stripe/ledger';
import { userFixture } from '@/lib/stripe/test-support';
import type { ConfiguredDodoRuntime } from './dodo-config';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { advanceLifetimeConversion, readLifetimeConversion, startLifetimeConversion } from './lifetime-conversion';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const subscription = externalReference(scope, 'subscription', 'subscription');
const initialPayment = externalReference(scope, 'payment', 'initial');
const lifetimePayment = externalReference(scope, 'payment', 'lifetime');
const checkout = externalReference(scope, 'checkout', 'saved-checkout');
const date = new Date();
const paidUntil = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
const paidFrom = utcMonthBoundary(paidUntil, -1);
const origin = 'https://app.example.test';

test('verified one-time Lifetime checkout schedules the source once and preserves wallet and paid coverage', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 15_000 });
    const db = client.db(`vt_lifetime_convert_${randomUUID().replaceAll('-', '').slice(0, 24)}`);
    try {
        const base = { description: '', features: [], storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' };
        const draft = prepareOfferPublication({
            offers: [{ ...base, key: 'standard', name: 'Standard', interval: 'month', amountMinor: 1000, storageBytes: 1000, weightedSeconds: 60 },
                { ...base, key: 'lifetime', name: 'Lifetime', interval: 'lifetime', amountMinor: 25_000, storageBytes: 0, weightedSeconds: 0 }],
            bindings: [{ key: 'standard', productId: 'standard-product' }, { key: 'lifetime', productId: 'lifetime-product' }],
        }, scope);
        const publication = await publishOfferCatalog(db, draft, null, 'fixture-operator', async () => {});
        const source = findPublishedOffer(publication, 'standard', draft.offers.find(offer => offer.planKey === 'standard')!.catalogVersion);
        const target = findPublishedOffer(publication, 'lifetime', draft.offers.find(offer => offer.planKey === 'lifetime')!.catalogVersion);
        const localBilling: LocalBillingAccount = {
            version: 1, contractId: 'original-contract', source: 'subscription', state: 'active', offer: source.offer, terms: source,
            tariffs: source.tariffs, allowance: source.allowance, activatedAt: paidFrom, customer, subscription, initialPayment,
            paidThrough: { start: paidFrom, end: paidUntil, payment: initialPayment },
        };
        const ledger = getBillingAccount({});
        ledger.prepaidFundedMicros = 2_000_000;
        ledger.prepaidReservedMicros = 333;
        ledger.prepaidSpentMicros = 888;
        ledger.fundingLots.deposit = { id: 'deposit', kind: 'prepaid', createdAt: paidFrom, source: 'dodo', reference: 'deposit-payment',
            amountMicros: 2_000_000, spentMicros: 888, creditedMicros: 0 };
        const user = userFixture({ localBilling, planKey: source.planKey, billingProviderSelection: 'dodo', billingAccount: ledger,
            billingEntitlement: { source: 'subscription', grantedAt: paidFrom, reference: localBilling.contractId }, transcriptionUsed: 48,
            storageUsed: 1024 ** 3, billingSettings: { allowOverage: false },
            localAutomaticTopup: { enabled: true, revision: 2, thresholdMinor: 100, amountMinor: 500, dailyCapMinor: 1000, monthlyCapMinor: 3000 } });
        const users = db.collection<User>('users');
        await users.insertOne(user);

        let remote: SubscriptionSnapshot = { subscription, customer, offer: source.offer, status: 'active', cancelAtPeriodEnd: false,
            nextBillingAt: paidUntil.toISOString() };
        let remotePayment: PaymentSnapshot = {
            payment: lifetimePayment, checkout, customer, status: 'failed', reversals: 'none', kind: 'one_time',
            total: { amountMinor: target.price.amountMinor + 200, currency: 'USD' }, netMinor: target.price.amountMinor,
            products: [{ offer: target.offer, quantity: 1 }], servicePeriods: [],
        };
        let cancellations = 0;
        const starts: CheckoutRequest[] = [];
        const unexpected = async () => { throw new Error('Unexpected provider operation'); };
        const adapter: PaymentProviderAdapter = {
            scope,
            startCheckout: async request => {
                starts.push(request);
                remotePayment.correlation = { operationId: request.operationId, purpose: request.purpose };
                return { checkout, redirectUrl: 'https://test-checkout.example.test/session/verified' };
            },
            retrieveCheckout: async () => ({ checkout, payment: lifetimePayment, status: remotePayment.status }),
            retrievePayment: async () => remotePayment, verifyWebhook: unexpected,
            recurring: { retrieve: async () => remote, cancelAtPeriodEnd: async () => {
                cancellations++;
                remote = { ...remote, cancelAtPeriodEnd: true };
                return remote;
            } },
            paymentHistory: { list: async () => ({ payments: [] }) },
        };
        const runtime: ConfiguredDodoRuntime = { adapter, scope, publication, collectionEnabled: true, collectionStatus: 'ready',
            planChangesEnabled: true, portalEnabled: false };
        const dependencies = { db, adapter, fulfill: (proof: Parameters<typeof applyPurchasedBilling>[0]) => applyPurchasedBilling(proof, db) };
        const savedUser = () => users.findOne({ _id: user._id }).then(row => row!);

        // An old base slot remains occupied. The conversion has its own unique checkout.
        const baseCheckout = externalReference(scope, 'checkout', 'already-paid-base');
        const baseAdapter = { ...adapter, startCheckout: async () => ({ checkout: baseCheckout, redirectUrl: 'https://checkout.example.test' }) };
        await startProviderPurchase({ subject: user.authSubject, offerVersion: source.catalogVersion, terms: source, request: {
            operationId: 'retained-base-checkout', purpose: 'subscription', offer: source.offer, price: source.price, interval: 'month',
            customer, returnUrl: origin, cancelUrl: origin,
        } }, { db, adapter: baseAdapter });
        const view = await readLifetimeConversion(db, user, runtime);
        assert.equal(view.quotes.length, 1);
        const consent = { ...view.quotes[0], acceptStorageAndTerms: true };
        await assert.rejects(startLifetimeConversion(db, runtime, user.authSubject, { ...consent, storageMicros: 0 }, origin), /latest Lifetime/);
        const started = await startLifetimeConversion(db, runtime, user.authSubject, consent, origin);
        assert.equal(started.status, 'checkout_ready');
        assert.notEqual(started.operationId, (await findActiveProviderPurchase(user.authSubject, 'base', db))?.operationId);
        assert.equal(starts[0].purpose, 'lifetime');
        assert.deepEqual(starts[0].customer, customer);
        assert.deepEqual(starts[0].price, target.price);
        assert.deepEqual(await startLifetimeConversion(db, runtime, user.authSubject, consent, origin), started);
        assert.equal(starts.length, 1);

        assert.equal((await reconcileProviderPurchase(user.authSubject, started.operationId, dependencies))?.status, 'failed');
        await advanceLifetimeConversion(db, adapter, user.authSubject, false, date);
        assert.equal(cancellations, 0);
        assert.equal((await savedUser()).localBilling?.source, 'subscription');

        remotePayment = { ...remotePayment, status: 'succeeded' };
        assert.equal((await reconcileProviderPurchase(user.authSubject, started.operationId, dependencies))?.status, 'paid');
        assert.equal((await savedUser()).localBilling?.lifetimeConversion?.state, 'paid');
        remotePayment = { ...remotePayment, reversals: 'pending' };
        await assert.rejects(advanceLifetimeConversion(db, adapter, user.authSubject, false, date), /verified source and payment/);
        assert.equal(cancellations, 0);
        remotePayment = { ...remotePayment, reversals: 'none' };
        await advanceLifetimeConversion(db, adapter, user.authSubject, false, date);
        await advanceLifetimeConversion(db, adapter, user.authSubject, false, date);
        assert.equal(cancellations, 1);
        assert.equal((await savedUser()).transcriptionUsed, 48);
        assert.deepEqual((await savedUser()).billingAccount, ledger);

        // A renewal captured during the cancellation race extends usable paid service.
        const renewedUntil = utcMonthBoundary(paidUntil, 1);
        const renewedPayment = externalReference(scope, 'payment', 'already-collected-renewal');
        remote = { ...remote, nextBillingAt: renewedUntil.toISOString() };
        await applyLocalPaymentChange(db, adapter, {
            payment: renewedPayment, customer, status: 'succeeded', kind: 'renewal', reversals: 'none', total: source.price, netMinor: source.price.amountMinor,
            products: [], servicePeriods: [{ subscription, startsAt: paidUntil.toISOString(), endsAt: renewedUntil.toISOString() }],
        }, 'unused-wallet-key', paidUntil);
        assert.equal((await savedUser()).localBilling?.paidThrough?.end.toISOString(), renewedUntil.toISOString());
        remote = { ...remote, status: 'ended' };
        await advanceLifetimeConversion(db, adapter, user.authSubject, true, paidUntil);
        assert.equal((await savedUser()).localBilling?.source, 'subscription');

        await users.updateOne({ _id: user._id }, { $set: { uploadReservations: { staged: 123 } } });
        await advanceLifetimeConversion(db, adapter, user.authSubject, true, renewedUntil);
        assert.equal((await savedUser()).localBilling?.source, 'subscription');
        await users.updateOne({ _id: user._id }, { $unset: { uploadReservations: '' } });
        await advanceLifetimeConversion(db, adapter, user.authSubject, false, renewedUntil);
        assert.equal((await savedUser()).localBilling?.source, 'subscription');
        await advanceLifetimeConversion(db, adapter, user.authSubject, true, renewedUntil);
        await advanceLifetimeConversion(db, adapter, user.authSubject, true, renewedUntil);
        const converted = await savedUser();
        assert.equal(converted.localBilling?.source, 'lifetime');
        assert.equal(converted.localBilling?.lifetimeConversion?.state, 'applied');
        assert.equal(converted.localBilling?.lifetimeConversion?.sourceCoverage?.payment.id, renewedPayment.id);
        assert.deepEqual(converted.billingAccount, ledger);
        assert.equal(converted.billingSettings.allowOverage, false);
        assert.equal(converted.localAutomaticTopup?.enabled, false);
        assert.equal(cancellations, 1);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
