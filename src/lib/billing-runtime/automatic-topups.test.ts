import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { MongoClient, ObjectId, type CollectionOptions } from 'mongodb';
import { automaticTopupDefaults, automaticTopupStatus } from '@/lib/billing/automatic-topup';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot, type ProviderEvent } from '@/lib/billing/providers/contract';
import { fixtureUsageTariffs, MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { creditPrepaidFunds, getPrepaidState } from '@/lib/stripe/ledger';
import { createTranscriptionReceipt } from '@/lib/stripe/transcription-receipt';
import { processingFailure } from '@/lib/transcription/processing-errors';
import { retainFinancialSettlement } from '@/lib/stripe/financial-settlement';
import { reconcileProviderPurchase, startProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { reconcileAutomaticTopupEvent, sweepAutomaticTopups, updateLocalAutomaticTopup } from './automatic-topups';
import { BILLING_WALLET_ARCHIVE } from './account-ledger';
import { BillingBusyError } from './account-lock';
import { CUSTOMER_BILLING_ALERTS } from './customer-billing-alerts';
import { startLocalWalletCheckout } from './local-wallet-checkout';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const offer = externalReference(scope, 'offer', 'mandate-product');
const checkout = externalReference(scope, 'checkout', 'mandate-checkout');
const authorization = externalReference(scope, 'authorization', 'mandate');
const payment = externalReference(scope, 'payment', 'usage-payment');
const defaults = { ...automaticTopupDefaults, enabled: true, dailyCapMinor: 500, monthlyCapMinor: 1000 };
const clock = new Date('2026-11-15T13:00:00Z');
const plus = (minutes: number) => new Date(clock.valueOf() + minutes * 60_000);
const automaticRefund = externalReference(scope, 'refund', 'automatic-return');

function fullyReturned(snapshot: PaymentSnapshot): PaymentSnapshot {
    return { ...snapshot, status: 'succeeded', reversals: 'full', reversalDetails: [{ reference: automaticRefund, status: 'reversed',
        full: true, amount: { currency: 'USD', amountMinor: 500 } }] };
}

function fixture() {
    const memory = new MemoryBillingDatabase();
    const localBilling: LocalBillingAccount = {
        version: 1, source: 'lifetime', state: 'active', contractId: 'fixture-lifetime', customer,
        offer: externalReference(scope, 'offer', 'lifetime'), initialPayment: externalReference(scope, 'payment', 'initial'),
        activatedAt: new Date('2025-01-01'), allowance: { storageBytes: 0, transcriptionSeconds: 0 },
        terms: { planKey: 'lifetime', catalogVersion: 'initial', price: { currency: 'USD', amountMinor: 10_000 }, interval: 'lifetime' },
        tariffs: fixtureUsageTariffs('lifetime'),
    };
    memory.collection('users').values.push({ ...userFixture({
        billingProviderSelection: 'dodo', localBilling, billingSettings: { allowOverage: true },
    }) });
    const db = memory.asDb();
    let enrollmentId: string | undefined;
    let chargeId: string | undefined;
    let chargePayment = payment;
    let charges = 0;
    let revocations = 0;
    let status: PaymentSnapshot['status'] = 'succeeded';
    let discoverable = false;
    let lostReply = false;
    let revokeUnavailable = false;
    const getPayment = async (): Promise<PaymentSnapshot> => ({
        payment: chargePayment, customer, authorization, status, total: { currency: 'USD', amountMinor: 540 }, netMinor: 500,
        correlation: { operationId: chargeId!, purpose: 'wallet_topup' }, kind: 'on_demand', products: [], servicePeriods: [], reversals: 'none',
    });
    const adapter: PaymentProviderAdapter = {
        scope, retrievePayment: getPayment,
        startCheckout: async input => {
            assert.equal(input.purpose, 'funding_authorization');
            assert.equal(input.price.amountMinor, 0);
            enrollmentId = input.operationId;
            return { checkout, redirectUrl: 'https://checkout.example.test/mandate' };
        },
        retrieveCheckout: async () => ({ checkout, status: 'pending' }),
        verifyWebhook: async () => ({ ...scope, eventId: 'unneeded', occurredAt: clock.toISOString() }),
        automaticTopups: {
            retrieve: async () => ({ authorization, customer, offer, status: 'ready',
                correlation: enrollmentId ? { operationId: enrollmentId, purpose: 'funding_authorization' } : undefined }),
            listAuthorizations: async () => ({ authorizations: [authorization] }),
            charge: async input => {
                assert.equal(input.amount.amountMinor, 500);
                chargeId = input.operationId;
                charges++;
                chargePayment = charges === 1 ? payment : externalReference(scope, 'payment', `usage-payment-${charges}`);
                if (lostReply) throw new PaymentProviderError('uncertain', 'Provider response lost');
                return chargePayment;
            },
            revoke: async () => {
                revocations++;
                if (revokeUnavailable) throw new Error('Cannot revoke the provider mandate');
            },
        },
        paymentHistory: { list: async () => ({ payments: discoverable ? [chargePayment] : [] }) },
    };
    const event: ProviderEvent = { ...scope, eventId: 'event', occurredAt: clock.toISOString(), resource: authorization };
    const update = (prefs = defaults) => updateLocalAutomaticTopup(db, memory.user(), prefs, {
        adapter, offer, returnUrl: 'https://app.example.test/settings', cancelUrl: 'https://app.example.test/settings',
    });
    return {
        db, adapter, memory, event, update, getPayment, counts: () => ({ charges, revocations }),
        loseChargeReply: () => { lostReply = true; }, discoverCharge: () => { discoverable = true; },
        failRevocation: () => { revokeUnavailable = true; },
        paymentStatus: (value: PaymentSnapshot['status']) => { status = value; },
    };
}

test('authorization alone adds no money, then concurrent workers collect exactly one funded block within UTC limits', async () => {
    const f = fixture();
    const enrollment = await f.update();
    assert.equal(enrollment.autoTopup.authorization, 'pending');
    assert.equal(enrollment.url, 'https://checkout.example.test/mandate');
    await sweepAutomaticTopups(f.db, f.adapter, true, clock); // Recover the mandate without a webhook.
    assert.deepEqual(f.memory.user().localAutomaticTopup?.authorization, authorization);
    assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 0);
    await Promise.all([sweepAutomaticTopups(f.db, f.adapter, true, plus(1)), sweepAutomaticTopups(f.db, f.adapter, true, plus(1))]);
    assert.equal(f.counts().charges, 1);
    assert.equal(f.memory.user().localAutomaticTopup?.daily?.amountMinor, 500);
    assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 0);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(2));
    await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, await f.getPayment());
    assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 5_000_000);
    f.memory.user().billingAccount!.prepaidSpentMicros = 5_000_000;
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(3));
    assert.equal(f.counts().charges, 1);
});

