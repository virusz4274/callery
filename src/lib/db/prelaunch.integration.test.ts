import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { Collections, getMongoClient, getMongoDb } from '@/lib/mongodb';
import { ONE_TIME_TRIAL } from '@/lib/installation-defaults';
import { assertValidDefaultPlan } from './default-plan';
import { createCoreIndexes } from './init/indexes';
import { seedPlans, seedSystemSettings } from './init/seed';
import { ensureUserProfile } from './users/ensure-profile';
import { findUserByAuthSubject } from './users/lookup';
import { updateUserProfile } from './users/profile';
import { incrementTranscriptionUsed } from './users/usage';
import { updateSystemSettingsDocument } from './system-settings';
import { toUserResponse } from './converters';
import { buildRecordingWriteData } from './recordings/write';
import { getRecordingsPageForExport } from './recordings/read';
import { upsertContacts } from './contacts/write/upsert-contacts';
import { claimNextExportJob, createExportJob, getExportJob, toExportJobResponse } from './export-jobs';
import { persistCheckpoint } from '@/lib/export-processor/lifecycle';
import { resolveTranscriptionProvider, type TranscriptionProvider } from '@/services/transcription';
import { UpdateProfileBodySchema } from '@/lib/schemas';
import type { Contact, Plan, Recording, SystemSettings } from './types';

