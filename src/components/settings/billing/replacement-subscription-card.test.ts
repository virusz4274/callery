import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToastProvider } from '@/components/toast-provider';
import { toUserResponse } from '@/lib/db/converters';
import { userFixture } from '@/lib/stripe/test-support';
import { BillingSettings } from '../billing-settings';
import { ReplacementSubscriptionCard } from './replacement-subscription-card';

const checkoutUrl = 'https://processor.example.test/checkout';
const noop = () => {};
const render = (props: Pick<ComponentProps<typeof ReplacementSubscriptionCard>, 'replacement' | 'observed'>) =>
    renderToStaticMarkup(createElement(ReplacementSubscriptionCard, {
        ...props, plans: [], loadingPlans: false, checkingOut: false, onOpen: noop, onCheckout: noop, onRefresh: noop,
    }));

test('only confirmed replacement availability offers new subscription selection', () => {
    assert.equal(render({ replacement: { available: false } }), '');
    const markup = render({ replacement: { available: true } });
    assert.match(markup, /Choose a new subscription/);
    assert.match(markup, /prepaid usage credit and your billing history carry forward/);
    assert.match(markup, /starts after payment is verified/);
});

test('pending replacement resumes only a matching cleared checkout', () => {
    const purchase = { operationId: 'replacement-operation', status: 'checkout_ready' as const, canResume: true };
    const observed = { operationId: purchase.operationId, status: purchase.status, url: checkoutUrl };
    const markup = render({ replacement: { available: false, purchase }, observed });
    assert.match(markup, /Continue subscription checkout/);
    assert.match(markup, /Check payment status/);
    assert.doesNotMatch(markup, /Choose a new subscription/);
    assert.doesNotMatch(render({ replacement: { available: false, purchase: { ...purchase, canResume: false } }, observed }), /Continue subscription checkout/);
    assert.doesNotMatch(render({ replacement: { available: false, purchase }, observed: { ...observed, operationId: 'different-checkout' } }), /Continue subscription checkout/);
    assert.doesNotMatch(render({ replacement: { available: false, purchase }, observed: { ...observed, status: 'paid' } }), /Continue subscription checkout/);
});

test('ended recovery in Billing & Plans requires server checkout availability', () => {
    const user = toUserResponse(userFixture({ planKey: 'standard', notificationSettings: { activityDigest: 'weekly' },
        googleSync: { status: 'not_connected' } }), 'Standard');
    user.billingStatus = { ...user.billingStatus!, entitlement: 'subscription', needsAttention: true, recoveryReason: 'contract_ended',
        canBuyUsageCredit: false, canCancelSubscription: true, paidThrough: '2026-11-01T00:00:00Z' };
    const settings = (available: boolean) => renderToStaticMarkup(createElement(ToastProvider, null, createElement(BillingSettings, {
        userProfile: user,
        billingAccountStatus: { collection: 'ready', prepaid: { availableMicros: 1_000_000, reservedMicros: 0 },
            replacementSubscription: { available } },
    })));
    const unavailable = settings(false);
    assert.match(unavailable, /Export your files or contact support/);
    assert.doesNotMatch(unavailable, /Choose a new subscription/);
    const available = settings(true);
    assert.match(available, /Choose a new subscription/);
    assert.match(available, /export your files while access is paused/);
    assert.doesNotMatch(available, /Cancel at renewal/);
});
