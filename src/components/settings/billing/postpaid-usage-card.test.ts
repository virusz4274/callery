import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToastProvider } from '@/components/toast-provider';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import { toUserResponse } from '@/lib/db/converters';
import { userFixture } from '@/test/billing-fixtures';
import { BillingSettings } from '../billing-settings';

const billing = { collection: 'ready' } satisfies BillingAccountStatus;

function render(status: BillingAccountStatus, entitlement: 'subscription' | 'lifetime' = 'subscription') {
    const profile = toUserResponse(userFixture(), 'Current plan');
    profile.billingStatus = { ...profile.billingStatus!, entitlement, hasPaidAccount: true, lifetimePurchased: entitlement === 'lifetime' };
    return renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile, billingAccountStatus: status })));
}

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
