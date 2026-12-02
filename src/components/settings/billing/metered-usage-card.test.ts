import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToastProvider } from '@/components/toast-provider';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import { toUserResponse } from '@/lib/db/converters';
import { userFixture } from '@/test/billing-fixtures';
import { BillingSettings } from '../billing-settings';

const billing = { collection: 'ready', prepaid: { availableMicros: 0, reservedMicros: 0 } } satisfies BillingAccountStatus;

function render(status: BillingAccountStatus, entitlement: 'subscription' | 'lifetime' = 'subscription') {
    const profile = toUserResponse(userFixture(), 'Current plan');
    profile.billingStatus = { ...profile.billingStatus!, entitlement, hasPaidAccount: true, lifetimePurchased: entitlement === 'lifetime' };
    return renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile, billingAccountStatus: status })));
}

test('a metered subscription shows consent and accrued charges with no top-up controls', () => {
    const status: BillingAccountStatus = { ...billing,
        prepaid: { availableMicros: 800_000, reservedMicros: 4_000, historyAvailable: true },
        meteredOverage: { currency: 'USD', enabled: true, accruedMicros: 12_345, renewalAt: '2099-01-02T00:00:00.000Z' } };
    const html = render(status);
    assert.match(html, /Allow extra usage billed at renewal/);
    assert.match(html, /\$0\.012345/);
    assert.match(html, /Added to your renewal bill|added to your renewal bill/);
    assert.match(html, /Previous prepaid credit remains/);
    assert.match(html, /Previous prepaid usage/);
    assert.doesNotMatch(html, /Add usage credit|Automatic top-up settings/);
});

test('metered Lifetime presents setup before the usage subscription is verified', () => {
    const html = render({ ...billing, meteredOverage: { currency: 'USD', enabled: false, requiresSetup: true } }, 'lifetime');
    assert.match(html, /Set up usage billing/);
    assert.match(html, /Lifetime access has no recurring base fee/);
    assert.doesNotMatch(html, /estimated usage|Allow Lifetime usage billing|Previous prepaid usage|Add usage credit/);
});

test('an existing Lifetime usage subscription with interrupted coverage offers payment recovery', () => {
    const html = render({ ...billing, meteredOverage: { currency: 'USD', enabled: false, usageNeedsAttention: true },
        capabilities: { manualTopUps: false, automaticTopUps: false, portal: true, planChanges: false } }, 'lifetime');
    assert.match(html, /Lifetime usage billing needs attention/);
    assert.match(html, /Open billing portal/);
    assert.doesNotMatch(html, /Set up usage billing|Allow Lifetime usage billing|Add usage credit/);
});

test('prepaid contracts retain their usage credit controls', () => {
    const html = render({ ...billing, capabilities: { manualTopUps: true, automaticTopUps: true, portal: false, planChanges: false } });
    assert.match(html, /Prepaid usage credit/);
    assert.match(html, /Add usage credit/);
    assert.match(html, /Automatic top-up settings/);
    assert.doesNotMatch(html, /Metered overage|Set up usage billing/);
});
