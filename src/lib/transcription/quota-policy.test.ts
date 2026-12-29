import test from 'node:test';
import assert from 'node:assert/strict';
import { getTranscriptionAllowanceUsed, grantTranscriptionPeriod, hasUnlimitedTranscription } from './quota-policy';
import { checkStorageAccess } from '@/lib/access-control-storage';
import { toUserResponse } from '@/lib/db/converters';
import { checkTranscriptionAccess } from '@/lib/access-control-transcription';
import { checkUserAccess } from '@/lib/access-control-common';
import { userFixture } from '@/test/billing-fixtures';

test('Internal has an explicit unlimited quota even after the former numeric sentinel', t => {
    const old = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (old === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = old; });
    for (const allocation of [0, 99999 * 60]) {
        const user = userFixture({ planKey: 'internal', billingEntitlement: { source: 'admin', grantedAt: new Date() },
            storageAllocation: allocation ? 1024 ** 4 : 0, storageUsed: 3 * 1024 ** 4, transcriptionAllocation: allocation, transcriptionUsed: 99999 * 60 + 1 });
        const used = user.transcriptionUsed;
        assert.equal(hasUnlimitedTranscription(user, true), true);
        assert.equal(checkTranscriptionAccess(user, 3600).allowed, true);
        assert.equal(checkStorageAccess(user, 1024 ** 3).allowed, true);
        const profile = toUserResponse(user, 'Internal');
        assert.equal(profile.storageUnlimited, true);
        assert.equal(profile.transcriptionUnlimited, true);
        assert.equal(profile.storageUsed, user.storageUsed);
        assert.equal(user.transcriptionUsed, used, 'A quota check never resets consumption');
        assert.equal(user.transcriptionAllocation, allocation);
    }
});

test('Custom grants, admin roles, and unverified Internal accounts do not gain unlimited quota', () => {
    const selfhost = userFixture({ planKey: 'internal',
        billingEntitlement: { source: 'admin', grantedAt: new Date(), reference: 'selfhost-default-plan' } });
    assert.equal(hasUnlimitedTranscription(selfhost, false), true);
    for (const user of [
        selfhost,
        userFixture({ planKey: 'custom', role: 'admin', billingEntitlement: { source: 'admin', grantedAt: new Date() } }),
        userFixture({ planKey: 'standard', role: 'admin' }),
        userFixture({ planKey: 'internal', billingEntitlement: undefined }),
    ]) assert.equal(hasUnlimitedTranscription(user, true), false);
});

test('Internal unlimited minutes preserve financial review, purge, account, and quantity restrictions', t => {
    const old = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (old === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = old; });
    const user = userFixture({ planKey: 'internal', billingEntitlement: { source: 'admin', grantedAt: new Date() },
        transcriptionAllocation: 0, transcriptionUsed: 100 });
    for (const patch of [
        { disabled: true },
        { billingReview: { reason: 'payment_dispute', createdAt: new Date() } },
        { billingRecovery: { startedAt: new Date(), purgeAt: new Date(), warnings: [], purgingAt: new Date() } },
    ]) {
        assert.equal(checkTranscriptionAccess({ ...user, ...patch }, 1).allowed, false);
        assert.equal(checkStorageAccess({ ...user, ...patch }, 1).allowed, false);
    }
    assert.equal(checkUserAccess({ ...user, billingReview: { reason: 'payment_dispute', createdAt: new Date() } }).allowed, true);
    for (const quantity of [NaN, Infinity, -1]) {
        assert.equal(checkTranscriptionAccess(user, quantity).allowed, false);
        assert.equal(checkStorageAccess(user, quantity).allowed, false);
    }
});

test('monthly grant anniversaries clamp to short months without moving the anchor or erasing stored bytes', () => {
    const grantedAt = new Date('2028-01-31T15:01:00Z');
    const grant = userFixture({ planKey: 'custom', billingEntitlement: { source: 'admin', grantedAt },
        grantTranscriptionStart: grantedAt, transcriptionUsed: 60, storageUsed: 100 });
    const start = new Date('2028-02-29T15:01:00Z'), end = new Date('2028-03-31T15:01:00Z');
    assert.equal(getTranscriptionAllowanceUsed(grant, new Date(+start - 1)), 60);
    assert.equal(getTranscriptionAllowanceUsed(grant, start), 0);
    assert.deepEqual(grantTranscriptionPeriod(grant, start), { start, end });
    assert.deepEqual(grantTranscriptionPeriod(grant, new Date(+end - 1)), { start, end });
    assert.equal(getTranscriptionAllowanceUsed({ ...grant, grantTranscriptionStart: start, transcriptionUsed: 20 }, end), 0);
    assert.equal(grant.storageUsed, 100);
    assert.equal(grant.transcriptionUsed, 60);
    for (const user of [userFixture(), { ...grant, planKey: 'internal' }, { ...grant, planKey: 'lifetime', grantTranscriptionStart: undefined }]) {
        assert.equal(grantTranscriptionPeriod(user, end), undefined);
        assert.equal(getTranscriptionAllowanceUsed(user, end), user.transcriptionUsed);
    }
});
