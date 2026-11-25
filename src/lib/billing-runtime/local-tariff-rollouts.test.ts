import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Db } from 'mongodb';
import { localUsageNoticeLeadMs, localUsageTariffPresentation, reserveLocalAudio, settleLocalAudio } from '@/lib/billing/local-usage';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { getBillingAccount, mutateBillingAccount } from './account-ledger';
import { openLocalBillingPeriod, releaseLocalUploadUsage, reserveLocalUploadUsage } from './local-usage-ledger';
import { userFixture } from '@/test/billing-fixtures';
import type { User } from '@/lib/db/types';
import { processLocalUsageTariffRollouts, scheduleLocalUsageTariffRollout } from './local-tariff-rollouts';

const scope = { provider: 'test-payment-processor', merchantAccount: 'local-rates', environment: 'test' as const };
const starts = new Date('2026-01-31T09:00:00Z');
const ends = new Date('2027-01-31T09:00:00Z');
const dates = { first: new Date('2026-02-01T09:00:00Z'), retry: new Date('2026-03-07T09:00:00Z'), due: new Date('2026-04-30T09:00:00Z'), next: new Date('2026-05-31T09:00:00Z') };
const publication = (rate: string, price = 8000) => prepareOfferPublication({ offers: [{
    key: 'standard', name: 'Standard', description: '', features: [], interval: 'year', amountMinor: price,
    storageBytes: 1000, weightedSeconds: 3600, storageCentsPerMilliGiB: rate, transcriptionCentsPerWeightedBlock: rate,
}], bindings: [{ key: 'standard', productId: 'annual-product' }] }, scope);

async function fixture(db: Db, revisedPrice?: number) {
    const original = await publishOfferCatalog(db, publication('0.125'), null, 'synthetic-admin', async () => {});
    const revised = await publishOfferCatalog(db, publication('0.25', revisedPrice), original._id, 'synthetic-admin', async () => {});
    const { offer, tariffs, allowance, price, catalogVersion, planKey, interval } = findPublishedOffer(original, 'standard', original.offers[0].catalogVersion);
    const scoped = { provider: scope.provider, merchantAccount: scope.merchantAccount, environment: scope.environment };
    const payment = { ...scoped, kind: 'payment' as const, id: 'annual-payment' };
    const account: LocalBillingAccount = { version: 1, state: 'active', source: 'subscription', contractId: 'year-contract',
        activatedAt: starts, paidThrough: { start: starts, end: ends, payment }, initialPayment: payment,
        customer: { ...scoped, kind: 'customer', id: 'buyer' }, subscription: { ...scoped, kind: 'subscription', id: 'recurring-contract' },
        offer, terms: { planKey, interval, price, catalogVersion }, tariffs, allowance };
    const billingAccount = getBillingAccount({});
    billingAccount.prepaidFundedMicros = 5_000_000;
    billingAccount.fundingLots['deposit-fixture'] = { id: 'deposit-fixture', reference: 'wallet-payment', source: scope.provider,
        kind: 'prepaid', creditedMicros: 0, amountMicros: 5_000_000, createdAt: starts };
    const user = userFixture({ localBilling: account, planKey, storageUsed: 0, billingAccount, billingSettings: { allowOverage: true },
        billingEntitlement: { source: 'subscription', grantedAt: starts } });

    await db.collection<User>('users').insertOne(user);
    return { user, original, revised };
}

