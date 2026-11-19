import assert from 'node:assert/strict';
import test from 'node:test';
import { localUsageWindow } from '@/lib/billing/local-usage';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type PaymentProviderAdapter, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { cancelLocalPlanChange, isSupportedRenewalChange, previewLocalPlanChange, scheduleLocalPlanChange } from './scheduled-plan-change';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const subscription = externalReference(scope, 'subscription', 'subscription');
const payment = externalReference(scope, 'payment', 'previous-payment');
const now = new Date();
const activatedAt = new Date(now.valueOf() - 24 * 60 * 60_000);
const base = {
    description: '', features: [], interval: 'month',
    storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
};
const draft = prepareOfferPublication({
    offers: [{ ...base, key: 'standard', name: 'Standard', amountMinor: 1000, storageBytes: 1000, weightedSeconds: 300 },
        { ...base, key: 'pro', name: 'Pro', amountMinor: 2000, storageBytes: 2000, weightedSeconds: 600 },
        { ...base, key: 'standard-yearly', name: 'Standard yearly', interval: 'year', amountMinor: 10000, storageBytes: 1000, weightedSeconds: 300 },
        { ...base, key: 'pro-yearly', name: 'Pro yearly', interval: 'year', amountMinor: 20000, storageBytes: 2000, weightedSeconds: 600 }],
    bindings: [{ key: 'standard', productId: 'product-standard' }, { key: 'pro', productId: 'product-pro' },
        { key: 'standard-yearly', productId: 'product-standard-yearly' }, { key: 'pro-yearly', productId: 'product-pro-yearly' }],
}, scope);

async function fixture(change: 'downgrade' | 'upgrade' | 'year-to-month' | 'month-to-year' | 'year-to-year' = 'downgrade') {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const published = await publishOfferCatalog(db, draft, null, 'admin', async () => {});
    const [standard, pro, annual, proAnnual] = ['standard', 'pro', 'standard-yearly', 'pro-yearly'].map(key => findPublishedOffer(published, key,
        draft.offers.find(offer => offer.planKey === key)!.catalogVersion));
    const source = { downgrade: pro, upgrade: standard, 'year-to-month': annual, 'month-to-year': standard, 'year-to-year': annual }[change];
    const target = { downgrade: standard, upgrade: pro, 'year-to-month': standard, 'month-to-year': annual, 'year-to-year': proAnnual }[change];
    const sourceStart = source.interval === 'year'
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)) : activatedAt;
    const initial: LocalBillingAccount = { version: 1, source: 'subscription', state: 'active', contractId: 'contract',
        activatedAt: sourceStart, subscription, customer, initialPayment: payment, offer: source.offer, terms: source, tariffs: source.tariffs, allowance: source.allowance };
    const effectiveAt = source.interval === 'year' ? new Date(Date.UTC(sourceStart.getUTCFullYear() + 1, sourceStart.getUTCMonth(), 1))
        : localUsageWindow(initial, now)!.end;
    initial.paidThrough = { start: sourceStart, end: effectiveAt, payment };
    const user = userFixture({ planKey: source.planKey, billingProviderSelection: 'dodo', localBilling: initial,
        storageUsed: 1200, billingSettings: { allowOverage: true } });
    memory.collection('users').values = [user as unknown as Record<string, unknown>];
    let remote: SubscriptionSnapshot = { subscription, customer, offer: source.offer, status: 'active',
        cancelAtPeriodEnd: false, nextBillingAt: effectiveAt.toISOString() };
    const calls = { schedule: 0, cancel: 0 };
    const unused = async () => { throw new Error('Unexpected adapter operation'); };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unused, retrieveCheckout: unused, retrievePayment: unused, verifyWebhook: unused,
        catalog: { verifyOffer: async input => { assert.equal(input.interval, target.interval); } },
        recurring: { retrieve: async () => remote, cancelAtPeriodEnd: unused },
        scheduledPlanChanges: {
            schedule: async input => {
                if (source.interval === 'year' || target.interval === 'year') {
                    assert.deepEqual(input.fullRenewal, {
                        from: source.interval, to: target.interval, effectiveAt: effectiveAt.toISOString(),
                        sourceOffer: source.offer, customer, targetPrice: target.price,
                    });
                } else {
                    assert.equal(input.fullRenewal, undefined);
                }
                assert.equal(memory.user().localBilling?.planChange?.state, 'submitting');
                calls.schedule++;
                remote = { ...remote, scheduledChange: { id: 'scheduled-remote', offer: target.offer, effectiveAt: effectiveAt.toISOString() } };
                throw new Error('Provider response lost after writing');
            },
            cancel: async (_, id) => {
                assert.equal(id, 'scheduled-remote');
                assert.equal(memory.user().localBilling?.planChange?.state, 'canceling');
                calls.cancel++;
                const { scheduledChange: _scheduledChange, ...remaining } = remote;
                remote = remaining;
                return remote;
            },
        },
    };
    return { memory, db, adapter, user, standard, target, calls, effectiveAt };
}

test('downgrade requires storage consent, fences the remote write and reuses confirmed schedule after a lost response', async () => {
    const { memory, db, adapter, user, standard, calls, effectiveAt } = await fixture();
    const quote = await previewLocalPlanChange(db, adapter, user.authSubject, standard.planKey, standard.catalogVersion);
    assert.equal(quote.amountDueMinor, 0);
    assert.equal(quote.effectiveAt, effectiveAt.toISOString());
    assert.equal(quote.storageOverageConsent, true);
    await assert.rejects(scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, false), /retained storage/);
    assert.equal(calls.schedule, 0);
    const scheduled = await scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, true);
    assert.equal(scheduled.state, 'scheduled');
    assert.equal((await scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, true)).state, 'scheduled');
    assert.equal(calls.schedule, 1);
    assert.equal(memory.user().planKey, 'pro');
    assert.equal(memory.user().localBilling?.planChange?.remoteChangeId, 'scheduled-remote');
    assert.deepEqual(await cancelLocalPlanChange(db, adapter, user.authSubject, quote.id), { canceled: true });
    assert.equal(calls.cancel, 1);
    assert.equal(memory.user().planKey, 'pro');
    assert.equal(memory.user().localBilling?.planChange?.state, 'canceled');
});