test('an alert storage failure preserves a wallet deposit and replays the same attempt without charging again', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    const alerts = f.memory.collection(CUSTOMER_BILLING_ALERTS);
    const insert = alerts.updateOne.bind(alerts);
    alerts.updateOne = async () => { throw new Error('Notification storage unavailable'); };
    try {
        await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, await f.getPayment());
        assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 5_000_000);
        assert.ok(f.memory.user().localAutomaticTopup?.charge);
        assert.equal(f.counts().charges, 1);
    } finally {
        alerts.updateOne = insert;
    }
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    assert.equal(f.memory.user().localAutomaticTopup?.charge, undefined);
    assert.equal(alerts.values.length, 1);
    assert.equal(f.counts().charges, 1);
    assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 5_000_000);
});

test('unknown charge is discovered once after new charges and consent have been turned off', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    f.loseChargeReply();
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    assert.equal(f.counts().charges, 1);
    assert.equal(f.memory.user().localAutomaticTopup?.issue, 'payment_unverified');
    assert.equal(f.memory.user().localAutomaticTopup?.charge?.submission, 'started');
    await f.update({ ...defaults, enabled: false });
    f.discoverCharge();
    await sweepAutomaticTopups(f.db, f.adapter, false, plus(2));
    await sweepAutomaticTopups(f.db, f.adapter, false, plus(3));
    assert.deepEqual(f.counts(), { charges: 1, revocations: 1 });
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 5_000_000);
    assert.equal(f.memory.user().localAutomaticTopup?.enabled, false);
});

