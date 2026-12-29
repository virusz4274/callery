import test from 'node:test';
import assert from 'node:assert/strict';
import type { User } from '@/lib/db/types';
import { contractFixture, userFixture } from '@/test/billing-fixtures';
import { checkUserAccess, hasBillingIssue, isTrialExpired, canUsePaidOverage } from './access-control-common';
import { checkStorageAccess } from './access-control-storage';
import { checkTranscriptionAccess } from './access-control-transcription';

const now = new Date('2026-11-01T00:00:00Z');
function account(patch: Partial<User> = {}): User {
    return userFixture({ planKey: 'pro', billingEntitlement: { source: 'subscription', grantedAt: now },
        billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } }, storageUsed: 10, transcriptionUsed: 10, localBilling: contractFixture(), ...patch });
}

test('ended service, unresolved payments and uncovered periods block new usage while preserving archive access', () => {
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    for (const patch of [{ state: 'ended' as const }, { state: 'review' as const }, { paidThrough: undefined }]) {
        const user = account({ localBilling: contractFixture(patch) });
        assert.equal(hasBillingIssue(user, now)?.allowed, false);
        assert.equal(checkStorageAccess(user, 1).allowed, false);
        assert.equal(checkTranscriptionAccess(user, 1).allowed, false);
        assert.equal(checkUserAccess(user).allowed, true);
    }
    assert.equal(hasBillingIssue(account({ localBilling: contractFixture({ cancelAtPeriodEnd: true }) }), now), null);
    assert.equal(canUsePaidOverage(account()), true);
    assert.equal(canUsePaidOverage(account({ billingSettings: { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } } })), false);
    assert.equal(hasBillingIssue(account({ billingReview: { reason: 'ambiguous', createdAt: now } }), now)?.allowed, false);
});

test('admin grants remain quota-limited and unknown entitlements fail closed', () => {
    const grant = account({ localBilling: undefined, storageAllocation: 100, transcriptionAllocation: 100,
        billingEntitlement: { source: 'admin', grantedAt: now } });
    assert.equal(checkStorageAccess(grant, 1).allowed, true);
    assert.equal(checkTranscriptionAccess(grant, 1).allowed, true);
    assert.equal(checkStorageAccess(grant, 1000).allowed, false);
    assert.equal(checkTranscriptionAccess(grant, 1000).allowed, false);
    assert.equal(canUsePaidOverage(grant), false);
    assert.equal(hasBillingIssue(account({ localBilling: undefined, billingEntitlement: undefined }), now)?.allowed, false);
});

test('trials expire at their deadline and cannot become indefinite through missing dates', () => {
    const trial = userFixture();
    for (const end of [undefined, new Date('invalid'), now]) assert.equal(isTrialExpired({ ...trial, trialEndsAt: end }, now), true);
    assert.equal(isTrialExpired({ ...trial, trialEndsAt: new Date(now.getTime() + 1) }, now), false);
});

test('self-host billing bypass preserves account restrictions and rejects invalid operation quantities', () => {
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    const unpaid = account({ localBilling: undefined, billingEntitlement: undefined });
    assert.equal(checkStorageAccess(unpaid, 1000).allowed, true);
    assert.equal(checkTranscriptionAccess(unpaid, 1000).allowed, true);
    for (const patch of [{ disabled: true }, { teamInvitationPending: true }, { softDelete: { isDeleted: true, deletedAt: now, restoreUntil: now, previousDisabled: false } }]) {
        assert.equal(checkStorageAccess(account(patch), 1).allowed, false);
        assert.equal(checkTranscriptionAccess(account(patch), 1).allowed, false);
    }
    for (const amount of [-1, NaN, Infinity]) {
        assert.equal(checkStorageAccess(unpaid, amount).allowed, false);
        assert.equal(checkTranscriptionAccess(unpaid, amount).allowed, false);
    }
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
});
