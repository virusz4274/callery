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

test('postpaid subscriptions show exact combined receipts, earlier usage payments, and payment recovery', () => {
    const html = render({ ...billing, postpaidOverage: {
        enabled: true, unpaidMinor: 300, thresholdMinor: 500, nextChargeMinor: 1300, baseMinor: 1000,
        nextChargeAt: '2099-02-12T00:00:00.000Z', issue: 'payment_failed', retry: { operationId: 'retry', amountMinor: 1300 },
        receipts: [
            { operationId: 'renewal', kind: 'renewal', baseMinor: 1000, usageMinor: 300, previouslyPaidMinor: 500, grossMinor: 1300, paidAt: '2099-01-12T00:00:00.000Z' },
            { operationId: 'usage', kind: 'threshold', baseMinor: 0, usageMinor: 500, grossMinor: 500, paidAt: '2099-01-02T00:00:00.000Z' },
        ],
    } });
    assert.match(html, /Allow extra usage/);
    assert.match(html, /Unpaid usage before tax/);
    assert.match(html, /Retry \$13\.00 payment/);
    assert.match(html, /\$10\.00 base \+ \$3\.00 usage before tax/);
    assert.match(html, /\$8\.00 total usage · \$5\.00 paid earlier/);
    assert.match(html, /Usage payment/);
    assert.doesNotMatch(html, /Add usage credit|Automatic top-up settings/);
});

test('postpaid Lifetime accounts can start card authorization without showing an estimated charge', () => {
    const html = render({ ...billing, postpaidOverage: { enabled: false, requiresSetup: true, setupPending: true,
        unpaidMinor: 0, thresholdMinor: 500, nextChargeMinor: 0, baseMinor: 0, receipts: [] } }, 'lifetime');
    assert.match(html, /Set up usage billing/);
    assert.match(html, /Usage billing setup is awaiting confirmation/);
    assert.doesNotMatch(html, /Estimated payment|Unpaid usage before tax|Add usage credit/);
});
