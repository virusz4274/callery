import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import assert from 'node:assert/strict';
import test from 'node:test';
import { toUserResponse } from '@/lib/db/converters';
import { userFixture } from '@/test/billing-fixtures';
import { UsageStorageCard } from './UsageStorageCard';

test('Internal shows observed bytes and minutes without a zero or legacy cap or misleading percentages', t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    const profile = toUserResponse(userFixture({ planKey: 'internal', storageUsed: 2 * 1024 ** 4,
        storageAllocation: 1024 ** 4, transcriptionAllocation: 0, transcriptionUsed: 90,
        billingEntitlement: { source: 'admin', grantedAt: new Date() } }), 'Internal');
    const html = renderToStaticMarkup(createElement(UsageStorageCard, {
        userProfile: profile, deletionPolicy: 'never', onPolicyChange() {},
    }));
    assert.match(html, /2 TiB · Unlimited/);
    assert.match(html, /1.5 min · Unlimited/);
    assert.doesNotMatch(html, /% used|1 TiB|NaN|Infinity/);
});
