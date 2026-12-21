import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToastProvider } from '@/components/toast-provider';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import { toUserResponse } from '@/lib/db/converters';
import { contractFixture, userFixture } from '@/test/billing-fixtures';
import { BillingHistoryCard } from './billing-history-card';
import { UsageStorageCard } from '../data-settings/UsageStorageCard';
import { BillingSettings } from '../billing-settings';
import { formatWeightedMinutes } from '@/lib/utils/billing';

const billing = { collection: 'ready' } satisfies BillingAccountStatus;

function render(status: BillingAccountStatus, entitlement: 'subscription' | 'lifetime' = 'subscription') {
    const profile = toUserResponse(userFixture(), 'Current plan');
    profile.billingStatus = { ...profile.billingStatus!, entitlement, hasPaidAccount: true, lifetimePurchased: entitlement === 'lifetime' };
    return renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile, billingAccountStatus: status })));
}

test('postpaid subscriptions show exact combined receipts, earlier usage payments, and payment recovery', () => {
    const html = render({ ...billing, postpaidOverage: {
        enabled: true, unpaidMinor: 300, thresholdMinor: 800, nextChargeMinor: 1300, baseMinor: 1000,
        nextChargeAt: '2099-02-12T00:00:00.000Z', issue: 'payment_failed', retry: { operationId: 'retry', amountMinor: 1300 },
        receipts: [
            { operationId: 'renewal', kind: 'renewal', baseMinor: 1000, usageMinor: 300, previouslyPaidMinor: 500, grossMinor: 1300, paidAt: '2099-01-12T00:00:00.000Z' },
            { operationId: 'usage', kind: 'threshold', baseMinor: 0, usageMinor: 500, grossMinor: 500, paidAt: '2099-01-02T00:00:00.000Z' },
        ],
    } });
    assert.match(html, /Allow extra usage/);
    assert.match(html, /Unpaid usage before tax/);
    assert.match(html, /unpaid usage reaches \$8 before tax/);
    assert.match(html, /We charge \$8\.00 each time unpaid usage reaches that amount before tax/);
    assert.match(html, /Retry \$13\.00 payment/);
    assert.match(html, /\$10\.00 base \+ \$3\.00 usage before tax/);
    assert.match(html, /\$8\.00 total usage · \$5\.00 paid earlier/);
    assert.match(html, /Usage payment/);
    assert.doesNotMatch(html, /Add usage credit|Automatic top-up settings/);
});

test('postpaid Lifetime accounts can start card authorization without showing an estimated charge', () => {
    const html = render({ ...billing, postpaidOverage: { enabled: false, requiresSetup: true, setupPending: true,
        unpaidMinor: 0, thresholdMinor: 5000, nextChargeMinor: 0, baseMinor: 0, receipts: [] } }, 'lifetime');
    assert.match(html, /Set up usage billing/);
    assert.match(html, /Usage billing setup is awaiting confirmation/);
    assert.match(html, /We charge \$50 each time unpaid usage reaches that amount before tax/);
    assert.match(html, /We charge \$50\.00 each time unpaid usage reaches that amount before tax/);
    assert.match(html, /balances of \$8\.00 or more are due, and smaller balances carry forward/);
    assert.doesNotMatch(html, /Estimated payment|Unpaid usage before tax|Add usage credit/);
});

test('Lifetime billing distinguishes a balance carried forward from an estimated monthly payment', () => {
    const status = { ...billing, postpaidOverage: { enabled: true, unpaidMinor: 799, thresholdMinor: 5000,
        nextChargeMinor: 0, nextChargeAt: '2099-02-12T00:00:00.000Z', baseMinor: 0, receipts: [] } };
    const carried = render(status, 'lifetime');
    assert.match(carried, /\$7\.99/);
    assert.match(carried, /Next monthly billing check/);
    assert.doesNotMatch(carried, /Estimated payment|\$0\.00 before tax/);

    const payable = render({ ...status, postpaidOverage: { ...status.postpaidOverage, unpaidMinor: 800, nextChargeMinor: 800 } }, 'lifetime');
    assert.match(payable, /Estimated payment on/);
    assert.match(payable, /\$8\.00 before tax/);
});

