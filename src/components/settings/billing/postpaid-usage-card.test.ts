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
import { USAGE_TERMS } from '../../../../shared/postpaid-terms';
import { MANAGED_STORAGE_PACKS } from '../../../../shared/managed-launch-pricing';

const billing = { collection: 'ready' } satisfies BillingAccountStatus;
const disabled = { transcription: false, storage: false, monthlyLimitMinor: 0 };
const usage = { transcription: true, storage: true, monthlyLimitMinor: 3000 };

function render(status: BillingAccountStatus, entitlement: 'subscription' | 'lifetime' = 'subscription') {
    const profile = toUserResponse(userFixture(), 'Current plan');
    profile.billingStatus = { ...profile.billingStatus!, entitlement, hasPaidAccount: true, lifetimePurchased: entitlement === 'lifetime' && !status.postpaidOverage?.feeWaived };
    return renderToStaticMarkup(createElement(ToastProvider, null,
        createElement(BillingSettings, { userProfile: profile, billingAccountStatus: status })));
}

test('postpaid subscriptions show exact combined receipts, earlier usage payments, and payment recovery', () => {
    const html = render({ ...billing, postpaidOverage: {
        usage, unpaidMinor: 300, thresholdMinor: USAGE_TERMS.standard.thresholdMinor, nextChargeMinor: 1300, baseMinor: 1000,
        nextChargeAt: '2099-02-12T00:00:00.000Z', issue: 'payment_failed', retry: { operationId: 'retry', amountMinor: 1300 },
        receipts: [
            { operationId: 'renewal', kind: 'renewal', baseMinor: 1000, usageMinor: 300, previouslyPaidMinor: 1100, grossMinor: 1300, paidAt: '2099-01-12T00:00:00.000Z' },
            { operationId: 'usage', kind: 'threshold', baseMinor: 0, usageMinor: 1100, grossMinor: 1100, paidAt: '2099-01-02T00:00:00.000Z' },
        ],
    } });
    assert.match(html, /Allow extra transcription/);
    assert.match(html, /Allow extra storage/);
    assert.match(html, /Monthly usage limit/);
    assert.match(html, /Unpaid usage before tax/);
    assert.match(html, /We collect unpaid usage when it reaches \$11\.00 before tax/);
    assert.match(html, /Retry \$13\.00 payment/);
    assert.match(html, /\$10\.00 base \+ \$3\.00 usage before tax/);
    assert.match(html, /\$14\.00 total usage · \$11\.00 paid earlier/);
    assert.match(html, /Usage payment/);
    assert.doesNotMatch(html, /Add usage credit|Automatic top-up settings/);
});

test('postpaid Lifetime accounts can start card authorization without showing an estimated charge', () => {
    const html = render({ ...billing, postpaidOverage: { usage, requiresSetup: true, setupPending: true,
        unpaidMinor: 0, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor, nextChargeMinor: 0, baseMinor: 0, receipts: [] } }, 'lifetime');
    assert.match(html, /Payment setup pending/);
    assert.match(html, /Usage billing setup is awaiting confirmation/);
    assert.match(html, /Allow paid storage/);
    assert.match(html, /We collect unpaid usage when it reaches \$30\.00 before tax/);
    assert.match(html, /Remaining usage is due quarterly. Balances under \$1\.00 carry forward/);
    assert.doesNotMatch(html, /Estimated payment|Unpaid usage before tax|Add usage credit/);
});

test('a gifted Founder pays for usage and sees no claim that they bought access', () => {
    const html = render({ ...billing, postpaidOverage: { usage: disabled, requiresSetup: true, feeWaived: true,
        unpaidMinor: 0, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor, nextChargeMinor: 0, baseMinor: 0, receipts: [] } }, 'lifetime');
    assert.match(html, /Founder access fee was waived/);
    assert.match(html, /Set up usage billing/);
    assert.match(html, /\$30\.00 before tax/);
    assert.match(html, /Remaining usage is due quarterly/);
    assert.doesNotMatch(html, /lifetime purchase|Your access fee covers|Estimated payment|Usage balance waived/);
});

test('existing files show the current and renewal costs, an unaffected storage deadline and a way back to setup', () => {
    const html = render({ ...billing, postpaidOverage: { requiresSetup: true, setupPending: true, canResumeSetup: true,
        usage: { transcription: false, storage: true, monthlyLimitMinor: 1000 }, storageRecoveryDeadline: '2099-01-31T00:00:00.000Z',
        storagePreview: { id: 'quote-id', currentMicros: 500_000, monthlyMicros: 750_000 },
        unpaidMinor: 0, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor, nextChargeMinor: 0, baseMinor: 0, receipts: [] } }, 'lifetime');
    assert.match(html, /Existing files add <strong>\$0\.50<\/strong> this month/);
    assert.match(html, /<strong>\$0\.75<\/strong> next month/);
    assert.match(html, /Continue payment setup/);
    assert.match(html, /Your files exceed your covered storage/);
    assert.match(html, /Review recordings/);
    assert.match(html, /2099-01-31T00:00:00\.000Z/);
    assert.doesNotMatch(html, /quote-id/);
});

