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

test('paid storage packs show total capacity, the scheduled removal, and the renewal allocation', () => {
    const addon = { key: 'archive', version: 'archive-test', name: 'Archive', storageBytes: 10 * 1024 ** 3, amountMinor: 400 };
    const boundary = '2099-02-12T00:00:00.000Z';
    const html = render({
        ...billing,
        storageAddons: {
            canManage: true, canSelect: false, baseBytes: 2 * 1024 ** 3, effectiveBytes: 12 * 1024 ** 3,
            renewalAt: boundary, tiers: [], active: addon,
            scheduled: { id: 'remove-archive', effectiveAt: boundary, tier: null },
        },
        postpaidOverage: {
            enabled: false, unpaidMinor: 0, thresholdMinor: 500, nextChargeMinor: 1000, baseMinor: 1000, nextChargeAt: boundary,
            receipts: [{ operationId: 'renewal', kind: 'renewal', baseMinor: 1000, storageAddonMinor: 400, storageAddonName: 'Archive',
                usageMinor: 300, grossMinor: 1700, paidAt: '2099-01-12T00:00:00.000Z' }],
        },
    });
    assert.match(html, /12 GiB total storage, including 2 GiB from your plan/);
    assert.match(html, /Your storage pack is scheduled to end at renewal/);
    assert.match(html, /Undo scheduled change/);
    assert.match(html, /\$10\.00 base \+ \$4\.00 Archive \+ \$3\.00 usage before tax/);
    assert.doesNotMatch(html, /Schedule pack|Includes \$4\.00 storage pack/);
});
