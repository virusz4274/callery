import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { sweepAutomaticTopups } from '@/lib/billing-runtime/automatic-topups';
import type { User } from '@/lib/db/types';
import { reserveLocalUploadUsage } from '@/lib/billing-runtime/local-usage-ledger';
import { creditPrepaidFunds } from '@/test/billing-fixtures';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { fixtureUsageTariffs, userFixture } from '@/test/billing-fixtures';
import { cancelUpload, ensureUploading, initializeUpload, uploadResponse, type UploadSession } from './uploads';
import { ingestionStorage } from './storage';
import { processIngestion } from './worker';
import { localUsageWindow } from '@/lib/billing/local-usage';
import type { IngestionJob } from './jobs';

const GiB = 1024 ** 3;
const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'fixture' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const authorization = externalReference(scope, 'authorization', 'mandate');
const offer = externalReference(scope, 'offer', 'lifetime');

async function fixture(t: TestContext, db: Db, storageConsent: boolean) {
    const now = new Date(), tick = (minutes: number) => new Date(+now + minutes * 60_000);
    const users = db.collection<User>('users'), uploads = db.collection<UploadSession>('integration_uploads');
    const user = userFixture({
        storageUsed: 0, billingSettings: { allowOverage: true }, localBilling: {
            version: 1, source: 'lifetime', state: 'active', contractId: 'fixture-contract', customer, offer,
            initialPayment: externalReference(scope, 'payment', 'lifetime-payment'), activatedAt: new Date('2025-01-01'),
            allowance: { storageBytes: GiB, transcriptionSeconds: 0 },
            terms: { planKey: 'lifetime', catalogVersion: 'fixture', interval: 'lifetime', price: { currency: 'USD', amountMinor: 10_000 } },
            tariffs: fixtureUsageTariffs('lifetime', 'fixture', { storage: '0.9' }),
        }, localAutomaticTopup: { ...automaticTopupDefaults, enabled: true, coverRequestedUsage: true, coverStorageUploads: storageConsent, authorization, revision: 1 },
    });
    await users.insertOne(user);
    const owner = user.authSubject, id = randomUUID(), fileSize = 1.5 * GiB;
    const session: UploadSession = {
        _id: id, owner, integrationId: 'browser', requestKey: 'fixed-retry-key', fingerprint: 'owned-request', mode: 'browser', state: 'initializing',
        input: { fileName: 'fixture.mp3', fileSize, mimeType: 'audio/mpeg', tags: [] }, stagingKey: 'fixture/staging', finalKey: 'fixture/final',
        prepared: { contactId: null, contactName: null, phoneNumber: '', extension: 'mp3', mimeType: 'audio/mpeg', recordedAt: now,
            standardizedDisplayName: 'Synthetic recording', r2Key: 'fixture/final' },
        createdAt: now, expiresAt: tick(60), leaseUntil: new Date(0), cleanupPending: false,
    };
    await uploads.insertOne(session);
    await creditPrepaidFunds(owner, { id: 'opening', amountMicros: 2_000_000, source: 'fixture', reference: 'settled-opening' }, db);
    await reserveLocalUploadUsage(owner, 'prior-upload', GiB / 2, now, db);
    const readUser = async () => (await users.findOne({ authSubject: owner }))!;
    const staged = t.mock.method(ingestionStorage, 'create', async () => {
        const current = await readUser();
        assert.equal(current.uploadReservations?.[id], fileSize);
        assert.equal(current.uploadReservations?.['prior-upload'], GiB / 2);
        assert.equal(getPrepaidState(current).reservedMicros, 9_000_000);
        return 'fixture-multipart';
    });
    const removed = t.mock.method(ingestionStorage, 'remove', async () => {});
    t.mock.method(ingestionStorage, 'abort', async () => {});
    let charges = 0;
    const proofs = new Map<string, PaymentSnapshot>();
    const provider: PaymentProviderAdapter = {
        scope, startCheckout: async () => { throw new Error('Unexpected checkout'); }, retrieveCheckout: async () => { throw new Error('Unexpected checkout'); },
        verifyWebhook: async () => { throw new Error('Unexpected webhook'); }, retrievePayment: async payment => proofs.get(payment.id)!,
        automaticTopups: {
            retrieve: async () => ({ authorization, customer, offer, status: 'ready' }), revoke: async () => {},
            charge: async input => {
                const payment = externalReference(scope, 'payment', `topup-${++charges}`);
                proofs.set(payment.id, { payment, customer, authorization, total: input.amount, netMinor: input.amount.amountMinor,
                    kind: 'on_demand', products: [], servicePeriods: [], reversals: 'none', status: 'pending',
                    correlation: { purpose: 'wallet_topup', operationId: input.operationId } });
                return payment;
            },
        },
    };
    const success = (block: number) => { proofs.get(`topup-${block}`)!.status = 'succeeded'; };
    const sweep = (minutes: number) => sweepAutomaticTopups(db, provider, true, tick(minutes));
    const due = () => uploads.updateOne({ _id: id, state: 'waiting_for_funding' }, { $set: { leaseUntil: new Date(0) } });
    return { users, readUser, session, uploads, id, staged, removed, charges: () => charges, sweep, due, success };
}