test('Founder billing carries balances under one dollar into the next quarter', () => {
    const status = { ...billing, postpaidOverage: { usage, unpaidMinor: 99, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor,
        nextChargeMinor: 0, nextChargeAt: '2099-02-12T00:00:00.000Z', baseMinor: 0, receipts: [] } };
    const carried = render(status, 'lifetime');
    assert.doesNotMatch(carried, /Review recordings/);
    assert.match(carried, /\$0\.99/);
    assert.match(carried, /Next quarterly billing check/);
    assert.doesNotMatch(carried, /Estimated payment|Next monthly billing check|\$0\.00 before tax/);

    const payable = render({ ...status, postpaidOverage: { ...status.postpaidOverage, unpaidMinor: 100, nextChargeMinor: 100 } }, 'lifetime');
    assert.match(payable, /Estimated payment on/);
    assert.match(payable, /\$1\.00 before tax/);
});

test('an account under review keeps its Founder billing schedule and independent paid usage choices', () => {
    const profile = toUserResponse(userFixture(), 'Founder Lifetime Access');
    profile.billingStatus = { ...profile.billingStatus!, entitlement: 'review', hasPaidAccount: true, lifetimePurchased: true, needsAttention: true };
    const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(BillingSettings, {
        userProfile: profile,
        billingAccountStatus: { ...billing, postpaidOverage: {
            usage: { storage: true, transcription: false, monthlyLimitMinor: 1250 }, usageNeedsAttention: true,
            unpaidMinor: 60, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor, nextChargeMinor: 0,
            nextChargeAt: '2099-04-01T00:00:00.000Z', baseMinor: 0, receipts: [],
        } },
    })));
    assert.match(html, /Next quarterly billing check/);
    assert.match(html, /Allow paid storage/);
    assert.match(html, /value="12.5"/);
    assert.doesNotMatch(html, /Next monthly billing check|added to your monthly plan payment/);
});

test('billing settings show exact account rates separately from provider-weighted audio prices', () => {
    const html = render({ ...billing, usagePricing: {
        tier: 'recurring', ready: true, currency: 'usd', minimumRecordingUsd: '0',
        transcriptionUsdPerWeightedMinute: '0.04', storageUsdPerGiB: '0.075',
        providers: [{ id: 'gemini', name: 'Gemini', multiplier: 2, usdPerMinute: '0.08' }],
    }, postpaidOverage: { usage: disabled, unpaidMinor: 0, thresholdMinor: USAGE_TERMS.pro.thresholdMinor, nextChargeMinor: 2000, baseMinor: 2000, receipts: [] } });
    assert.match(html, /We collect unpaid usage when it reaches \$21\.00 before tax/);
    assert.doesNotMatch(html, /Monthly usage limit|Remaining usage is due quarterly/);
    assert.match(html, /\$0\.04 per weighted minute/);
    assert.match(html, /\$0\.075 per GiB per month/);
    assert.match(html, /Gemini · \$0\.08 per audio minute \(2× weight\)/);
});

test('paid storage packs show total capacity, the scheduled removal, and the renewal allocation', () => {
    const addon = { ...MANAGED_STORAGE_PACKS.find(pack => pack.key === 'storage-100')!, version: 'pack-test' };
    const boundary = '2099-02-12T00:00:00.000Z';
    const html = render({
        ...billing,
        storageAddons: {
            canManage: true, canSelect: false, baseBytes: 20 * 1024 ** 3, effectiveBytes: 120 * 1024 ** 3,
            renewalAt: boundary, tiers: [], active: addon,
            scheduled: { id: 'remove-archive', effectiveAt: boundary, tier: null },
        },
        postpaidOverage: {
            usage: disabled, unpaidMinor: 0, thresholdMinor: USAGE_TERMS.standard.thresholdMinor, nextChargeMinor: 1000, baseMinor: 1000, nextChargeAt: boundary,
            receipts: [{ operationId: 'renewal', kind: 'renewal', baseMinor: 1000, storageAddonMinor: addon.amountMinor, storageAddonName: addon.name,
                usageMinor: 300, grossMinor: 1900, paidAt: '2099-01-12T00:00:00.000Z' }],
        },
    });
    assert.match(html, /120 GiB total storage, including 20 GiB from your plan/);
    assert.match(html, /Your storage pack is scheduled to end at renewal/);
    assert.match(html, /Undo scheduled change/);
    assert.match(html, /\$10\.00 base \+ \$6\.00 100 GiB \+ \$3\.00 usage before tax/);
    assert.doesNotMatch(html, /Schedule pack|Includes \$6\.00 storage pack/);
});

test('ending plans show the final waiver rule instead of a subminimum payment estimate', () => {
    const html = render({ ...billing, subscription: { cancelAtPeriodEnd: true },
        postpaidOverage: { usage, unpaidMinor: 99, thresholdMinor: USAGE_TERMS.standard.thresholdMinor, nextChargeMinor: 0,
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