test('a verified full return before credit clears the automatic slot after consent withdrawal', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    f.paymentStatus('pending');
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    const charged = f.memory.user().localAutomaticTopup?.charge;
    assert.ok(charged);
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 0);
    await f.update({ ...defaults, enabled: false });

    const returned = fullyReturned(await f.getPayment());
    const event = { ...f.event, resource: automaticRefund, relatedPayment: payment };
    await reconcileAutomaticTopupEvent(f.db, f.adapter, event, { ...returned, reversals: 'partial' });
    assert.equal(f.memory.user().localAutomaticTopup?.charge?.operationId, charged.operationId);
    assert.equal(f.memory.user().localAutomaticTopup?.issue, 'payment_unverified');
    assert.equal(f.memory.collection(BILLING_WALLET_ARCHIVE).values.length, 0);

    f.adapter.retrievePayment = async () => returned;
    await reconcileAutomaticTopupEvent(f.db, f.adapter, event, returned);
    await reconcileAutomaticTopupEvent(f.db, f.adapter, event, returned);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    const user = f.memory.user();
    assert.equal(user.localAutomaticTopup?.charge, undefined);
    assert.equal(user.localAutomaticTopup?.issue, undefined);
    assert.equal(user.localAutomaticTopup?.enabled, false);
    assert.equal(user.localAutomaticTopup?.daily?.amountMinor, 500);
    assert.equal(user.localAutomaticTopup?.monthly?.amountMinor, 500);
    assert.deepEqual(f.counts(), { charges: 1, revocations: 1 });
    assert.deepEqual(getPrepaidState(user), { fundedMicros: 0, spentMicros: 0, reservedMicros: 0, availableMicros: 0 });
    const [evidence] = f.memory.collection(BILLING_WALLET_ARCHIVE).values;
    assert.equal(f.memory.collection(BILLING_WALLET_ARCHIVE).values.length, 1);
    assert.equal(evidence.operationId, charged.operationId);
    assert.equal(evidence.principalMinor, 500);
    assert.equal(evidence.grossMinor, 540);
    assert.deepEqual(evidence.payment, payment);
    assert.deepEqual(evidence.refund, automaticRefund);

    Object.assign(f.memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    const manualAdapter: PaymentProviderAdapter = { ...f.adapter, startCheckout: async request => {
        assert.equal(request.purpose, 'wallet_topup');
        return { checkout: externalReference(scope, 'checkout', 'manual-after-return'), redirectUrl: 'https://checkout.example.test/manual' };
    } };
    const manual = await startLocalWalletCheckout(f.db, user.authSubject, 500, {
        success: 'https://app.example.test/settings', cancel: 'https://app.example.test/settings',
    }, async () => ({ adapter: manualAdapter, collectionEnabled: true, manualWalletOffer: offer }));
    assert.equal(manual.status, 'checkout_ready');
});

test('a full return reconciles a previously posted automatic deposit before clearing the slot', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    const alerts = f.memory.collection(CUSTOMER_BILLING_ALERTS);
    const insert = alerts.updateOne.bind(alerts);
    alerts.updateOne = async () => { throw new Error('Notification storage unavailable'); };
    const succeeded = await f.getPayment();
    try {
        await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, succeeded);
        assert.ok(f.memory.user().localAutomaticTopup?.charge);
        assert.equal(getPrepaidState(f.memory.user()).availableMicros, 5_000_000);
    } finally {
        alerts.updateOne = insert;
    }
    f.adapter.retrievePayment = async () => fullyReturned(succeeded);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    assert.equal(f.memory.user().localAutomaticTopup?.charge, undefined);
    assert.equal(f.memory.user().localAutomaticTopup?.issue, 'payment_refunded');
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 0);
    const [lot] = Object.values(f.memory.user().billingAccount!.fundingLots);
    assert.deepEqual(lot.reversalReceipts, [automaticRefund.id]);
    assert.equal(lot.revokedMicros, 5_000_000);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(2));
    assert.equal(f.counts().charges, 1);
});