// Opt-in and isolated: all application helpers connect to a fresh random database.
test('fresh profiles, settings, contacts and export checkpoints use the current data shapes', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async t => {
    const originalUri = process.env.MONGODB_URI;
    const uri = new URL(process.env.VOSIFT_TEST_MONGODB_URI!);
    uri.pathname = `/vt_profile_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    process.env.MONGODB_URI = uri.toString();
    const client = await getMongoClient();
    const db = await getMongoDb();

    try {
        await t.test('admin edits require initialization; initialization is complete and repeatable', async () => {
            await assert.rejects(updateSystemSettingsDocument({ maintenanceMode: true }), /db:init/);
            assert.equal(await db.collection(Collections.SYSTEM_SETTINGS).countDocuments(), 0);
            await assert.rejects(seedSystemSettings(db, Collections), /Seed plans/);
            await createCoreIndexes(db, Collections);
            const seeded = await seedPlans(db, Collections);
            assert.deepEqual([...seeded.created].sort(), ['custom', 'free-trial', 'internal', 'lifetime', 'pro', 'standard']);
            assert.deepEqual(seeded.preserved, []);
            assert.equal(await seedSystemSettings(db, Collections, true), 'created');

            const settings = await db.collection<SystemSettings>(Collections.SYSTEM_SETTINGS).findOne({});
            assert.ok(settings);
            const plan = await db.collection<Plan>(Collections.PLANS).findOne({ _id: settings.defaultPlanId });
            assert.equal(plan?.key, 'free-trial');
            assert.equal(plan?.interval, 'trial');
            const internal = await db.collection<Plan>(Collections.PLANS).findOne({ key: 'internal' });
            assert.ok(internal?.isActive);
            assert.throws(() => assertValidDefaultPlan(internal, true), /Free Trial/);
            assert.equal(assertValidDefaultPlan(internal, false).key, 'internal');
            assert.equal(settings.allowSignups, true);
            assert.equal(settings.transcriptionMultipliers, undefined);

            await updateSystemSettingsDocument({
                maintenanceMode: true,
                transcriptionMultipliers: { soniox: 2, elevenlabs: 4 },
            });
            await createCoreIndexes(db, Collections);
            assert.deepEqual(await seedPlans(db, Collections), { created: [], preserved: seeded.created });
            assert.equal(await seedSystemSettings(db, Collections, true), 'preserved');
            assert.equal(await db.collection(Collections.SYSTEM_SETTINGS).countDocuments(), 1);
            assert.equal(await db.collection(Collections.PLANS).countDocuments(), 6);
            for (const collection of ['billing_offer_publications', 'billing_offer_pointers', 'billing_founder_sales',
                'billing_provider_purchases', 'billing_provider_payment_claims']) {
                assert.equal(await db.collection(collection).countDocuments(), 0, `Initialization must leave ${collection} empty.`);
            }
            const repeated = await db.collection<SystemSettings>(Collections.SYSTEM_SETTINGS).findOne({});
            assert.equal(repeated?.maintenanceMode, true);
            assert.ok(repeated?.defaultPlanId.equals(settings.defaultPlanId));
            assert.deepEqual(repeated?.transcriptionMultipliers, { soniox: 2, elevenlabs: 4 });
        });

        await t.test('independent Better Auth profiles create complete profiles, including concurrent signup', async () => {
            for (const provider of ['local', 'another-user'] as const) {
                const results = await Promise.all(Array.from({ length: 4 }, () =>
                    ensureUserProfile(provider, `${provider}@example.com`, 'New User', undefined, false)
                ));
                assert.equal(results.filter(result => result.wasCreated).length, 1);
                const user = await findUserByAuthSubject(provider);
                assert.ok(user);
                assert.equal(user.storagePeakUsed, 0);
                assert.equal(user.storageUsed, 0);
                assert.equal(user.transcriptionUsed, 0);
                assert.equal(user.totalContacts, 0);
                assert.equal(user.role, 'user');
                assert.deepEqual(user.googleSync, { status: 'not_connected', lastError: null });
                assert.deepEqual(user.notificationSettings, { activityDigest: 'weekly' });
                assert.deepEqual(user.storageSettings, { deletionPolicy: 'never' });
                assert.deepEqual(user.transcriptionSettings, { autoTranscribe: true });
                assert.deepEqual(user.billingSettings, { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } });
                assert.equal(user.planKey, 'free-trial');
                assert.equal(user.storageAllocation, ONE_TIME_TRIAL.storageBytes);
                assert.equal(user.transcriptionAllocation, ONE_TIME_TRIAL.weightedSeconds);
                assert.equal(user.billingEntitlement?.source, 'trial');
                assert.ok(user.billingEntitlement.grantedAt instanceof Date);
                assert.deepEqual(user.trialEndsAt, new Date(+user.billingEntitlement.grantedAt + ONE_TIME_TRIAL.durationDays * 86400_000));
                assert.equal(user.localBilling, undefined);
                assert.equal(user.billingAccount, undefined);
                const returning = await ensureUserProfile(provider, `${provider}@example.com`, 'New User', undefined, true);
                assert.equal(returning.wasCreated, false);
                assert.deepEqual(returning.user.billingEntitlement, user.billingEntitlement);
                assert.deepEqual(returning.user.trialEndsAt, user.trialEndsAt);
                assert.equal(toUserResponse(user, 'Free Trial').googleSync.status, 'not_connected');
            }
        });

        await t.test('partial and concurrent profile edits preserve required siblings and literal names', async () => {
            const patch = UpdateProfileBodySchema.parse({
                notificationSettings: { activityDigest: 'monthly' },
                storageSettings: { deletionPolicy: '3m' },
                transcriptionSettings: { defaultModel: 'chosen-model' },
            });
            await updateUserProfile('local', patch);
            await Promise.all([
                updateUserProfile('local', { firstName: '$firstName' }),
                updateUserProfile('local', { lastName: 'Changed' }),
                updateUserProfile('local', { transcriptionSettings: { autoTranscribe: false } }),
            ]);
            const user = await findUserByAuthSubject('local');
            assert.ok(user);
            assert.equal(user.name, '$firstName Changed');
            assert.deepEqual(user.notificationSettings, { activityDigest: 'monthly' });
            assert.deepEqual(user.storageSettings, { deletionPolicy: '3m' });
            assert.deepEqual(user.transcriptionSettings, { autoTranscribe: false, defaultModel: 'chosen-model' });
            assert.equal((await findUserByAuthSubject('another-user'))?.name, 'New User');
            assert.equal(await updateUserProfile('missing', patch), null);
        });

        await t.test('self-host transcription counter receipts survive concurrent retries', async () => {
            await Promise.all(Array.from({ length: 8 }, () => incrementTranscriptionUsed('local', 15.1, 'stable-provider-receipt', db)));
            assert.equal((await findUserByAuthSubject('local'))?.transcriptionUsed, 16);
        });
        await t.test('all four provider choices survive profile serialization and unrelated edits', async () => {
            const providers: TranscriptionProvider[] = ['soniox', 'elevenlabs', 'gemini', 'openai_compat'];
            for (const defaultProvider of providers) {
                await updateUserProfile('local', UpdateProfileBodySchema.parse({ transcriptionSettings: { defaultProvider } }));
                const user = await updateUserProfile('local', { transcriptionSettings: { autoTranscribe: true } });
                assert.ok(user);
                const response = toUserResponse(user, 'Free Trial');
                assert.equal(response.transcriptionSettings.defaultProvider, defaultProvider);
                assert.equal(response.transcriptionSettings.defaultModel, 'chosen-model');
                assert.equal(resolveTranscriptionProvider(response), defaultProvider);
            }
        });

        const recordingIds: string[] = [];
        await t.test('contact sync links normalized phone numbers within the owner and unlinks removed numbers', async () => {
            for (const [index, authSubject] of ['local', 'local', 'another-user'].entries()) {
                const recording = { ...buildRecordingWriteData({
                    authSubject, contactId: null, contactName: 'Caller', phoneNumber: '+91 93530 96358',
                    r2Key: `test-recording-${index}`, fileName: `call-${index}.mp3`, standardizedDisplayName: `Call ${index}`,
                    fileSize: 100, mimeType: 'audio/mpeg',
                    duration: 60, recordedAt: new Date('2026-10-01T00:00:00Z'), transcriptionStatus: 'pending',
                    tags: [], isStarred: false, isArchived: false,
                }, new Date()), _id: new ObjectId() };
                await db.collection<Recording>(Collections.RECORDINGS).insertOne(recording);
                assert.equal(recording.normalizedPhoneNumber, '+919353096358');
                if (authSubject === 'local') recordingIds.push(recording._id.toString());
            }
            const contactInput = { googleContactId: 'people/test', name: 'Synced Contact', phoneNumbers: ['+919353096358'], email: null };
            assert.deepEqual(await upsertContacts('local', [contactInput]), { created: 1, updated: 0 });
            const contact = await db.collection<Contact>(Collections.CONTACTS).findOne({ authSubject: 'local' });
            assert.ok(contact);
            assert.equal(contact.totalRecordings, 2);
            assert.equal(await db.collection<Recording>(Collections.RECORDINGS).countDocuments({ authSubject: 'local', contactId: contact._id }), 2);
            assert.equal((await db.collection<Recording>(Collections.RECORDINGS).findOne({ authSubject: 'another-user' }))?.contactId, null);
            assert.equal((await findUserByAuthSubject('local'))?.totalContacts, 1);

            assert.deepEqual(await upsertContacts('local', [{ ...contactInput, phoneNumbers: [] }]), { created: 0, updated: 1 });
            assert.equal(await db.collection<Recording>(Collections.RECORDINGS).countDocuments({ authSubject: 'local', contactId: contact._id }), 0);
            assert.equal((await db.collection<Contact>(Collections.CONTACTS).findOne({ _id: contact._id }))?.totalRecordings, 0);
            await upsertContacts('local', []);
            assert.equal((await findUserByAuthSubject('local'))?.totalContacts, 0);
        });

        await t.test('stale exports resume with persisted parts and a deterministic cursor', async () => {
            const job = await createExportJob({
                authSubject: 'local', status: 'pending', progress: 0, totalRecordings: 0,
                processedRecordings: 0, parts: [], checkpoint: { nextPartNumber: 1 },
            });
            assert.deepEqual(toExportJobResponse(job).parts, []);
            const claimed = await claimNextExportJob();
            assert.equal(claimed?._id.toString(), job._id.toString());
            assert.equal(claimed?.checkpoint.nextPartNumber, 1);
            const [first] = await getRecordingsPageForExport('local', 1);
            await persistCheckpoint({
                jobId: job._id.toString(), authSubject: 'local', totalRecordings: 2, processedRecordings: 1,
                cursor: { recordedAt: first.recordedAt, id: first._id.toString() }, nextPartNumber: 2,
                parts: [{ key: 'export/part-001.zip', size: 1024 }],
                workerToken: claimed.workerToken,
            });
            await db.collection(Collections.EXPORT_JOBS).updateOne({ _id: job._id }, { $set: { updatedAt: new Date(0), workerLeaseUntil: new Date(0) } });
            const resumed = await claimNextExportJob();
            assert.ok(resumed);
            assert.equal(resumed.checkpoint.nextPartNumber, 2);
            assert.equal(resumed.parts[0].key, 'export/part-001.zip');
            assert.equal(resumed.processedRecordings, 1);
            const remaining = await getRecordingsPageForExport('local', 10, {
                recordedAt: resumed.checkpoint.cursorRecordedAt!, id: resumed.checkpoint.cursorId!,
            });
            assert.deepEqual([first._id.toString(), ...remaining.map(recording => recording._id.toString())], recordingIds.sort());
            assert.equal(remaining.length, 1);
            assert.equal(await getExportJob(job._id.toString(), 'another-user'), null);
            assert.equal(await claimNextExportJob(), null);
        });
    } finally {
        await db.dropDatabase();
        await client.close();
        if (originalUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = originalUri;
    }
});
