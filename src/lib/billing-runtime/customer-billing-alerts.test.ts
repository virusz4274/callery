import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Db } from 'mongodb';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { externalReference } from '@/lib/billing/providers/contract';
import type { Notification, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { fixtureUsageTariffs, userFixture } from '@/lib/stripe/test-support';
import { getBillingAccount } from './account-ledger';
import { BILLING_INDEX_GROUPS } from './account-indexes';
import { CUSTOMER_BILLING_ALERTS, processLocalBillingNotifications, queueAutomaticTopupLimitAlert, queueLocalBillingAlert } from './customer-billing-alerts';

const now = new Date('2026-11-07T13:00:00Z');
const later = (minutes: number) => new Date(+now + minutes * 60_000);
const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'private-merchant' } as const;
const customer = externalReference(scope, 'customer', 'private-customer');
const payment = externalReference(scope, 'payment', 'private-payment');
const authorization = externalReference(scope, 'authorization', 'private-authorization');
const offer = externalReference(scope, 'offer', 'private-offer');
const subscription = externalReference(scope, 'subscription', 'private-subscription');

async function isolatedDb(work: (db: Db) => Promise<void>) {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 15_000 });
    const db = client.db(`vt_alert_${randomUUID().replaceAll('-', '')}`);
    try {
        const indexes = BILLING_INDEX_GROUPS.find(row => row.collection === CUSTOMER_BILLING_ALERTS);
        await db.collection(CUSTOMER_BILLING_ALERTS).createIndexes(indexes!.indexes);
        await work(db);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
}

function owner(authSubject: string, paidUntil = new Date('2026-12-01T00:00:00Z')) {
    const start = new Date('2026-11-01T00:00:00Z');
    const localBilling: LocalBillingAccount = { version: 1, contractId: `contract-${authSubject}`, source: 'subscription', state: 'active',
        customer, offer, subscription, activatedAt: start, initialPayment: payment, paidThrough: { start, end: paidUntil, payment },
        terms: { planKey: 'standard', interval: 'month', catalogVersion: 'fixture', price: { currency: 'USD', amountMinor: 1000 } },
        tariffs: fixtureUsageTariffs(), allowance: { storageBytes: 2 * 1024 ** 3, transcriptionSeconds: 60 } };
    return userFixture({ authSubject, planKey: 'standard', localBilling, billingSettings: { allowOverage: true }, billingAccount: getBillingAccount({}) });
}

test('low wallet credit alerts require prepaid use and survive clearing the notification inbox', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, () =>
    isolatedDb(async db => {
        const included = owner('included');
        const low = owner('low');
        Object.assign(low.billingAccount!, { prepaidFundedMicros: 5_000_000, prepaidSpentMicros: 4_250_001 });
        const pending = owner('pending');
        pending.localAutomaticTopup = { ...automaticTopupDefaults, enabled: true, revision: 0, authorization,
            charge: { operationId: 'payment-in-progress', authorization, customer, amountMinor: 500, startedAt: now, submission: 'started' } };
        const users = db.collection<User>(Collections.USERS);
        const notices = db.collection<Notification>(Collections.NOTIFICATIONS);
        await users.insertMany([included, low, pending]);
        assert.equal((await processLocalBillingNotifications(db, now)).delivered, 1);
        const notification = await notices.findOne({});
        assert.equal(notification?.userId.toString(), low._id.toString());
        assert.equal(notification?.title, 'Your usage credit is low');
        await notices.deleteMany({});
        assert.equal((await processLocalBillingNotifications(db, later(10))).delivered, 0);
        assert.equal(await notices.countDocuments(), 0);
    }));

test('verified economic outcomes dedupe per attempt and keep payment references out of the inbox', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, () =>
    isolatedDb(async db => {
        const user = owner('settled');
        user.localAutomaticTopup = { ...automaticTopupDefaults, enabled: true, revision: 0, authorization,
            charge: { operationId: 'current-verification', authorization, customer, amountMinor: 500, startedAt: now, submission: 'started' } };
        await db.collection<User>(Collections.USERS).insertOne(user);
        await Promise.all([
            queueLocalBillingAlert(db, user, 'private-payment-do-not-display', { kind: 'automatic_credit_added', principalMinor: 500 }, now),
            queueLocalBillingAlert(db, user, 'private-payment-do-not-display', { kind: 'automatic_credit_added', principalMinor: 500 }, now),
            queueLocalBillingAlert(db, user, 'declined-attempt', { kind: 'automatic_payment_failed' }, now),
            queueLocalBillingAlert(db, user, 'current-verification', { kind: 'automatic_action_required', operationId: 'current-verification' }, now),
            queueLocalBillingAlert(db, user, 'old-verification', { kind: 'automatic_action_required', operationId: 'old-verification' }, now),
        ]);
        const result = await processLocalBillingNotifications(db, later(1));
        assert.equal(result.delivered, 3);
        assert.equal(result.suppressed, 1);
        const notices = await db.collection<Notification>(Collections.NOTIFICATIONS).find({}).toArray();
        assert.ok(notices.some(row => row.message.includes('$5.00')));
        assert.ok(notices.some(row => row.message.includes('added no credit')));
        assert.ok(notices.some(row => row.title === 'Usage payment needs verification'));
        assert.ok(notices.every(row => row.link === '/settings?tab=billing'));
        assert.doesNotMatch(JSON.stringify(notices), /private-payment|declined-attempt|private-customer/);
        assert.equal((await processLocalBillingNotifications(db, later(10))).delivered, 0);
    }));

