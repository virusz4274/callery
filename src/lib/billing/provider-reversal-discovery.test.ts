import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBillingDatabase } from '@/lib/stripe/test-support';
import { discoverProviderReversals } from './provider-reversal-discovery';
import { externalReference, type PaymentProviderAdapter } from './providers/contract';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const createdAt = '2026-11-01T00:00:00.000Z';
const refund = { reference: externalReference(scope, 'refund', 'refund_fixture'), payment: externalReference(scope, 'payment', 'payment_fixture'), createdAt };

test('retains a fixed date range and page across failures and deduplicates the overlap', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const firstRun = new Date('2026-11-01T00:02:00Z');
    let now = firstRun;
    let failPage = false;
    const pages: { from: string; to: string; page: number }[] = [];
    const adapter = {
        scope, reversalHistory: {
            partition: 'brand_fixture',
            list: async ({ kind, from, to, page }) => {
                if (kind === 'dispute') return { candidates: [] };
                pages.push({ from: from.toISOString(), to: to.toISOString(), page });
                if (failPage) throw new Error('Dodo reversal index is temporarily unavailable.');
                if (page === 1) return { candidates: [] };
                return { candidates: [refund], ...(pages.length === 1 ? { nextPage: 1 } : {}) };
            },
        },
    } as PaymentProviderAdapter;
    const deps = { db, adapter, now: () => now };
    assert.deepEqual(await discoverProviderReversals(deps), { pages: 2, queued: 1, failed: 0 });
    failPage = true;
    now = new Date('2026-11-01T00:03:00Z');
    assert.deepEqual(await discoverProviderReversals(deps), { pages: 1, queued: 0, failed: 1 });
    failPage = false;
    assert.deepEqual(await discoverProviderReversals(deps), { pages: 1, queued: 0, failed: 0 });
    assert.deepEqual(pages.slice(1), [{ ...pages[0], page: 1 }, { ...pages[0], page: 1 }]);
    now = new Date('2026-11-01T00:04:00Z');
    assert.deepEqual(await discoverProviderReversals(deps), { pages: 2, queued: 0, failed: 0 });
    assert.equal(pages.at(-1)?.from, '2026-10-31T23:46:00.000Z');
    assert.equal(memory.collection('billing_provider_event_inbox').values.length, 1);
    assert.equal(memory.collection('billing_provider_reversal_cursors').values.length, 2);
});