test('Mongo fences a stale success writer against a concurrent terminal automatic refund',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI, timeout: 15_000 }, async () => {
        const f = fixture();
        await f.update();
        await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
        await sweepAutomaticTopups(f.db, f.adapter, true, clock);
        const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 5_000 }).connect();
        const db = client.db(`automatic_refund_${randomUUID().replaceAll('-', '')}`);
        const resume = Promise.withResolvers<void>();
        try {
            const user = f.memory.user();
            const users = db.collection<User>('users');
            await users.insertOne(user);
            const deposit = Promise.withResolvers<void>();
            const write = users.updateOne.bind(users);
            users.updateOne = async (filter, update, options) => {
                if (!Array.isArray(update) && update.$set?.billingAccount) {
                    deposit.resolve();
                    await resume.promise;
                }
                return write(filter, update, options);
            };
            const select = db.collection.bind(db);
            Object.assign(db, { collection: (name: string, options?: CollectionOptions) => name === 'users' ? users : select(name, options) });
            const succeeded = await f.getPayment();
            const event = { ...f.event, resource: payment };
            const stale = assert.rejects(reconcileAutomaticTopupEvent(db, f.adapter, event, succeeded), BillingBusyError);
            await deposit.promise;
            await reconcileAutomaticTopupEvent(db, f.adapter, event, fullyReturned(succeeded));
            resume.resolve();
            await stale;

            const latest = await users.findOne({ _id: user._id });
            assert.ok(latest);
            assert.equal(latest.localAutomaticTopup?.charge, undefined);
            assert.equal(latest.localAutomaticTopup?.daily?.amountMinor, 500);
            assert.equal(getPrepaidState(latest).fundedMicros, 0);
            assert.equal(await db.collection(BILLING_WALLET_ARCHIVE).countDocuments({ kind: 'automatic_refund' }), 1);
        } finally {
            resume.resolve();
            await db.dropDatabase();
            await client.close();
        }
    });

test('Mongo refuses to start an automatic charge when its final write crosses the paid boundary',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI, timeout: 15_000 }, async () => {
        const f = fixture();
        await f.update();
        await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
        const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 5_000 }).connect();
        const db = client.db(`automatic_expiry_${randomUUID().replaceAll('-', '')}`);
        try {
            const user = f.memory.user();
            const from = new Date(Date.now() - 60_000), end = new Date(Date.now() + 3000);
            const initialPayment = user.localBilling!.initialPayment;
            user.localBilling = { ...user.localBilling!, source: 'subscription', activatedAt: from,
                terms: { ...user.localBilling!.terms, interval: 'month' },
                subscription: externalReference(scope, 'subscription', 'base-subscription'), paidThrough: { start: from, end, payment: initialPayment },
            };
            const users = db.collection<User>('users');
            await users.insertOne(user);
            const write = users.updateOne.bind(users);
            let submissionMatches: number | undefined;
            users.updateOne = async (filter, update, options) => {
                if (!Array.isArray(update) && update.$set?.['localAutomaticTopup.charge.submission'] === 'started') {
                    await wait(Math.max(0, +end - Date.now() + 1));
                    const result = await write(filter, update, options);
                    submissionMatches = result.matchedCount;
                    return result;
                }
                return write(filter, update, options);
            };
            const select = db.collection.bind(db);
            Object.assign(db, { collection: (name: string, options?: CollectionOptions) => name === 'users' ? users : select(name, options) });
            assert.equal((await sweepAutomaticTopups(db, f.adapter, true)).failed, 0);
            assert.equal(submissionMatches, 0);
            assert.equal(f.counts().charges, 0);
            const latest = (await users.findOne({ _id: user._id }))!;
            assert.deepEqual(latest.localBilling, user.localBilling);
            assert.equal(latest.localAutomaticTopup?.charge, undefined);
            assert.equal(latest.localAutomaticTopup?.daily?.amountMinor, 0);
            assert.equal(latest.localAutomaticTopup?.monthly?.amountMinor, 0);
            assert.deepEqual(getPrepaidState(latest), getPrepaidState(user));
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    });