test('durable cloud upload funding stages bytes only after confirmed prepaid credit', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async t => {
    const previousBilling = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
    await client.connect();
    const db = client.db(`vt_storage_${randomUUID().replaceAll('-', '').slice(0, 20)}`);
    try {
        await t.test('two verified blocks fund the same browser session without releasing existing reservations', async subtest => {
            const f = await fixture(subtest, db, true);
            const wait = await initializeUpload(f.session, db);
            assert.equal(wait.state, 'waiting_for_funding');
            assert.equal(wait.storageUploadId, undefined);
            assert.equal(uploadResponse(wait).funding?.operationId, (await f.readUser()).localAutomaticTopup?.demand?.operationId);
            assert.equal((await f.readUser()).localAutomaticTopup?.demand?.requiredAvailableMicros, 9_000_000);
            assert.throws(() => ensureUploading(wait), { code: 'automatic_funding_pending' });
            assert.equal(f.staged.mock.callCount(), 0);
            assert.equal((await f.readUser()).uploadReservations?.[f.id], undefined);
            await f.sweep(1);
            await processIngestion(20, db);
            assert.equal(f.charges(), 1);
            assert.equal(f.staged.mock.callCount(), 0);
            f.success(1);
            await f.sweep(2);
            await f.due();
            await processIngestion(20, db);
            assert.equal(getPrepaidState(await f.readUser()).availableMicros, 7_000_000);
            assert.equal(f.staged.mock.callCount(), 0);
            await f.sweep(3);
            assert.equal(f.charges(), 2);
            f.success(2);
            await f.sweep(4);
            await f.due();
            const restarted = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
            try {
                await restarted.connect();
                await Promise.all([processIngestion(20, db), processIngestion(20, restarted.db(db.databaseName))]);
            } finally { await restarted.close(); }
            const ready = (await f.uploads.findOne({ _id: f.id }))!;
            assert.equal(ready.state, 'uploading');
            assert.equal(ready.storageUploadId, 'fixture-multipart');
            assert.equal(ready.fundingWait, undefined);
            ensureUploading(ready);
            assert.equal(f.staged.mock.callCount(), 1);
            assert.equal(getPrepaidState(await f.readUser()).availableMicros, 3_000_000);
        });
        await db.dropDatabase();
        await t.test('transcription funding consent cannot authorize staging purchases', async subtest => {
            const f = await fixture(subtest, db, false);
            await assert.rejects(initializeUpload(f.session, db), { code: 'prepaid_credit_required' });
            await f.sweep(1);
            assert.equal((await f.readUser()).localAutomaticTopup?.demand, undefined);
            assert.equal(f.staged.mock.callCount(), 0);
            assert.equal(f.charges(), 0);
        });
        await db.dropDatabase();
        await t.test('cancellation stops the next block while a submitted payment can still settle to wallet credit', async subtest => {
            const f = await fixture(subtest, db, true);
            const waiting = await initializeUpload(f.session, db);
            await f.sweep(1);
            assert.equal(f.charges(), 1);
            const cancelled = await cancelUpload(waiting, db);
            assert.equal(cancelled.state, 'cancelled');
            assert.equal(f.removed.mock.callCount(), 0);
            f.success(1);
            await f.sweep(2);
            await processIngestion(20, db);
            await f.sweep(3);
            assert.equal(f.charges(), 1);
            assert.equal(f.staged.mock.callCount(), 0);
            assert.equal(getPrepaidState(await f.readUser()).availableMicros, 7_000_000);
        });
        await db.dropDatabase();
        await t.test('the storage signal cannot displace a queued transcription signal', async subtest => {
            const f = await fixture(subtest, db, true);
            const user = await f.readUser(), now = new Date(), recordingId = new ObjectId().toHexString();
            const jobId = `manual:${recordingId}`, operationId = 'audio-priority', attemptId = randomUUID();
            const contract = user.localBilling!;
            await db.collection<IngestionJob>('integration_jobs').insertOne({ _id: jobId, owner: user.authSubject, recordingId, attemptId,
                options: { provider: 'gemini' }, automatic: false, createdAt: now, leaseUntil: now,
                state: 'waiting_for_funding', fundingWait: { operationId, expiresAt: new Date(+now + 900_000) } });
            await f.users.updateOne({ _id: user._id }, { $set: { 'localAutomaticTopup.demand': {
                operationId, contractId: contract.contractId, periodId: localUsageWindow(contract, now)!.id, recordingId, duration: 60,
                weightedSeconds: 180, fileSize: 100, dispatch: { jobId, attemptId }, requiredAvailableMicros: 9_000_000,
                fundedThroughMicros: 9_000_000, expiresAt: new Date(+now + 900_000),
            } } });
            await assert.rejects(initializeUpload(f.session, db), { code: 'prepaid_credit_required' });
            assert.equal((await f.readUser()).localAutomaticTopup?.demand?.operationId, operationId);
            assert.equal(f.staged.mock.callCount(), 0);
        });
        await db.dropDatabase();
        await t.test('expiration retires the unfunded staging wait without creating a remote upload', async subtest => {
            const f = await fixture(subtest, db, true);
            assert.equal((await initializeUpload(f.session, db)).state, 'waiting_for_funding');
            await f.uploads.updateOne({ _id: f.id }, { $set: { 'fundingWait.expiresAt': new Date(Date.now() - 1000) } });
            await processIngestion(20, db);
            await f.sweep(1);
            const expired = await f.uploads.findOne({ _id: f.id });
            assert.equal(expired?.state, 'expired');
            assert.equal(expired?.errorCode, 'funding_wait_expired');
            assert.equal((await f.readUser()).localAutomaticTopup?.demand, undefined);
            assert.equal(f.staged.mock.callCount(), 0);
            assert.equal(f.removed.mock.callCount(), 0);
            assert.equal(f.charges(), 0);
        });
    } finally {
        if (previousBilling === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = previousBilling;
        await db.dropDatabase();
        await client.close();
    }
});
