import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { toUserResponse } from '@/lib/db/converters';
import { userFixture } from '@/test/billing-fixtures';
import type { User } from '@/lib/db/types';
import { CurrentPlanCard } from './current-plan-card';
import { BillingSettings } from '../billing-settings';
import { ToastProvider } from '@/components/toast-provider';

function profile(patch: Partial<User> = {}) {
    return toUserResponse(userFixture({ planKey: 'internal', billingEntitlement: { source: 'admin', grantedAt: new Date() },
        ...patch }), 'Internal');
}

function renderPlan(user: ReturnType<typeof profile>) {
    const noop = () => {};
    return renderToStaticMarkup(createElement(CurrentPlanCard, {
        planName: user.planName, isTrial: false,
        operatorFunded: user.billingStatus?.entitlement === 'admin',
        canChoosePlan: user.billingStatus?.entitlement !== 'admin',
        canToggleOverage: user.billingStatus?.hasPaidAccount === true,
        needsBillingAttention: user.billingStatus?.needsAttention,
        allowOverage: false, storageUsed: 1, storageAlloc: 100, storagePercent: 1,
        transcribeUsed: 1, transcribeAlloc: 100, transcribePercent: 1,
        transcriptionUnlimited: user.transcriptionUnlimited,
        isLoadingPlans: false, isCheckingOut: false, isTogglingRules: false,
        availablePlans: [], onUpgradeOpen: noop, onCheckout: noop, onToggleOverage: noop,
    }));
}

test('administrator-funded Internal displays unlimited transcription and no purchase controls', t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    const user = profile();
    assert.equal(user.billingStatus?.entitlement, 'admin');
    assert.equal(user.billingStatus?.needsAttention, false);
    assert.equal(user.billingStatus?.hasPaidAccount, false);
    const markup = renderPlan(user);
    assert.match(markup, /Administrator funded/);
    assert.equal(user.transcriptionUnlimited, true);
    assert.match(markup, /no minute quota/);
    assert.match(markup, /Unlimited/);
    assert.doesNotMatch(markup, /Pay per usage|Choose a plan|Allow pay per usage/);
});

test('Custom administrator grants retain finite quotas without a monetary processing budget', () => {
    const user = profile({ planKey: 'custom', billingEntitlement: { source: 'admin', grantedAt: new Date() } });
    assert.equal(user.transcriptionUnlimited, false);
    assert.doesNotMatch(renderPlan(user), /operator budget|spending cap|cost budget/);
    assert.match(renderPlan(user), /assigned quotas/);
    assert.doesNotMatch(renderPlan(user), /Unlimited/);
});

test('Internal financial review remains visible and blocks new work', t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    const user = profile({ billingReview: { reason: 'payment_dispute', createdAt: new Date() } });
    assert.equal(user.billingStatus?.entitlement, 'review');
    assert.equal(user.billingStatus?.needsAttention, true);
    assert.match(renderPlan(user), /Billing needs attention/);
});

test('the billing screen for an administrator-funded user does not show customer wallet controls', () => {
    const settings = renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile(), billingAccountStatus: {
            collection: 'ready', prepaid: { availableMicros: 0, reservedMicros: 0 },
        } })));
    assert.match(settings, /Administrator funded/);
    assert.doesNotMatch(settings, /Prepaid usage credit|Add usage credit|Automatic top-up settings|Choose a plan/);
});

test('a trial with no paid contract can choose an offer or continue its own checkout', () => {
    const trial = toUserResponse(userFixture(), 'Free Trial');
    const status = { paymentProvider: 'dodo' as const, collection: 'ready' as const, prepaid: { availableMicros: 0, reservedMicros: 0 } };
    const purchase = { operationId: 'checkout-operation', status: 'checkout_ready' as const, url: 'https://checkout.example.test' };
    const render = (operationId?: string) => renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: trial, providerPurchase: operationId ? purchase : undefined,
            billingAccountStatus: { ...status, ...(operationId ? { purchase: { operationId, status: purchase.status } } : {}) },
        })));
    assert.match(render(), /Choose a plan/);
    const pending = render(purchase.operationId);
    assert.match(pending, /Continue checkout/);
    assert.doesNotMatch(pending, /Choose a plan|Prepaid usage credit/);
    assert.doesNotMatch(render('other-operation'), /Continue checkout/);
});

test('an Internal plan key alone grants no entitlement', t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    const user = profile({ billingEntitlement: undefined });
    assert.equal(user.billingStatus?.entitlement, 'review');
    assert.equal(user.billingStatus?.needsAttention, true);
    assert.match(renderPlan(user), /Billing needs attention/);
    assert.doesNotMatch(renderPlan(user), /Administrator funded/);
});