test('an unavailable revocation does not stop verification of a charge already submitted', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    f.loseChargeReply();
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    await f.update({ ...defaults, enabled: false });
    f.discoverCharge();
    f.failRevocation();
    const outcome = await sweepAutomaticTopups(f.db, f.adapter, false, plus(1));
    assert.equal(outcome.failed, 1);
    assert.deepEqual(f.counts(), { charges: 1, revocations: 1 });
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 5_000_000);
});

test('setting a limit below one block fails, and a terminal refusal adds no usage credit', async () => {
    const f = fixture();
    await assert.rejects(f.update({ ...defaults, dailyCapMinor: 499 }), /spending caps/);
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    f.paymentStatus('failed');
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(2));
    assert.equal(f.counts().charges, 1);
    assert.equal(f.memory.user().localAutomaticTopup?.issue, 'payment_failed');
    assert.equal(getPrepaidState(f.memory.user()).fundedMicros, 0);
});

test('erasure retains an uncertain collection for review and revokes the mandate without creating credit', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    f.loseChargeReply();
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    await retainFinancialSettlement(f.memory.user(), f.db);
    f.memory.collection('users').values = [];
    f.discoverCharge();
    await sweepAutomaticTopups(f.db, f.adapter, false, plus(1), true);
    await sweepAutomaticTopups(f.db, f.adapter, false, plus(2), true);
    assert.deepEqual(f.counts(), { charges: 1, revocations: 1 });
    assert.equal(f.memory.collection('billing_settlements').values[0].state, 'review');
    const erased = f.memory.collection('billing_deleted_accounts').values[0] as unknown as ReturnType<typeof f.memory.user>;
    assert.equal(erased.localAutomaticTopup?.closedAccountCharge?.payment?.id, payment.id);
    assert.equal(erased.localAutomaticTopup?.charge, undefined);
    assert.equal(erased.localAutomaticTopup?.authorization, undefined);
    assert.equal(getPrepaidState(erased).fundedMicros, 0);
    assert.equal(f.memory.collection('users').values.length, 0);
    const captured = await f.adapter.retrievePayment(payment);
    const refund = externalReference(scope, 'refund', 'after-closure-refund');
    const outcome = { ...captured, reversals: 'full' as const, reversalDetails: [{ reference: refund, status: 'reversed' as const,
        full: true as const, amount: { currency: 'USD', amountMinor: 500 } }] };
    await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, { ...outcome, netMinor: 499 });
    assert.equal(f.memory.collection('billing_settlements').values[0].state, 'review');
    const revision = f.memory.collection('billing_settlements').values[0].revision;
    await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, outcome);
    await reconcileAutomaticTopupEvent(f.db, f.adapter, { ...f.event, resource: payment }, outcome);
    assert.equal(f.memory.collection('billing_settlements').values[0].revision, Number(revision) + 1);
    const resolved = await f.db.collection<typeof erased>('billing_deleted_accounts').findOne({ _id: erased._id });
    assert.deepEqual(resolved?.localAutomaticTopup?.closedAccountCharge?.confirmedRefund, refund);
    assert.equal(getPrepaidState(resolved!).fundedMicros, 0);
});

test('a failed or canceled manual purchase blocks an automatic charge while its slot is open', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    Object.assign(f.memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    let status: PaymentSnapshot['status'] = 'failed';
    const operationId = 'open-manual-purchase';
    const manual = externalReference(scope, 'checkout', 'manual-checkout');
    const adapter: PaymentProviderAdapter = {
        ...f.adapter, startCheckout: async () => ({ checkout: manual, redirectUrl: 'https://checkout.example.test/manual' }),
        retrieveCheckout: async () => ({ checkout: manual, payment, status }),
        retrievePayment: async () => ({
            payment, checkout: manual, customer, status, total: { currency: 'USD', amountMinor: 500 }, netMinor: 500,
            correlation: { operationId, purpose: 'wallet_topup' }, kind: 'one_time', products: [{ offer, quantity: 1 }],
            servicePeriods: [], reversals: 'none',
        }),
    };
    const subject = f.memory.user().authSubject;
    const deps = { db: f.db, adapter, fulfill: async () => { throw new Error('Unexpected fulfillment'); } };
    await startProviderPurchase({ subject, offerVersion: 'manual-offer', request: {
        operationId, purpose: 'wallet_topup', customer, offer, price: { currency: 'USD', amountMinor: 500 },
        returnUrl: 'https://app.example.test/settings', cancelUrl: 'https://app.example.test/settings',
    } }, deps);
    assert.equal((await reconcileProviderPurchase(subject, operationId, deps))?.status, 'failed');
    await sweepAutomaticTopups(f.db, f.adapter, true, clock);
    assert.equal(f.counts().charges, 0);
    status = 'canceled';
    assert.equal((await reconcileProviderPurchase(subject, operationId, deps))?.status, 'canceled');
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    assert.equal(f.counts().charges, 0);
});