async function withDb(run: (db: Db) => Promise<void>) {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_local_tariff_${randomUUID().replaceAll('-', '')}`);
    try { await run(db); } finally { await db.dropDatabase(); await client.close(); }
}

test('publishing leaves existing terms pinned and failed email postpones an explicit notice by at least 30 days', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    await withDb(async db => {
        const { user, revised } = await fixture(db);
        const users = db.collection<User>('users'), reload = async () => (await users.findOne({ _id: user._id }))!;
        const phase = (now: Date, sendEmail: () => Promise<boolean>) => processLocalUsageTariffRollouts(db, 20, { now: () => now, sendEmail });
        assert.deepEqual(await phase(dates.first, async () => { throw new Error('Publishing alone sends no notices'); }),
            { discovered: 0, scheduled: 0, waiting: 0, failed: 0 });
        await scheduleLocalUsageTariffRollout(db, scope, revised._id, 'synthetic-admin', dates.first);
        assert.equal((await phase(dates.first, () => Promise.resolve(false))).waiting, 1);
        assert.equal((await reload()).localBilling?.usageTariffRollout?.state, 'notifying');
        assert.equal((await reload()).localBilling?.tariffs.storage.unitAmountDecimal, '0.125');
        assert.equal(await db.collection('notifications').countDocuments(), 1);
        let deliveries = 0;
        const send = async () => { deliveries++; return true; };
        const results = await Promise.all([phase(dates.retry, send), phase(dates.retry, send)]);
        assert.equal(results.reduce((sum, result) => sum + result.scheduled, 0), 1);
        assert.equal(deliveries, 1);
        assert.equal(await db.collection('notifications').countDocuments(), 1);
        const scheduled = (await reload()).localBilling!.usageTariffRollout!;
        assert.equal(scheduled.state, 'scheduled');
        assert.equal(scheduled.effectiveAt.toISOString(), dates.due.toISOString());
        assert.ok(scheduled.effectiveAt.valueOf() - scheduled.noticedAt.valueOf() >= localUsageNoticeLeadMs);
        const owned = await reload();
        assert.equal(owned.localBilling?.terms.catalogVersion, user.localBilling?.terms.catalogVersion);
        assert.equal(owned.localBilling?.terms.price.amountMinor, 8000);
        assert.equal(owned.billingAccount?.prepaidFundedMicros, 5_000_000);
    });
});

test('tariff-only activation is atomic at a monthly boundary and accepted audio retains its original charge', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    await withDb(async db => {
        const { user, revised } = await fixture(db);
        const subject = user.authSubject, users = db.collection<User>('users');
        await scheduleLocalUsageTariffRollout(db, scope, revised._id, 'synthetic-admin', dates.retry);
        assert.equal((await processLocalUsageTariffRollouts(db, 20, { now: () => dates.retry, sendEmail: async () => true })).scheduled, 1);
        const acceptedAt = new Date(dates.due.getTime() - 1_000);
        const accepted = await mutateBillingAccount(subject, (account, latest) => {
            const period = openLocalBillingPeriod(account, latest, acceptedAt);
            const row = reserveLocalAudio(account, period, { id: 'accepted-audio', acceptedAt, consumedSeconds: 3720, allowOverage: true,
                executionPolicy: {} as never });
            return { id: period.id, max: row.heldMicros, rate: period.transcription.tariff.unitAmountDecimal };
        }, db);
        assert.equal(accepted.rate, '0.125');
        const newWindows = await Promise.all(Array.from({ length: 3 }, () => mutateBillingAccount(subject,
            (account, current) => openLocalBillingPeriod(account, current, dates.due), db)));
        assert.equal(new Set(newWindows.map(window => window.id)).size, 1);
        assert.equal(newWindows[0].transcription.tariff.unitAmountDecimal, '0.25');
        const settlement = await mutateBillingAccount(subject, account => settleLocalAudio(account, 'accepted-audio', accepted.id), db);
        assert.equal(settlement.chargedMicros, accepted.max);
        const result = await users.findOne({ _id: user._id });
        assert.equal(result?.localBilling?.usageTariffRollout?.state, 'applied');
        assert.equal(result?.localBilling?.paidThrough?.end.getTime(), ends.getTime());
        assert.equal(result?.billingAccount?.prepaidSpentMicros, accepted.max);
        assert.equal(result?.billingAccount?.prepaidReservedMicros, 0);
    });
});

test('staged uploads retain their existing rate and postpone the new tariff to a later window', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    await withDb(async db => {
        const { user, revised } = await fixture(db);
        await scheduleLocalUsageTariffRollout(db, scope, revised._id, 'synthetic-admin', dates.retry);
        await processLocalUsageTariffRollouts(db, 20, { now: () => dates.retry, sendEmail: async () => true });
        const before = new Date(dates.due.getTime() - 1000);
        await reserveLocalUploadUsage(user.authSubject, 'staged-upload', 2048, before, db);
        const open = (at: Date) => mutateBillingAccount(user.authSubject, (account, latest) => openLocalBillingPeriod(account, latest, at), db);
        assert.equal((await open(dates.due)).storage.tariff.unitAmountDecimal, '0.125');
        await releaseLocalUploadUsage(user.authSubject, 'staged-upload', db);
        const saved = (await db.collection<User>('users').findOne({ _id: user._id }))!;
        assert.equal(localUsageTariffPresentation(saved.localBilling!, saved.billingAccount, dates.due).upcoming?.effectiveAt.getTime(), dates.next.getTime());
        assert.equal((await open(dates.next)).storage.tariff.unitAmountDecimal, '0.25');
    });
});

test('a changed base price is excluded from the tariff-only cohort', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    await withDb(async db => {
        const { revised } = await fixture(db, 9000);
        await scheduleLocalUsageTariffRollout(db, scope, revised._id, 'synthetic-admin', dates.retry);
        const run = await processLocalUsageTariffRollouts(db, 20, { now: () => dates.retry, sendEmail: async () => { throw new Error('No matching policy'); } });
        assert.deepEqual(run, { discovered: 0, waiting: 0, scheduled: 0, failed: 0 });
        assert.equal(await db.collection('notifications').countDocuments(), 0);
    });
});