test('an upgrade can be scheduled at a paid monthly boundary with no immediate charge', async () => {
    const { memory, db, adapter, user, target, calls } = await fixture('upgrade');
    const quote = await previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion);
    assert.equal(quote.amountDueMinor, 0);
    assert.equal(quote.lines[0].amountMinor, 2000);
    assert.equal(quote.storageOverageConsent, false);
    assert.equal((await scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, false)).state, 'scheduled');
    assert.equal(calls.schedule, 1);
    assert.equal(memory.user().planKey, 'standard');
    assert.equal(memory.user().localBilling?.allowance.transcriptionSeconds, 300);
});

test('a read-only immediate estimate keeps the saved renewal quote and cannot authorize a charge or plan change', async () => {
    const { memory, db, adapter, user, target, calls, effectiveAt } = await fixture('upgrade');
    const renewal = await previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion);
    adapter.previewImmediatePlanChange = async input => {
        assert.deepEqual(input.targetOffer, target.offer);
        assert.equal(input.paidPeriod.endsAt, effectiveAt.toISOString());
        assert.equal(memory.user().stripeBillingLease, undefined, 'a provider estimate does not take the account lease');
        return { due: { currency: 'USD', amountMinor: 490 }, taxMinor: 40, effectiveAt: now.toISOString() };
    };
    const quote = await previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion, 'immediate');
    assert.equal(quote.confirmable, false);
    assert.equal(quote.amountDueMinor, 490);
    assert.deepEqual(quote.lines.map(line => line.amountMinor), [450, 40]);
    assert.deepEqual(quote.estimate, { targetName: 'Pro', paidThrough: effectiveAt.toISOString(), renewalPriceMinor: 2000 });
    assert.doesNotMatch(JSON.stringify(quote), /previous-payment|product-pro/);
    assert.equal(memory.user().localBilling?.planChange?.id, renewal.id);
    await assert.rejects(scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, true), /Choose a current plan-change preview/);
    assert.equal(calls.schedule, 0);

    adapter.previewImmediatePlanChange = async () => ({ due: { currency: 'USD', amountMinor: 0 }, taxMinor: 0, effectiveAt: now.toISOString() });
    await assert.rejects(previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion, 'immediate'), /verified an immediate upgrade price/);
    assert.equal(memory.user().localBilling?.planChange?.id, renewal.id);
    assert.equal(memory.user().planKey, 'standard');

    assert.equal((await scheduleLocalPlanChange(db, adapter, user.authSubject, renewal.id, false)).state, 'scheduled');
    assert.equal(calls.schedule, 1);
});

test('an immediate estimate rejects any paid source change while the provider is pricing it', async () => {
    const { memory, db, adapter, user, target } = await fixture('upgrade');
    adapter.previewImmediatePlanChange = async () => {
        const account = memory.user().localBilling!;
        account.paidThrough!.payment = externalReference(scope, 'payment', 'new-payment');
        return { due: { currency: 'USD', amountMinor: 490 }, taxMinor: 40, effectiveAt: now.toISOString() };
    };
    await assert.rejects(previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion, 'immediate'), /current plan changed/);
    assert.equal(memory.user().localBilling?.planChange, undefined);
});

test('annual customers can schedule a monthly plan before their final usage window, only in test scope', async () => {
    const { memory, db, adapter, user, target, effectiveAt, calls } = await fixture('year-to-month');
    const annual = memory.user().localBilling!;
    assert.notEqual(localUsageWindow(annual, now)!.end.valueOf(), effectiveAt.valueOf());
    assert.equal(isSupportedRenewalChange(annual, target, false), false);
    const quote = await previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion);
    assert.equal(quote.targetInterval, 'month');
    assert.equal(quote.amountDueMinor, 0);
    assert.equal(quote.lines[0].amountMinor, 1000);
    assert.equal(quote.effectiveAt, effectiveAt.toISOString());
    assert.equal((await scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, true)).state, 'scheduled');
    assert.equal(calls.schedule, 1);
    assert.equal(memory.user().localBilling?.terms.interval, 'year');
    assert.equal(memory.user().localBilling?.paidThrough?.end.valueOf(), effectiveAt.valueOf());
});


for (const transition of ['month-to-year', 'year-to-year'] as const) {
    test(`a ${transition} plan change quotes and schedules only the full sandbox renewal`, async () => {
        const { memory, db, adapter, user, target, effectiveAt, calls } = await fixture(transition);
        const source = memory.user().localBilling!;
        assert.equal(isSupportedRenewalChange(source, target, false), false);
        const quote = await previewLocalPlanChange(db, adapter, user.authSubject, target.planKey, target.catalogVersion);
        assert.equal(quote.targetInterval, 'year');
        assert.equal(quote.amountDueMinor, 0);
        assert.equal(quote.lines[0].amountMinor, target.price.amountMinor);
        assert.equal(quote.effectiveAt, effectiveAt.toISOString());
        assert.equal((await scheduleLocalPlanChange(db, adapter, user.authSubject, quote.id, true)).state, 'scheduled');
        assert.equal(calls.schedule, 1);
        assert.equal(memory.user().planKey, source.terms.planKey);
        assert.deepEqual(memory.user().localBilling?.paidThrough, source.paidThrough);
    });
}