test('current limits, cleared renewals and erased owners are rechecked at delivery', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, () =>
    isolatedDb(async db => {
        const limited = owner('limit');
        limited.localAutomaticTopup = { ...automaticTopupDefaults, enabled: true, revision: 0, authorization,
            dailyCapMinor: 500, daily: { period: '2026-11-07', amountMinor: 500 } };
        const renewed = owner('renewed', later(-60));
        const overdue = owner('overdue', later(-60));
        const deleted = owner('deleted');
        const users = db.collection<User>(Collections.USERS);
        await users.insertMany([limited, renewed, overdue, deleted]);
        await queueAutomaticTopupLimitAlert(db, limited, now);
        for (const user of [renewed, overdue]) await queueLocalBillingAlert(db, user, 'first-missed-renewal', {
            kind: 'renewal_unpaid', contractId: user.localBilling!.contractId, paidThrough: user.localBilling!.paidThrough!.end,
        }, now);
        await users.updateOne({ _id: renewed._id }, { $set: { 'localBilling.paidThrough.end': later(60) } });
        await users.deleteOne({ _id: deleted._id });
        await queueLocalBillingAlert(db, deleted, 'after-erasure', { kind: 'automatic_payment_failed' }, now);
        const result = await processLocalBillingNotifications(db, later(1));
        assert.equal(result.suppressed, 1);
        const notices = await db.collection<Notification>(Collections.NOTIFICATIONS).find({}).toArray();
        assert.deepEqual(notices.filter(row => row.title === 'Your renewal needs attention').map(row => row.userId.toString()), [overdue._id.toString()]);
        assert.ok(notices.some(row => row.title === 'Automatic purchase limit reached'));
        assert.equal(await db.collection(CUSTOMER_BILLING_ALERTS).countDocuments({ authSubject: deleted.authSubject }), 0);
    }));

test('migration alerts track approved checkout authority, expiry, and confirmed handoff', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, () =>
    isolatedDb(async db => {
        const user = owner('migration');
        const contract = user.localBilling!;
        delete user.localBilling;
        const authorization: NonNullable<User['billingMigration']> = {
            version: 1, state: 'authorized', authorizationId: 'transfer', reviewId: 'review', sourceCheckpointId: 'checkpoint',
            sourceClearanceFingerprint: 'fingerprint', sourceScope: { provider: 'stripe', environment: 'test', merchantAccount: 'legacy-fixture' },
            proposedCutoverAt: later(-1), authorizedAt: later(-1), checkoutUntil: later(6),
            destinationOffer: { ...contract.terms, offer, tariffs: contract.tariffs, allowance: contract.allowance },
        };
        user.billingMigration = authorization;
        const users = db.collection<User>(Collections.USERS);
        await users.insertOne(user);
        await processLocalBillingNotifications(db, now);
        await processLocalBillingNotifications(db, later(7));
        await users.updateOne({ _id: user._id }, { $set: { localBilling: contract, billingMigration: {
            ...authorization, state: 'applied', appliedAt: later(10), destinationContractId: contract.contractId,
            retiredStripe: { overageConsent: false }, destinationPayment: payment,
        } } });
        await processLocalBillingNotifications(db, later(13));
        await processLocalBillingNotifications(db, later(20));
        const notices = await db.collection<Notification>(Collections.NOTIFICATIONS).find({}).sort({ createdAt: 1 }).toArray();
        assert.deepEqual(notices.map(row => [row.title, row.createdAt.toISOString()]), [
            ['Billing transfer approved', later(-1).toISOString()],
            ['Billing transfer checkout window ended', later(6).toISOString()],
            ['Billing transfer complete', later(10).toISOString()],
        ]);
    }));