test('a stale reservation without the submission marker releases its UTC caps without contacting the provider', async () => {
    const f = fixture();
    await f.update();
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    const state = f.memory.user().localAutomaticTopup!;
    state.charge = { operationId: 'stopped-before-post', authorization, customer, amountMinor: 500, startedAt: clock, submission: 'reserved' };
    state.daily = { period: clock.toISOString().slice(0, 10), amountMinor: 500 };
    state.monthly = { period: clock.toISOString().slice(0, 7), amountMinor: 500 };
    await sweepAutomaticTopups(f.db, f.adapter, true, plus(1));
    assert.equal(f.counts().charges, 0);
    assert.equal(f.memory.user().localAutomaticTopup?.charge, undefined);
    assert.equal(f.memory.user().localAutomaticTopup?.daily?.amountMinor, 0);
    assert.equal(f.memory.user().localAutomaticTopup?.monthly?.amountMinor, 0);
});

async function demandFixture(dailyCapMinor = 1000, coverRequestedUsage = true) {
    const f = fixture();
    f.memory.user().localBilling!.tariffs = fixtureUsageTariffs('lifetime', undefined, 'demand-fixture', { transcription: '300' });
    f.memory.user().storageUsed = 0;
    await f.update({ ...defaults, dailyCapMinor, coverRequestedUsage });
    await reconcileAutomaticTopupEvent(f.db, f.adapter, f.event);
    const subject = f.memory.user().authSubject;
    await creditPrepaidFunds(subject, { id: 'credit', amountMicros: 5_000_000, source: 'test', reference: 'confirmed' }, f.db);
    await createTranscriptionReceipt(f.memory.user(), 'accepted', 'first', 'soniox', 'stt-async-v5', 15, 1024, f.db);
    const recordingId = new ObjectId();
    f.memory.collection('recordings').values.push({ _id: recordingId, authSubject: subject, duration: 15, fileSize: 1024, r2Key: 'fixture-audio' });
    const request = (attempt: string) => createTranscriptionReceipt(f.memory.user(), recordingId.toString(), attempt, 'gemini', 'gemini-3.5-transcribe', 15, 1024, f.db);
    const sweep = (minutes: number) => sweepAutomaticTopups(f.db, f.adapter, true, new Date(Date.now() + minutes * 60_000));
    return { ...f, request, sweep };
}

test('an awaited demand check crossing a Lifetime usage deadline releases the unsubmitted charge', async t => {
    const f = await demandFixture();
    await assert.rejects(f.request('blocked'), /Waiting for confirmed automatic top-ups/);
    const user = f.memory.user(), deadline = user.localAutomaticTopup!.demand!.expiresAt;
    const before = getPrepaidState(user);
    const recordings = f.memory.collection('recordings'), read = recordings.findOne.bind(recordings);
    const users = f.memory.collection('users'), write = users.updateOne.bind(users);
    t.mock.timers.enable({ apis: ['Date'], now: new Date() });
    let reachedBoundary = false, startWrites = 0;
    recordings.findOne = async filter => {
        const result = await read(filter);
        if (f.memory.user().localAutomaticTopup?.charge?.submission === 'reserved') {
            t.mock.timers.setTime(+deadline);
            reachedBoundary = true;
        }
        return result;
    };
    users.updateOne = async (filter, update, options) => {
        if (!Array.isArray(update) && (update.$set as Record<string, unknown> | undefined)?.['localAutomaticTopup.charge.submission'] === 'started') startWrites++;
        return write(filter, update, options);
    };
    assert.equal((await f.sweep(0)).failed, 0);
    assert.equal(reachedBoundary, true);
    assert.equal(startWrites, 0);
    assert.equal(f.counts().charges, 0);
    assert.equal(f.memory.user().localAutomaticTopup?.charge, undefined);
    assert.equal(f.memory.user().localAutomaticTopup?.daily?.amountMinor, 0);
    assert.equal(f.memory.user().localAutomaticTopup?.monthly?.amountMinor, 0);
    assert.deepEqual(getPrepaidState(f.memory.user()), before);
});

