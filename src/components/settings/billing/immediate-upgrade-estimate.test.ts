import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImmediateUpgradeEstimate } from './immediate-upgrade-estimate';

test('immediate estimate distinguishes the prorated amount from renewal and offers no payment confirmation', () => {
    const markup = renderToStaticMarkup(createElement(ImmediateUpgradeEstimate, {
        quote: { id: 'estimate', targetPlanKey: 'pro', targetCatalogVersion: 'pro-v1', currency: 'USD',
            effectiveAt: '2026-11-18T12:00:00Z', expiresAt: '2026-11-18T12:15:00Z',
            amountDueMinor: 490, baseCreditMinor: 0, lines: [
                { description: 'Prorated upgrade before tax', amountMinor: 450 }, { description: 'Tax', amountMinor: 40 },
            ],
            requiresPayment: true, storageOverageConsent: true, retainedStorageBytes: 1000,
            timing: 'immediate', confirmable: false, estimate: { targetName: 'Pro', paidThrough: '2026-12-01T12:00:00Z', renewalPriceMinor: 2000 },
        },
        busy: false, onRenewal: () => {}, onDismiss: () => {},
    }));
    assert.match(markup, /estimate for Pro/);
    assert.match(markup, /Estimated total: \$4\.90/);
    assert.match(markup, /Full renewal price before tax: \$20\.00/);
    assert.match(markup, /Review change at renewal/);
    assert.match(markup, /Close estimate/);
    assert.doesNotMatch(markup, /Confirm immediate change|Due now|I accept/);
});
