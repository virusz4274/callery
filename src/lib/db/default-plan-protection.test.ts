import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { withTeamAccessLock } from '@/lib/team-policy';
import { INITIAL_SYSTEM_SETTINGS_ID } from './system-settings-singleton';
import { ObjectId, type Db } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import type { Plan } from './types/plan';
import { assertPlanDeletionPreservesOnboarding, assertPlanUpdatePreservesOnboarding } from './default-plan-protection';

function plan(key: string): Plan {
    return { ...structuredClone(INSTALLATION_PLANS.find(plan => plan.key === key)!), _id: new ObjectId(), createdAt: new Date(), updatedAt: new Date() };
}
function database(defaultPlanId?: ObjectId): Db {
    const settings = defaultPlanId ? [{ _id: new ObjectId(), defaultPlanId }] : [];
    return { collection(name: string) {
        assert.equal(name, Collections.SYSTEM_SETTINGS);
        return { findOne: async () => settings[0] ?? null };
    } } as unknown as Db;
}

test('plan edits protect the actual self-host default', async () => {
    for (const key of ['custom', 'internal']) {
        const selected = plan(key), db = database(selected._id);
        await assert.rejects(assertPlanUpdatePreservesOnboarding(db, { ...selected, isActive: false }, false), /must be active/);
        await assert.rejects(assertPlanDeletionPreservesOnboarding(db, selected), /default signup plan cannot be deleted/);
        await assert.doesNotReject(assertPlanUpdatePreservesOnboarding(db, { ...selected, name: 'Renamed', limits: { storage: 123, transcription: 456 } }, false));
    }
});

test('managed default cannot be deactivated or renamed to a paid plan', async () => {
    const selected = plan('free-trial'), db = database(selected._id);
    await assert.rejects(assertPlanUpdatePreservesOnboarding(db, { ...selected, isActive: false }, true), /must be active/);
    await assert.rejects(assertPlanUpdatePreservesOnboarding(db, { ...selected, key: 'standard' }, true), /Free Trial/);
    await assert.doesNotReject(assertPlanUpdatePreservesOnboarding(db, { ...selected, description: 'A reviewed trial description' }, true));
});

test('unreferenced plan edits remain independent', async () => {
    const selected = plan('custom'), other = plan('pro'), db = database(selected._id);
    await assert.doesNotReject(assertPlanUpdatePreservesOnboarding(db, { ...other, isActive: false }, true));
    await assert.doesNotReject(assertPlanDeletionPreservesOnboarding(db, other));
});

test('onboarding settings and plan edits cannot pass their checks concurrently', async () => {
    const selected = plan('free-trial'), next = plan('custom'), db = new MemoryBillingDatabase().asDb();
    const settings = db.collection(Collections.SYSTEM_SETTINGS);
    await settings.insertOne({ _id: INITIAL_SYSTEM_SETTINGS_ID, defaultPlanId: selected._id });
    await withTeamAccessLock(async () => {
        await assert.rejects(withTeamAccessLock(() => assertPlanDeletionPreservesOnboarding(db, next), db), /in progress/);
        await settings.updateOne({ _id: INITIAL_SYSTEM_SETTINGS_ID }, { $set: { defaultPlanId: next._id } });
    }, db);
    await assert.rejects(withTeamAccessLock(() => assertPlanDeletionPreservesOnboarding(db, next), db), /cannot be deleted/);
});