test('weighted audio admission funds a request larger than one block above the low-balance threshold', async () => {
    const f = await demandFixture();
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 2_000_000);
    await assert.rejects(f.request('blocked'), error => {
        const status = processingFailure(error);
        assert.equal(status.code, 'automatic_funding_pending');
        assert.equal(status.providerOutcome, 'not_started');
        assert.equal(status.fundingOperationId, f.memory.user().localAutomaticTopup?.demand?.operationId);
        return true;
    });
    const pending = automaticTopupStatus(f.memory.user().localAutomaticTopup).funding;
    assert.equal(pending?.requiredAvailableMicros, 9_000_000);
    await assert.rejects(f.request('repeated'), /Waiting for confirmed automatic top-ups/);
    assert.deepEqual(automaticTopupStatus(f.memory.user().localAutomaticTopup).funding, pending);

    f.paymentStatus('pending');
    const charged = f.adapter.automaticTopups!.charge;
    f.adapter.automaticTopups!.charge = input => {
        assert.equal(f.memory.user().stripeBillingLease, undefined);
        return charged(input);
    };
    await Promise.all([f.sweep(1), f.sweep(1)]);
    assert.equal(f.counts().charges, 1);
    await f.sweep(2);
    assert.equal(f.counts().charges, 1);
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 2_000_000);
    f.paymentStatus('succeeded');
    await f.sweep(3);
    assert.equal(f.counts().charges, 1);
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 7_000_000);
    await assert.rejects(f.request('too-early'), /Waiting for confirmed automatic top-ups/);
    await Promise.all([f.sweep(4), f.sweep(4)]);
    assert.equal(f.counts().charges, 2);
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 7_000_000);
    await f.sweep(5);
    assert.equal(automaticTopupStatus(f.memory.user().localAutomaticTopup).funding, undefined);
    const accepted = await f.request('funded');
    assert.equal(accepted.retailMicros, 9_000_000);
    assert.equal(getPrepaidState(f.memory.user()).reservedMicros, 12_000_000);
    await f.sweep(6);
    assert.equal(f.counts().charges, 2);
});

test('an operation that cannot be afforded within the full automatic cap remains a manual shortage', async () => {
    const f = await demandFixture(500);
    await assert.rejects(f.request('too-large'), /Add prepaid usage credit/);
    assert.equal(f.memory.user().localAutomaticTopup?.demand, undefined);
    await f.sweep(1);
    assert.equal(f.counts().charges, 0);
    assert.equal(getPrepaidState(f.memory.user()).reservedMicros, 3_000_000);
});

test('threshold-only consent cannot authorize a charge above the low-balance threshold', async () => {
    const f = await demandFixture(1000, false);
    delete f.memory.user().localAutomaticTopup!.coverRequestedUsage; // Saved before request-based funding existed.
    await assert.rejects(f.request('threshold-only'), /Add prepaid usage credit/);
    assert.equal(f.memory.user().localAutomaticTopup?.demand, undefined);
    await f.sweep(1);
    assert.equal(f.counts().charges, 0);
});

test('deleting the recording stops additional charges while an already submitted charge still settles', async () => {
    const f = await demandFixture();
    await assert.rejects(f.request('blocked'), /Waiting for confirmed automatic top-ups/);
    await f.sweep(1);
    assert.equal(f.counts().charges, 1);
    f.memory.collection('recordings').values = [];
    await f.sweep(2);
    assert.equal(getPrepaidState(f.memory.user()).availableMicros, 7_000_000);
    await f.sweep(3);
    assert.equal(f.counts().charges, 1);
    assert.equal(f.memory.user().localAutomaticTopup?.demand, undefined);
});
