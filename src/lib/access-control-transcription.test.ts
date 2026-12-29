import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';

import type { User } from '@/lib/db/types';
import { weightedBlocks } from '@/lib/billing/catalog';
import { ONE_TIME_TRIAL } from '@/lib/installation-defaults';
import { contractFixture } from '@/test/billing-fixtures';

async function getAccessControlTranscriptionModule() {
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    return import('@/lib/access-control-transcription');
}

function createUser(overrides: Partial<User> = {}): User {
    return {
        _id: new ObjectId(),
        authSubject: 'user-1',
        googleSync: { status: 'not_connected' },
        email: 'user@example.com',
        firstName: 'Test',
        lastName: 'User',
        name: 'Test User',
        phoneNumber: '',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        role: 'user',
        planKey: 'pro',
        billingEntitlement: { source: 'subscription', reference: 'sub_test', grantedAt: new Date('2026-01-01') },
        localBilling: contractFixture({ allowance: { storageBytes: 1_000, transcriptionSeconds: 3600 } }),
        trialEndsAt: new Date('2100-01-01'),
        timezone: 'UTC',
        notificationSettings: {
            activityDigest: 'weekly',
        },
        transcriptionSettings: {
            autoTranscribe: true,
        },
        storageSettings: {
            deletionPolicy: 'never',
        },
        storageUsed: 0,
        storagePeakUsed: 0,
        storageAllocation: 1_000,
        transcriptionUsed: 3500,
        transcriptionAllocation: 3600,
        totalContacts: 0,
        totalRecordings: 0,
        totalDuration: 0,
        billingSettings: { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } },
        ...overrides,
    };
}

test('blocks paid users from exceeding transcription allocation when overage is disabled', async () => {
    const { checkTranscriptionAccess } = await getAccessControlTranscriptionModule();
    const result = checkTranscriptionAccess(createUser(), 3601);

    assert.equal(result.allowed, false);
    assert.match(result.reason || '', /Transcription limit exceeded/);
});

test('allows paid users to exceed transcription allocation when overage is enabled', async () => {
    const { checkTranscriptionAccess } = await getAccessControlTranscriptionModule();
    const result = checkTranscriptionAccess(createUser({
        billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
    }), 3601);

    assert.deepEqual(result, { allowed: true });
});

test('keeps free-tier transcription limits strict', async () => {
    const { checkTranscriptionAccess } = await getAccessControlTranscriptionModule();
    const result = checkTranscriptionAccess(createUser({
        planKey: 'free-trial', localBilling: undefined,
        billingEntitlement: { source: 'trial', grantedAt: new Date('2026-01-01') },
        transcriptionUsed: ONE_TIME_TRIAL.weightedSeconds,
        transcriptionAllocation: ONE_TIME_TRIAL.weightedSeconds,
    }), 1);

    assert.equal(result.allowed, false);
    assert.match(result.reason || '', /Free Trial/);
});

test('the last quarter minute of trial time covers one 1× block but not a longer or 2× recording', async () => {
    const { checkTranscriptionAccess } = await getAccessControlTranscriptionModule();
    const user = createUser({
        planKey: 'free-trial', localBilling: undefined,
        billingEntitlement: { source: 'trial', grantedAt: new Date('2026-01-01') },
        transcriptionUsed: 29 * 60 + 45, transcriptionAllocation: ONE_TIME_TRIAL.weightedSeconds,
    });
    for (const blocks of [weightedBlocks(16, 1), weightedBlocks(1, 2)]) {
        assert.match(checkTranscriptionAccess(user, blocks * 15).reason || '', /0\.25 min of weighted transcription time remaining/);
    }
    assert.deepEqual(checkTranscriptionAccess(user, weightedBlocks(1, 1) * 15), { allowed: true });
});

test('does not treat the legacy free alias as a canonical free-trial plan key', async () => {
    const { checkTranscriptionAccess } = await getAccessControlTranscriptionModule();
    const result = checkTranscriptionAccess(createUser({
        planKey: 'free',
    }), 3601);

    assert.equal(result.allowed, false);
    assert.doesNotMatch(result.reason || '', /Free Trial/);
    assert.match(result.reason || '', /Transcription limit exceeded/);
});
