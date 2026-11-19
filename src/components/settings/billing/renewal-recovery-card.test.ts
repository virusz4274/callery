import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RenewalRecoveryCard } from './renewal-recovery-card';

const noop = () => {};

test('a verified overdue renewal asks for explicit confirmation of the complete amount', () => {
    const markup = renderToStaticMarkup(createElement(RenewalRecoveryCard, {
        initial: { state: 'ready', id: 'operation_fixture', amountMinor: 1080, currency: 'USD',
            startsAt: '2026-11-01T00:00:00Z', endsAt: '2026-12-01T00:00:00Z', expiresAt: '2026-11-15T00:05:00Z' },
        onPaymentConfirmed: noop, onPortal: noop,
    }));
    assert.match(markup, /Retry \$10\.80 payment/);
    assert.match(markup, /saved payment method/);
    assert.match(markup, /Manage payment method/);
});

test('an unresolved renewal only offers a status check', () => {
    const markup = renderToStaticMarkup(createElement(RenewalRecoveryCard, {
        initial: { state: 'pending' }, onPaymentConfirmed: noop, onPortal: noop,
    }));
    assert.match(markup, /Check payment status/);
    assert.doesNotMatch(markup, /Retry .*payment|Review renewal|Manage payment method/);
});