test('billing settings show exact account rates separately from provider-weighted audio prices', () => {
    const html = render({ ...billing, usagePricing: {
        tier: 'recurring', ready: true, currency: 'usd', minimumRecordingUsd: '0',
        transcriptionUsdPerWeightedMinute: '0.04', storageUsdPerGiB: '0.075',
        providers: [{ id: 'gemini', name: 'Gemini', multiplier: 3, usdPerMinute: '0.12' }],
    }, postpaidOverage: { enabled: false, unpaidMinor: 0, thresholdMinor: 800, nextChargeMinor: 2000, baseMinor: 2000, receipts: [] } });
    assert.match(html, /\$0\.04 per weighted minute/);
    assert.match(html, /\$0\.075 per GiB per month/);
    assert.match(html, /Gemini · \$0\.12 per audio minute \(3× weight\)/);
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
            enabled: false, unpaidMinor: 0, thresholdMinor: 800, nextChargeMinor: 1000, baseMinor: 1000, nextChargeAt: boundary,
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

test('ending plans show the final waiver rule instead of a subminimum payment estimate', () => {
    const html = render({ ...billing, subscription: { cancelAtPeriodEnd: true },
        postpaidOverage: { enabled: true, unpaidMinor: 99, thresholdMinor: 800, nextChargeMinor: 0,
            nextChargeAt: '2099-02-12T00:00:00.000Z', baseMinor: 0, receipts: [] } });
    assert.match(html, /Final usage check/);
    assert.match(html, /Final balances below \$1\.00 are waived/);
    assert.doesNotMatch(html, /Estimated payment|added to your monthly payment/);
});

test('an empty payment page with navigation does not claim the entire history is empty', () => {
    for (const navigation of [{ onNewer() {} }, { onOlder() {} }]) {
        const html = renderToStaticMarkup(createElement(BillingHistoryCard, { current: { invoices: [], isLoading: false, ...navigation } }));
        assert.match(html, /No payments on this page/);
        assert.doesNotMatch(html, /No payments yet/);
    }
});

test('billing and storage show the same quarter-minute increments as the usage ledger', () => {
    assert.deepEqual([0, 1, 15, 30, 45, 60, 585].map(formatWeightedMinutes),
        ['0 min', '0.02 min', '0.25 min', '0.5 min', '0.75 min', '1 min', '9.75 min']);
    const profile = toUserResponse(userFixture({ transcriptionUsed: 15, transcriptionAllocation: 585 }), 'Trial');
    const storage = renderToStaticMarkup(createElement(UsageStorageCard, {
        userProfile: profile, deletionPolicy: 'never', onPolicyChange() {},
    }));
    const settings = renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile, billingAccountStatus: billing })));
    for (const html of [storage, settings]) assert.ok(html.includes('0.25 min / 9.75 min'));
});

test('retention uses binary storage units for small plans and zero allocations', () => {
    const profile = toUserResponse(userFixture({ storageUsed: 50 * 1024 ** 2, storageAllocation: 100 * 1024 ** 2 }), 'Trial');
    const renderStorage = () => renderToStaticMarkup(createElement(UsageStorageCard, {
        userProfile: profile, deletionPolicy: 'never', onPolicyChange() {},
    }));
    assert.match(renderStorage(), /50 MiB \/ 100 MiB/);
    profile.storageUsed = profile.storageAllocation = 0;
    const empty = renderStorage();
    assert.match(empty, /0 B \/ 0 B/);
    assert.doesNotMatch(empty, /Infinity|NaN/);
});

test('paid profiles show the same allowances as admission despite older manual edits', () => {
    const localBilling = contractFixture({ allowance: { storageBytes: 1024, transcriptionSeconds: 600 } });
    const profile = toUserResponse(userFixture({ localBilling, storageAllocation: 99, transcriptionAllocation: 99 }), 'Paid');
    assert.equal(profile.storageAllocation, 1024);
    assert.equal(profile.transcriptionAllocation, 600);
});
