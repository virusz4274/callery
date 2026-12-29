import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { assertValidDefaultPlan } from './default-plan';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';

test('installation defaults preserve exact starter allowances', () => {
    assert.deepEqual(INSTALLATION_PLANS.filter(plan => ['standard', 'pro', 'lifetime'].includes(plan.key)).map(plan => ({ key: plan.key, price: plan.price, interval: plan.interval, limits: plan.limits })), [
        { key: 'standard', price: 10, interval: 'monthly', limits: { storage: 20 * 1024 ** 3, transcription: 300 * 60 } },
        { key: 'pro', price: 20, interval: 'monthly', limits: { storage: 50 * 1024 ** 3, transcription: 600 * 60 } },
        { key: 'lifetime', price: 200, interval: 'lifetime', limits: { storage: 0, transcription: 0 } },
    ]);
    assert.equal(INSTALLATION_PLANS.length, 6);
    const trial = INSTALLATION_PLANS.find(plan => plan.key === 'free-trial')!;
    assert.equal(trial.interval, 'trial');
    assert.equal(trial.limits.transcription, 30 * 60);
    assert.equal(trial.limits.storage, 104857600);
    assert.deepEqual(INSTALLATION_PLANS.find(plan => plan.key === 'internal')!.limits, { storage: 0, transcription: 0 },
        'Internal uses a derived unlimited policy, never a disguised numeric cap');
});

test('managed onboarding only accepts an active Free Trial; self-host keeps active custom defaults', () => {
    const plan = (key: string, isActive = true) => ({ ...INSTALLATION_PLANS.find(plan => plan.key === key)!, _id: new ObjectId(), createdAt: new Date(), updatedAt: new Date(), isActive });
    assert.equal(assertValidDefaultPlan(plan('free-trial'), true).key, 'free-trial');
    assert.equal(assertValidDefaultPlan(plan('custom'), false).key, 'custom');
    for (const managed of [true, false]) {
        assert.throws(() => assertValidDefaultPlan(null, managed), /missing/);
        assert.throws(() => assertValidDefaultPlan(plan('free-trial', false), managed), /active/);
    }
    for (const key of ['standard', 'pro', 'lifetime', 'internal', 'custom']) assert.throws(() => assertValidDefaultPlan(plan(key), true), /Free Trial/);
});
