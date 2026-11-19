import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { projectImmediateUpgrade } from '@/app/api/billing/_handlers/dodo-plan-change';
import type { ImmediateUpgradeOperation } from '@/lib/billing/public-types';
import { ImmediateUpgradeCard } from './immediate-upgrade-card';

const quote: ImmediateUpgradeOperation = {
    id: 'quoted-upgrade', state: 'quoted', planName: 'Pro',
    grossMinor: 490, taxMinor: 40, renewalPriceMinor: 2000, currency: 'USD',
    paidThrough: '2099-12-01T12:00:00.000Z', quoteExpiresAt: '2099-11-01T12:15:00.000Z', canCancel: true,
};
const noop = () => {};

function render(operation = quote, options: { enabled?: boolean; uncertain?: boolean } = {}) {
    return renderToStaticMarkup(createElement(ImmediateUpgradeCard, {
        operation, enabled: options.enabled ?? true, uncertain: options.uncertain ?? false,
        busy: false, onConfirm: noop, onCancel: noop, onCheck: noop,
    }));
}

test('paid upgrade quote shows exact tax, total and renewal price and defaults to unapproved', () => {
    const markup = render();
    assert.match(markup, /Upgrade to Pro/);
    assert.match(markup, /Prorated upgrade<\/dt><dd>\$4\.50/);
    assert.match(markup, /Tax<\/dt><dd>\$0\.40/);
    assert.match(markup, /Upgrade total<\/dt><dd>\$4\.90/);
    assert.match(markup, /Renewal price before tax is \$20\.00/);
    assert.match(markup, /current paid period through/);
    assert.match(markup, /I approve the one-time charge of \$4\.90, including tax/);
    assert.match(markup, /<button[^>]*disabled[^>]*>Continue to pay \$4\.90/);
});

test('uncertain approval and paid settlement expose recovery without a second payment button', () => {
    for (const markup of [render(quote, { uncertain: true }), render({ ...quote, state: 'applying', canCancel: false })]) {
        assert.match(markup, /Check status/);
        assert.match(markup, /Your current plan stays available for its paid period/);
        assert.doesNotMatch(markup, /Continue to pay|Continue to payment|Cancel upgrade|Cancel quote/);
    }
});

test('only an allowed and unexpired checkout exposes provider continuation and safe cancellation', () => {
    const url = 'https://processor.example.test/saved-invoice';
    const checkout = { ...quote, state: 'checkout_ready' as const, url, acceptanceExpiresAt: '2099-11-01T12:25:00.000Z' };
    const projected = projectImmediateUpgrade({ operation: checkout }, true);
    assert.equal(projected.operation?.url, url);
    assert.match(render(projected.operation), /Continue to payment/);
    assert.match(render(projected.operation), /Cancel upgrade/);
    assert.doesNotMatch(render({ ...checkout, acceptanceExpiresAt: '2000-01-01T00:00:00.000Z' }), /Continue to payment/);
    assert.equal(projectImmediateUpgrade({ operation: checkout }, false).operation?.url, undefined);
    assert.equal(projectImmediateUpgrade({ operation: { ...checkout, state: 'needs_review' } }, true).operation?.url, undefined);
    assert.doesNotMatch(render(quote, { enabled: false }), /Continue to pay/);
});
