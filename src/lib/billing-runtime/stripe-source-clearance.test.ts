import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BSON, MongoClient, type Db, type Document, type IndexDescription } from 'mongodb';
import type Stripe from 'stripe';
import type { User } from '@/lib/db/types';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { getBillingAccount, getPrepaidState, mutateBillingAccount, openLocalBillingPeriod } from '@/lib/stripe/ledger';
import { syncUsageCreditGrant, type PrepaidTopup } from '@/lib/stripe/prepaid-topup';
import { readStripeMigrationBaseline } from './stripe-migration-reader';
import { prepareStripeMigration } from './migration-staging';
import { previewStripeActiveCutover, previewStripeSourceClearance } from './stripe-source-clearance';
import { armStripeWalletRetirement, authorizeStripeMigration, loadAuthorizedMigrationCheckout } from './migration-handoff';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type ProviderScope } from '@/lib/billing/providers/contract';
import { getProviderPurchaseStatus, providerPurchaseReceiptId, reconcileProviderPaymentSnapshot, startProviderPurchase, type VerifiedProviderPurchase } from '@/lib/billing/purchases';
import { acceptProviderEvent, processProviderEvents } from '@/lib/billing/provider-events';
import { reserveLocalAudio, settleLocalAudio } from '@/lib/billing/local-usage';
import { defaultTranscriptEnvelope } from '@/lib/transcription/ai-work-plan';
import { withBillingLease } from './account-lock';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { applyStripeLifetimeMigration } from './lifetime-migration';
import { migrationEvidenceKey } from './migration-baseline';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { stageActiveStripeCutover } from './active-cutover-staging';
import { createUsageTopup } from '@/lib/stripe/prepaid-topup';
import { createPlanChangePreview } from '@/lib/stripe/plan-change';
import { recheckRetiredStripeReversalEvents, RETIRED_STRIPE_EVENTS, retainRetiredStripeDelivery } from '@/lib/stripe/retired-source-events';
import { hasBillingIssue } from '@/lib/access-control-common';

const customer = 'cus_fixture', contract = 'sub_fixture', invoice = 'in_fixture';
const merchant = 'acct_fixture';
const end = new Date('2027-01-01T00:00:00.000Z');
const now = new Date('2027-02-01T00:00:00.000Z');
const start = new Date('2026-01-01T00:00:00.000Z');

async function fixture(beforeReview?: (memory: MemoryBillingDatabase) => void, period = { start, end }, cutoverAt = period.end) {
    const memory = new MemoryBillingDatabase();
    const user = userFixture({ stripeCustomerId: customer, stripeSubscriptionId: contract, planKey: 'fixture-plan',
        stripeSubscriptionStatus: 'canceled', billingEntitlement: { source: 'subscription', grantedAt: period.start },
        billingPaidBasePeriod: { customerId: customer, customerGeneration: 0, subscriptionId: contract, basePriceId: 'price_fixture',
            invoiceId: invoice, start: period.start, end: period.end }, billingAccount: getBillingAccount({}),
    });
    await memory.collection('users').insertOne(user as never);
    beforeReview?.(memory);
    const db = memory.asDb();
    const baseline = await readStripeMigrationBaseline(db, user.authSubject);
    assert.ok('checkpointId' in baseline);
    const staged = await prepareStripeMigration(db, { subject: user.authSubject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: cutoverAt });
    return { db, memory, input: { subject: user.authSubject, reviewId: staged.id, merchantAccount: merchant, environment: 'test' as const } };
}

function stripeFixture(period = { start, end }) {
    const epoch = period.end.getTime() / 1000, startsAt = period.start.getTime() / 1000;
    const scoped = { customer, livemode: false };
    const state = {
        merchant, requests: 0, owned: { id: customer, livemode: false, balance: 0, invoice_credit_balance: { usd: 0 } },
        subscriptions: [{ ...scoped, id: contract, status: 'canceled', ended_at: epoch }],
        retrieveSubscription: undefined as (() => object) | undefined,
        invoices: [{ ...scoped, id: invoice, status: 'paid', amount_remaining: 0, amount_due: 1000, amount_paid: 1000, currency: 'usd', created: startsAt, period_end: epoch,
            parent: { subscription_details: { subscription: contract } } }],
        schedules: [] as { id: string; status: string }[], items: [] as { id: string }[], checkouts: [] as { id: string }[],
        intents: [{ id: 'pi_paid_fixture', status: 'succeeded', latest_charge: 'ch_fixture', amount_received: 1000, currency: 'usd' }] as
            { id: string; status: string; latest_charge?: string; amount_received?: number; currency?: string; amount?: number; created?: number; metadata?: Record<string, string> }[],
        grants: [] as ({ id: string; expires_at?: number } & Record<string, unknown>)[], notes: [] as { id: string; status: string }[],
        refunds: [] as { id: string; status: string; charge: string }[],
        charges: [{ id: 'ch_fixture', paid: true, captured: true, status: 'succeeded', amount_refunded: 0,
            amount_captured: 1000, currency: 'usd', payment_intent: 'pi_paid_fixture', amount: 1000, created: startsAt }],
        grantTransactions: new Map<string, ({ id: string } & Record<string, unknown>)[]>(),
        usageLineAmounts: new Map<string, { id: string; amount: number }[]>(),
        lines: [{ id: 'il_fixture', currency: 'usd', quantity: 1, pricing: { price_details: { price: 'price_fixture' } },
            period: { start: startsAt, end: epoch }, parent: { subscription_item_details: { subscription: contract, proration: false } } }],
        payments: [{ id: 'ip_fixture', status: 'paid', invoice, currency: 'usd', amount_paid: 1000,
            payment: { type: 'payment_intent', payment_intent: 'pi_paid_fixture' } }],
        duringRead: undefined as (() => void) | undefined,
        lifetimeCheckout: undefined as Record<string, unknown> | undefined,
        lifetimeCheckoutLines: [] as Record<string, unknown>[],
        grantAvailableMinor: 310, grantLedgerMinor: 450,
        individualGrantBalances: new Map<string, { available: number; ledger: number }>(),
    };
    const stream = <T extends { id: string }>(list: T[]) => (async function* () {
        state.requests++;
        for (const row of list) yield { ...scoped, ...row };
    })();
    const stripe = {
        accounts: { retrieve: async () => ({ id: state.merchant }) }, customers: { retrieve: async () => state.owned },
        subscriptions: { list: () => stream(state.subscriptions), retrieve: async () => state.retrieveSubscription?.() ?? state.subscriptions[0] },
        subscriptionSchedules: { list: () => stream(state.schedules) },
        invoices: { list: () => { state.duringRead?.(); return stream(state.invoices); }, listLineItems: (invoiceId: string) => {
            const earned = state.usageLineAmounts.get(invoiceId) || [];
            return stream([...state.lines, ...earned.map(row => ({ ...state.lines[0], id: row.id, amount: row.amount,
                pricing: { price_details: { price: 'price_meter_fixture' } } }))]);
        } }, invoicePayments: { list: () => stream(state.payments) }, invoiceItems: { list: () => stream(state.items) },
        checkout: { sessions: { list: () => stream(state.checkouts), retrieve: async () => state.lifetimeCheckout,
            listLineItems: async () => ({ data: state.lifetimeCheckoutLines, has_more: false }) } }, paymentIntents: { list: () => stream(state.intents) },
        charges: { list: () => stream(state.charges) }, refunds: { list: () => stream(state.refunds) },
        prices: { retrieve: async (id: string) => ({ id, livemode: false, currency: 'usd', ...(id === 'price_lifetime_fixture' ? { type: 'one_time' }
            : { recurring: { usage_type: 'metered', meter: 'meter_fixture' } }) }) },
        billing: { creditGrants: { list: () => stream(state.grants), retrieve: async (id: string) => ({ ...scoped, ...state.grants.find(row => row.id === id) }) },
            creditBalanceTransactions: { list: ({ credit_grant }: { credit_grant: string }) => stream(state.grantTransactions.get(credit_grant) || []) },
            creditBalanceSummaries: { retrieve: async ({ filter }: { filter: { credit_grant: string } }) => {
                const local = state.individualGrantBalances.get(filter.credit_grant);
                return { ...scoped, balances: [{
                    available_balance: { monetary: { currency: 'usd', value: local?.available ?? state.grantAvailableMinor } },
                    ledger_balance: { monetary: { currency: 'usd', value: local?.ledger ?? state.grantLedgerMinor } },
                }] };
            } } }, creditNotes: { list: () => stream(state.notes) },
    } as unknown as Stripe;
    return { stripe, state };
}

test('an ended zero-wallet Stripe source can be independently observed without authorizing any transfer', async () => {
    const { db, memory, input } = await fixture();
    const { stripe, state } = stripeFixture();
    const before = structuredClone(memory.user().billingAccount);
    const result = await previewStripeSourceClearance(db, stripe, input, now);
    assert.equal(result.sourceClearanceObserved, true);
    assert.equal(result.migrationAllowed, false);
    assert.equal(result.destinationApprovalRequired, true);
    assert.equal(result.counts.invoices, 1);
    assert.equal(state.requests, 12);
    assert.deepEqual(memory.user().billingAccount, before);
    assert.equal(memory.collection('billing_migration_reviews').values.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /cus_fixture|sub_fixture|in_fixture|acct_fixture/);
});

test('unsettled invoice, collection, refund, and remote grant evidence cannot clear the source', async () => {
    const { db, input } = await fixture();
    const { stripe, state } = stripeFixture();
    state.subscriptions[0].status = 'active';
    state.invoices.push({ ...state.invoices[0], id: 'in_unpaid_fixture', status: 'open', amount_remaining: 500 });
    state.schedules.push({ id: 'sub_sched_fixture', status: 'not_started' });
    state.items.push({ id: 'ii_fixture' });
    state.intents.push({ id: 'pi_fixture', status: 'processing' });
    state.grants.push({ id: 'credgr_fixture' });
    state.refunds.push({ id: 're_fixture', status: 'pending', charge: 'ch_fixture' });
    state.owned.balance = -50;
    const result = await previewStripeSourceClearance(db, stripe, input, now);
    for (const reason of ['source_subscription_collection_still_open', 'source_invoice_obligation_open', 'source_subscription_schedule_still_open',
        'source_payment_or_checkout_still_open', 'source_grant_lineage_differs_from_review', 'source_remote_grants_still_eligible',
        'source_refund_dispute_or_credit_note_needs_reconciliation', 'source_customer_balance_needs_reconciliation']) {
        assert.ok(result.blockers.includes(reason), reason);
    }
    assert.equal(result.sourceClearanceObserved, false);
    assert.deepEqual(result.remoteGrantBalances, { availableMinor: 310, ledgerMinor: 450 });
});

test('wrong merchant and partial upstream results fail closed', async () => {
    const { db, input } = await fixture();
    const wrong = stripeFixture(); wrong.state.merchant = 'acct_elsewhere';
    assert.deepEqual((await previewStripeSourceClearance(db, wrong.stripe, input, now)).blockers, ['source_merchant_mismatch']);
    assert.equal(wrong.state.requests, 0);
    const partial = stripeFixture();
    partial.state.invoices.push(...Array.from({ length: 500 }, (_, i) => ({ ...partial.state.invoices[0], id: `in_extra_${i}` })));
    const result = await previewStripeSourceClearance(db, partial.stripe, input, now);
    assert.ok(result.blockers.includes('source_provider_read_incomplete'));
    assert.equal(result.sourceClearanceObserved, false);
});

test('a changed review during provider reads prevents a stale clearance', async () => {
    const { db, memory, input } = await fixture();
    const { stripe, state } = stripeFixture();
    state.duringRead = () => { memory.user().storageUsed += 1; };
    const result = await previewStripeSourceClearance(db, stripe, input, now);
    assert.deepEqual(result.blockers, ['source_snapshot_stale']);
});

test('archived usage still requires matching invoice evidence', async () => {
    const { db, input } = await fixture(memory => memory.collection('billing_financial_archive').values.push({
        _id: 'period_fixture', authSubject: memory.user().authSubject, kind: 'period', data: { id: 'period_fixture', storageChargedMicros: 10_000 },
    }));
    const { stripe } = stripeFixture();
    const result = await previewStripeSourceClearance(db, stripe, input, now);
    assert.ok(result.blockers.includes('uninvoicedUsagePeriods'));
    assert.equal(result.sourceClearanceObserved, false);
});


test('a paid invoice without the priced service line or captured settlement cannot clear', async () => {
    const { db, input } = await fixture();
    const unchanged = stripeFixture();
    unchanged.state.lines[0].pricing.price_details.price = 'price_unrelated';
    assert.ok((await previewStripeSourceClearance(db, unchanged.stripe, input, now)).blockers.includes('source_paid_invoice_missing_or_changed'));
    const reversed = stripeFixture();
    reversed.state.charges[0].amount_refunded = 1;
    assert.ok((await previewStripeSourceClearance(db, reversed.stripe, input, now)).blockers.includes('source_paid_invoice_missing_or_changed'));
});

const activeAt = new Date('2026-11-01T00:00:00.000Z');
async function activeRecurringFixture(reviewedCutoverAt = end, period = { start, end }, observed = activeAt, beforeReview?: (memory: MemoryBillingDatabase) => void) {
    const value = await fixture(memory => {
        const user = memory.user();
        user.stripeSubscriptionStatus = 'active';
        user.stripePriceId = 'price_fixture';
        user.stripeMetering = { subscriptionId: contract, storagePriceId: 'price_meter_storage_fixture', transcriptionPriceId: 'price_meter_audio_fixture', verifiedAt: observed };
        beforeReview?.(memory);
    }, period, reviewedCutoverAt);
    const { stripe, state } = stripeFixture(period);
    const paidBoundary = period.end.getTime() / 1_000;
    const items = [
        { price: { id: 'price_fixture', currency: 'usd', recurring: { usage_type: 'licensed', interval: 'year', interval_count: 1 } }, quantity: 1,
            current_period_start: period.start.getTime() / 1_000, current_period_end: paidBoundary },
        ...['storage', 'audio'].map(kind => ({ price: { id: `price_meter_${kind}_fixture`, currency: 'usd', recurring: { usage_type: 'metered',
            interval: 'month', interval_count: 1, meter: `meter_${kind}_fixture` } }, quantity: 1,
            current_period_start: observed.getTime() / 1_000, current_period_end: paidBoundary - 31 * 86_400 })),
    ];
    Object.assign(state.subscriptions[0], { status: 'active', ended_at: null, cancel_at: paidBoundary,
        cancel_at_period_end: false, collection_method: 'charge_automatically', billing_mode: { type: 'flexible' }, items: { data: items, has_more: false } });
    return { ...value, stripe, state, items, paidBoundary };
}

test('a mixed-interval active Stripe contract can prove the exact final paid-through date without authorizing cutover', async () => {
    const { db, memory, stripe, input } = await activeRecurringFixture();
    const before = structuredClone(memory.user());
    const result = await previewStripeActiveCutover(db, stripe, input, activeAt);
    assert.equal(result.readinessObserved, true);
    assert.deepEqual(result.blockers, []);
    assert.equal(result.cancellation, 'explicit_paid_period_end');
    assert.equal(result.paidThrough, end.toISOString());
    assert.equal(result.reviewedCutoverAt, end.toISOString());
    assert.equal(result.endedSourceVerificationRequired, true);
    assert.equal(result.migrationAllowed, false);
    assert.doesNotMatch(JSON.stringify(result), /cus_fixture|sub_fixture|acct_fixture|in_fixture/);
    assert.equal((await previewStripeSourceClearance(db, stripe, input, activeAt)).sourceClearanceObserved, false);
    const terms = await publishFixtureOffer(db);
    await assert.rejects(authorizeStripeMigration(db, stripe, {
        ...input, destinationMerchantAccount: dodoScope.merchantAccount, planKey: terms.planKey, catalogVersion: terms.catalogVersion,
    }, () => activeAt), /original Stripe contract must be definitively ended/);
    assert.deepEqual(structuredClone(memory.user()), before);
});

test('a bare Stripe period-end flag clears only if all current billing items end at paid-through', async () => {
    const { db, input, stripe, state, items, paidBoundary } = await activeRecurringFixture();
    Object.assign(state.subscriptions[0], { cancel_at: null, cancel_at_period_end: true });
    const ambiguous = await previewStripeActiveCutover(db, stripe, input, activeAt);
    assert.equal(ambiguous.readinessObserved, false);
    assert.ok(ambiguous.blockers.includes('source_mixed_interval_cancellation_ambiguous'));
    for (const item of items) item.current_period_end = paidBoundary;
    const aligned = await previewStripeActiveCutover(db, stripe, input, activeAt);
    assert.equal(aligned.readinessObserved, true);
    assert.equal(aligned.cancellation, 'aligned_period_end_flag');
});

test('active Stripe cutover readiness reads a reviewed Mongo account without changing its wallet or paid interval', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { MongoClient } = await import('mongodb');
    const { randomUUID } = await import('node:crypto');
    const { memory, stripe, input } = await activeRecurringFixture();
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_active_cutover_${randomUUID().replaceAll('-', '')}`);
    try {
        await db.collection('users').insertMany(memory.collection('users').values);
        const baseline = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in baseline);
        const review = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: end });
        const before = await db.collection('users').findOne({ authSubject: input.subject });
        const report = await previewStripeActiveCutover(db, stripe, { ...input, reviewId: review.id }, activeAt);
        assert.equal(report.readinessObserved, true);
        assert.equal(report.endedSourceVerificationRequired, true);
        assert.deepEqual(await db.collection('users').findOne({ authSubject: input.subject }), before);
        assert.equal(await db.collection('billing_provider_purchases').countDocuments(), 0);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('staging pauses new Stripe billing changes while paid usage and accepted meter work remain on Stripe', async () => {
    const { db, memory, stripe, input } = await activeRecurringFixture(end, { start, end }, activeAt, value => {
        value.collection('usage_events').values.push({ _id: 'legacy_meter_in_flight', authSubject: value.user().authSubject, state: 'accepted', value: 1 });
    });
    const before = structuredClone(memory.user());
    const preview = await previewStripeActiveCutover(db, stripe, input, activeAt);
    assert.equal(preview.readinessObserved, false);
    assert.equal(preview.stageEligible, true);
    assert.deepEqual(preview.settlementBlockers, ['pendingMeters']);
    const staged = await stageActiveStripeCutover(db, stripe, input, () => activeAt);
    assert.equal((await stageActiveStripeCutover(db, stripe, input, () => activeAt)).id, staged.id);
    const user = memory.user();
    assert.equal(user.billingProviderSelection, undefined);
    assert.equal(user.localBilling, undefined);
    assert.deepEqual(user.billingAccount, before.billingAccount);
    assert.deepEqual(user.billingPaidBasePeriod, before.billingPaidBasePeriod);
    assert.equal(hasBillingIssue(user, activeAt), null);
    assert.equal(hasBillingIssue(user, end)?.allowed, false);
    assert.equal(memory.collection('usage_events').values[0].state, 'accepted');
    await assert.rejects(createPlanChangePreview(input.subject, 'other-plan', { db, stripe }), /after the billing migration completes/);
    await assert.rejects(createUsageTopup(input.subject, 500, { success: 'https://example.test', cancel: 'https://example.test' }, { db, stripe }), /approved billing migration/);
    assert.equal(memory.collection('billing_prepaid_topups').values.length, 0);
});

test('a staged active cutover reaches the existing paid Dodo handoff only after the same Stripe service ends', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { MongoClient } = await import('mongodb');
    const { randomUUID } = await import('node:crypto');
    const epoch = Math.floor(Date.now() / 1_000) * 1_000;
    const period = { start: new Date(epoch - 365 * 86_400_000), end: new Date(epoch - 2 * 86_400_000) };
    const observation = new Date(epoch - 3 * 86_400_000);
    const { memory, stripe, input } = await activeRecurringFixture(period.end, period, observation);
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_staged_cutover_${randomUUID().replaceAll('-', '')}`);
    try {
        const users = db.collection('users');
        await users.insertMany(memory.collection('users').values);
        const baseline = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in baseline);
        const activeReview = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: period.end });
        const staged = await stageActiveStripeCutover(db, stripe, { ...input, reviewId: activeReview.id }, () => observation);
        const original = await users.findOne({ authSubject: input.subject });
        assert.equal(original?.billingMigrationActiveCutover.id, staged.id);
        assert.equal(original?.stripeSubscriptionStatus, 'active');
        await users.updateOne({ authSubject: input.subject }, { $set: { stripeSubscriptionStatus: 'canceled' }, $unset: { stripeMetering: '' } });
        const endedFixture = stripeFixture(period);
        const ended = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in ended);
        const endedReview = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: ended.checkpointId, proposedCutoverAt: period.end });
        const finalInput = { ...input, reviewId: endedReview.id };
        endedFixture.state.subscriptions[0].ended_at--;
        const early = await previewStripeSourceClearance(db, endedFixture.stripe, finalInput);
        assert.ok(early.blockers.includes('source_ended_before_staged_paid_through'));
        endedFixture.state.subscriptions[0].ended_at++;
        const stageEnd = period.end.getTime() / 1_000;
        endedFixture.state.invoices.push({ ...endedFixture.state.invoices[0], id: 'in_unobserved_renewal', created: stageEnd, period_end: stageEnd });
        endedFixture.state.lines.push({ ...endedFixture.state.lines[0], id: 'il_unobserved_renewal',
            period: { start: stageEnd, end: stageEnd + 30 * 86_400 } });
        const renewed = await previewStripeSourceClearance(db, endedFixture.stripe, finalInput);
        assert.ok(renewed.blockers.includes('source_service_invoiced_past_staged_paid_through'));
        endedFixture.state.invoices.pop();
        endedFixture.state.lines.pop();
        const clear = await previewStripeSourceClearance(db, endedFixture.stripe, finalInput);
        assert.equal(clear.sourceClearanceObserved, true);
        assert.equal(clear.activeCutoverId, staged.id);
        const terms = await publishFixtureOffer(db);
        const approval = await authorizeStripeMigration(db, endedFixture.stripe, {
            ...finalInput, destinationMerchantAccount: dodoScope.merchantAccount, planKey: terms.planKey, catalogVersion: terms.catalogVersion,
        });
        assert.equal(approval.activeCutoverId, staged.id);
        const purchase = await verifiedFixturePurchase({ db, memory, terms });
        await applyPurchasedBilling(purchase, db);
        const applied = await users.findOne({ authSubject: input.subject });
        assert.equal(applied?.billingMigration.state, 'applied');
        assert.equal(applied?.billingMigration.activeCutoverId, staged.id);
        assert.equal(applied?.stripeSubscriptionId, undefined);
        assert.deepEqual(applied?.billingAccount, original?.billingAccount);
    } finally { await db.dropDatabase(); await client.close(); }
});

for (const conflict of ['manual early cancellation', 'no cancellation', 'duplicate collection', 'open schedule', 'pending invoice', 'changed provider evidence',
    'changed licensed price', 'uncaptured invoice', 'late reviewed boundary'] as const) {
    test(`active Stripe cutover blocks ${conflict}`, async () => {
        const boundary = conflict === 'late reviewed boundary' ? new Date(end.getTime() + 86_400_000) : end;
        const { db, input, stripe, state, items, paidBoundary } = await activeRecurringFixture(boundary);
        const expected = {
            'manual early cancellation': 'source_cancellation_does_not_match_paid_through',
            'no cancellation': 'source_period_end_cancellation_unconfirmed',
            'duplicate collection': 'source_other_subscription_collection_open',
            'open schedule': 'source_subscription_schedule_still_open',
            'pending invoice': 'source_invoice_obligation_open',
            'changed provider evidence': 'source_cancellation_changed_during_provider_read',
            'changed licensed price': 'source_active_paid_item_or_boundary_mismatch',
            'uncaptured invoice': 'source_paid_invoice_missing_or_changed',
            'late reviewed boundary': 'source_active_cutover_must_match_current_paid_through',
        }[conflict];
        if (conflict === 'manual early cancellation') Object.assign(state.subscriptions[0], { cancel_at: paidBoundary - 86_400 });
        if (conflict === 'no cancellation') Object.assign(state.subscriptions[0], { cancel_at: null });
        if (conflict === 'duplicate collection') state.subscriptions.push({ ...state.subscriptions[0], id: 'sub_other' });
        if (conflict === 'open schedule') state.schedules.push({ id: 'schedule_pending', status: 'not_started' });
        if (conflict === 'pending invoice') state.items.push({ id: 'pending_adjustment' });
        if (conflict === 'changed provider evidence') state.retrieveSubscription = () => ({ ...state.subscriptions[0], cancel_at: null });
        if (conflict === 'changed licensed price') items[0].price.id = 'price_altered';
        if (conflict === 'uncaptured invoice') state.charges[0].captured = false;
        const result = await previewStripeActiveCutover(db, stripe, input, activeAt);
        assert.equal(result.readinessObserved, false);
        assert.ok(result.blockers.includes(expected), result.blockers.join(', '));
    });
}

async function lifetimeFixture(addEvidence?: (memory: MemoryBillingDatabase) => void, period = { start, end }, cutoverAt = period.end) {
    const purchaseId = 'cs_lifetime_fixture', priceId = 'price_lifetime_fixture', paymentIntentId = 'pi_paid_fixture';
    const catalogVersion = 'lifetime-published-fixture';
    const priceIds = { storage: 'price_lifetime_storage_fixture', transcription: 'price_lifetime_audio_fixture' };
    const value = await fixture(memory => {
        const user = memory.user();
        user.billingEntitlement = { source: 'lifetime', grantedAt: period.start, reference: purchaseId };
        user.planKey = 'lifetime-fixture';
        user.storageAllocation = 0;
        user.transcriptionAllocation = 0;
        user.billingCatalogVersion = catalogVersion;
        user.lifetimePurchase = { proof: 'checkout', checkoutSessionId: purchaseId, paymentIntentId, priceId, purchasedAt: period.start, planKey: user.planKey };
        user.lifetimeUsageSetup = { state: 'needs_action', lastErrorCode: 'subscription_payment_required', subscriptionId: contract, checkoutSessionId: purchaseId,
            priceIds, attempts: 1, generation: 2, retryAt: period.end, createdAt: period.start, updatedAt: period.end };
        delete user.billingPaidBasePeriod;
        memory.collection('billing_catalog_versions').values.push({ _id: catalogVersion, plan: { key: user.planKey, interval: 'lifetime', stripePriceId: priceId } });
        addEvidence?.(memory);
    }, period, cutoverAt);
    const { stripe, state } = stripeFixture(period);
    const entries = Object.values(priceIds).map(id => ({ price: { id, currency: 'usd', recurring: { usage_type: 'metered', interval: 'month', interval_count: 1, meter: `meter_${id}` } } }));
    Object.assign(state.subscriptions[0], { metadata: { authSubject: value.input.subject, lifetimeCheckoutSessionId: purchaseId, billingGeneration: '2' },
        items: { has_more: false, data: entries } });
    state.lifetimeCheckout = { id: purchaseId, type: 'payment', mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 1000,
        currency: 'usd', livemode: false, customer, payment_intent: paymentIntentId, client_reference_id: value.input.subject,
        created: period.start.getTime() / 1_000, metadata: { billingCatalogVersion: catalogVersion } };
    state.lifetimeCheckoutLines.push({ price: { id: priceId }, quantity: 1, amount_total: 1000, currency: 'usd' });
    Object.assign(state.intents[0], { amount: 1000, created: period.start.getTime() / 1_000 });
    return { ...value, stripe, state, entries };
}

async function convertedLifetimeFixture(mode: 'hosted' | 'native' = 'hosted', amount = 1000) {
    const operationId = 'operation_fixture', lifetimePrice = 'price_lifetime_fixture', basePrice = 'price_fixture';
    const paidAt = start.getTime() / 1_000 + 2, purchaseAt = new Date(paidAt * 1_000 + 125);
    const lifetimeMinor = 1200, creditMinor = amount - lifetimeMinor;
    const period = { start: paidAt, end: paidAt };
    const frozenLines = [{ key: '0', role: 'lifetime', originalPriceId: lifetimePrice, netAmountMinor: lifetimeMinor, period, taxes: [] },
        { key: '1', role: 'credit', originalPriceId: basePrice, netAmountMinor: creditMinor, period, taxes: [] }];
    const value = await lifetimeFixture(memory => {
        const user = memory.user();
        user.billingEntitlement = { source: 'lifetime', reference: invoice, grantedAt: purchaseAt };
        Object.assign(user.lifetimePurchase!, { proof: 'invoice', invoiceId: invoice, operationId, checkoutSessionId: `invoice:${invoice}`, purchasedAt: purchaseAt });
        delete user.lifetimePurchase!.paymentIntentId;
        Object.assign(user.lifetimeUsageSetup!, { state: 'ready', checkoutSessionId: `invoice:${invoice}`, generation: 0 });
        memory.collection('billing_operations').values.push({ _id: operationId, authSubject: user.authSubject, customerId: customer,
            subscriptionId: contract, invoiceId: invoice, state: 'applied', kind: 'lifetime_conversion', createdAt: start,
            appliedAt: new Date(+purchaseAt + 80), sourceBasePriceId: basePrice,
            target: { key: user.planKey, interval: 'lifetime', stripePriceId: lifetimePrice, billingCatalogVersion: user.billingCatalogVersion },
            preview: { currency: 'usd', amountDueMinor: amount, targetPlanKey: user.planKey },
            ...(mode === 'hosted' ? { paymentMode: 'hosted_invoice', hostedInvoice: { currency: 'usd', amountDueMinor: amount, totalMinor: amount, lines: frozenLines } } : {}),
        });
    });
    const { state } = value;
    Object.assign(state.subscriptions[0], { metadata: { billingOperationId: operationId, selectedPriceId: lifetimePrice,
        selectedPlanKey: value.memory.user().planKey, billingCatalogVersion: value.memory.user().billingCatalogVersion } });
    const lines = frozenLines.map((line, index) => ({ id: `il_conversion_${index}`, currency: 'usd', livemode: false,
        amount: line.netAmountMinor, subtotal: line.netAmountMinor, quantity: 1, discount_amounts: [], taxes: [], period,
        metadata: mode === 'hosted' ? { hostedLineKey: line.key, billingOperationId: operationId, originalPriceId: line.originalPriceId }
            : { billingOperationId: operationId, ...(index === 0 ? { purpose: 'lifetime_purchase' } : {}) },
        pricing: { price_details: { price: line.originalPriceId } },
        parent: index === 0 || mode === 'hosted' ? { type: 'invoice_item_details' }
            : { type: 'subscription_item_details', subscription_item_details: { subscription: contract, proration: true } },
    }));
    Object.assign(state.invoices[0], { status_transitions: { paid_at: paidAt }, amount_due: amount, amount_paid: amount, total: amount,
        amount_remaining: 0, amount_overpaid: 0, starting_balance: 0, ending_balance: 0, next_payment_attempt: null,
        pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
        lines: { data: lines, has_more: false }, ...(mode === 'hosted' ? { billing_reason: 'manual', parent: null,
            metadata: { billingOperationId: operationId, purpose: 'plan_change_payment', sourceSubscriptionId: contract } }
            : { billing_reason: 'subscription_update', parent: { subscription_details: { subscription: contract, metadata: { billingOperationId: operationId } } } }) });
    state.lines = lines as unknown as typeof state.lines;
    Object.assign(state.intents[0], { amount, amount_received: amount });
    Object.assign(state.charges[0], { amount, amount_captured: amount });
    state.payments[0].amount_paid = amount;
    if (!amount) { state.intents.length = 0; state.charges.length = 0; state.payments.length = 0; }
    return { ...value, operationId, lines };
}

test('a paid Lifetime conversion proves local ownership and exact hosted or native invoice cash', async t => {
    for (const mode of ['hosted', 'native'] as const) await t.test(mode, async () => {
        const { db, stripe, input, memory } = await convertedLifetimeFixture(mode);
        const before = structuredClone(memory.user());
        const proof = await previewStripeSourceClearance(db, stripe, input, now);
        assert.ok(proof.sourceClearanceObserved, proof.blockers.join(', '));
        assert.equal(proof.lifetimeOwnership?.proof, 'invoice');
        assert.equal(proof.lifetimeOwnership?.amountMinor, 1000);
        assert.doesNotMatch(JSON.stringify(proof), /operation_fixture|in_fixture|pi_paid_fixture/);
        assert.deepEqual(structuredClone(memory.user()), before);
    });
});

test('invoice-based Lifetime clearance distinguishes zero cash and rejects incorrect source evidence', async t => {
    for (const mismatch of ['zero cash', 'missing operation', 'wrong subscription', 'wrong line', 'native mixed positive charge', 'wrong allocation', 'foreign mode', 'wallet deposit'] as const) {
        await t.test(mismatch, async () => {
            const { db, stripe, input, state, memory, lines } = await convertedLifetimeFixture(mismatch === 'native mixed positive charge' ? 'native' : 'hosted', mismatch === 'zero cash' ? 0 : 1000);
            let blocker = 'source_lifetime_payment_or_usage_contract_unverified';
            switch (mismatch) {
                case 'zero cash': blocker = 'source_lifetime_conversion_no_immutable_concession'; break;
                case 'missing operation': memory.collection('billing_operations').values = []; blocker = 'source_lifetime_conversion_ownership_unverified'; break;
                case 'wrong subscription': (state.invoices[0] as unknown as { metadata: { sourceSubscriptionId: string } }).metadata.sourceSubscriptionId = 'sub_other'; break;
                case 'wrong line': lines[0].metadata.originalPriceId = 'price_other'; break;
                case 'native mixed positive charge': lines[1].amount = 200; break;
                case 'wrong allocation': state.payments[0].payment.type = 'payment_record'; break;
                case 'foreign mode': Object.assign(state.payments[0], { livemode: true }); break;
                case 'wallet deposit':
                    memory.collection('billing_prepaid_topups').values.push({ _id: 'wallet_record', authSubject: 'elsewhere', customerId: customer, paymentIntentId: 'pi_paid_fixture' });
                    blocker = 'source_lifetime_conversion_payment_is_wallet_principal';
                    break;
            }
            const proof = await previewStripeSourceClearance(db, stripe, input, now);
            assert.equal(proof.sourceClearanceObserved, false);
            assert.ok(proof.blockers.includes(blocker), proof.blockers.join(', '));
        });
    }
});

test('an independently proven direct Lifetime purchase and ended usage-only contract produce a read-only source clearance', async () => {
    const { db, memory, stripe, input } = await lifetimeFixture();
    const before = structuredClone(memory.user());
    const proof = await previewStripeSourceClearance(db, stripe, input, now);
    assert.equal(proof.sourceClearanceObserved, true);
    assert.deepEqual(proof.blockers, []);
    assert.equal(proof.lifetimeOwnership?.proof, 'checkout');
    assert.equal(proof.lifetimeOwnership?.amountMinor, 1000);
    assert.equal(proof.migrationAllowed, false);
    assert.doesNotMatch(JSON.stringify(proof), /cs_lifetime_fixture|pi_paid_fixture|cus_fixture|sub_fixture/);
    assert.deepEqual(structuredClone(memory.user()), before);

    const terms = await publishFixtureOffer(db);
    await assert.rejects(authorizeStripeMigration(db, stripe, {
        ...input, destinationMerchantAccount: dodoScope.merchantAccount, planKey: terms.planKey, catalogVersion: terms.catalogVersion,
    }), /original Stripe contract must be definitively ended/);
    assert.deepEqual(structuredClone(memory.user()), before);
});

for (const mismatch of ['usage still collecting', 'extra licensed item', 'wrong generation', 'foreign checkout', 'unpaid checkout', 'reversed charge', 'open schedule'] as const) {
    test(`Lifetime clearance fails closed on ${mismatch}`, async () => {
        const { db, input, stripe, state, entries } = await lifetimeFixture();
        if (mismatch === 'usage still collecting') state.subscriptions[0].status = 'active';
        if (mismatch === 'extra licensed item') entries.push({ price: { id: 'price_licensed', currency: 'usd',
            recurring: { usage_type: 'licensed', interval: 'month', interval_count: 1, meter: '' } } });
        if (mismatch === 'wrong generation') Object.assign(state.subscriptions[0], {
            metadata: { authSubject: input.subject, lifetimeCheckoutSessionId: 'cs_lifetime_fixture', billingGeneration: '3' },
        });
        if (mismatch === 'foreign checkout') state.lifetimeCheckout!.customer = 'cus_other';
        if (mismatch === 'unpaid checkout') state.lifetimeCheckout!.payment_status = 'no_payment_required';
        if (mismatch === 'reversed charge') state.charges[0].amount_refunded = 1;
        if (mismatch === 'open schedule') state.schedules.push({ id: 'sched_usage', status: 'active' });
        const proof = await previewStripeSourceClearance(db, stripe, input, now);
        assert.equal(proof.sourceClearanceObserved, false);
        assert.ok(proof.blockers.includes(mismatch === 'open schedule' ? 'source_subscription_schedule_still_open'
            : 'source_lifetime_payment_or_usage_contract_unverified'));
    });
}

test('Lifetime source cannot clear before the end of even an archived usage window', async () => {
    const { db, input, stripe } = await lifetimeFixture(memory => {
        memory.collection('billing_financial_archive').values.push({ _id: 'period_lifetime', authSubject: memory.user().authSubject, kind: 'period',
            data: { id: 'period_lifetime', start, end: new Date(end.getTime() + 86_400_000), consumedSeconds: 200, storagePeakBytes: 100 } });
    });
    const proof = await previewStripeSourceClearance(db, stripe, input, now);
    assert.equal(proof.sourceClearanceObserved, false);
    assert.ok(proof.blockers.includes('source_lifetime_usage_boundary_not_reached'));
});

const dodoScope: ProviderScope = { provider: 'dodo', merchantAccount: 'fixture-business', environment: 'test' };
async function lifetimeDestination(db: Awaited<ReturnType<typeof fixture>>['db'], subject: string, recordedOwner = subject) {
    const customerId = 'cus_dodo_lifetime';
    const draft = prepareOfferPublication({ offers: [{ key: 'lifetime', name: 'Fixture permanent plan', description: '', features: [], interval: 'lifetime',
        amountMinor: 1500, storageBytes: 0, weightedSeconds: 0, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
    }], bindings: [{ key: 'lifetime', productId: 'prod-lifetime-fixture' }] }, dodoScope);
    const publication = await publishOfferCatalog(db, draft, null, 'synthetic-approval', async () => {});
    const destination = { destinationMerchantAccount: dodoScope.merchantAccount, destinationCustomerId: customerId, catalogVersion: publication.offers[0].catalogVersion };
    const calls: string[] = [];
    const adapter = createDodoAdapter({ merchantAccount: dodoScope.merchantAccount, environment: 'test', brandId: 'lifetime-brand-fixture',
        apiKey: 'fixture-key', webhookSecret: Buffer.from('lifetime test only').toString('base64'), appOrigin: 'https://app.example.test',
    }, { fetch: async (url, init) => {
        calls.push(`${init?.method} ${String(url)}`);
        assert.equal(init?.method, 'GET');
        if (String(url).endsWith(`/customers/${customerId}`)) return Response.json({ customer_id: customerId, blocked_at: null,
            business_id: dodoScope.merchantAccount, metadata: { callery_lifetime_owner: migrationEvidenceKey('account', recordedOwner) } });
        assert.ok(String(url).endsWith('/products/prod-lifetime-fixture'));
        return Response.json({ product_id: 'prod-lifetime-fixture', business_id: dodoScope.merchantAccount, brand_id: 'lifetime-brand-fixture',
            is_recurring: false, credit_entitlements: [], price: { type: 'one_time_price', currency: 'USD', price: 1500, pay_what_you_want: false } });
    } });
    const runtime = { adapter, scope: dodoScope, publication, collectionEnabled: true, collectionStatus: 'ready' as const, planChangesEnabled: false, portalEnabled: false };
    return { runtime, destination, calls };
}

test('Lifetime handoff verifies ownership and refuses an existing customer claim from a different account', async () => {
    const { db, memory, stripe, input } = await lifetimeFixture();
    const bad = await lifetimeDestination(db, input.subject, 'different-source');
    const before = structuredClone(memory.user());
    await assert.rejects(applyStripeLifetimeMigration(db, stripe, bad.runtime, { ...input, ...bad.destination }, () => now), /reviewed Lifetime owner/);
    assert.equal(memory.collection('billing_lifetime_migration_customers').values.length, 0);
    assert.deepEqual(structuredClone(memory.user()), before);
    const exact = await lifetimeDestination(db, input.subject);
    memory.collection('billing_deleted_accounts').values.push({ _id: 'other-erased-owner', authSubject: 'other-owner',
        localBilling: { customer: externalReference(dodoScope, 'customer', exact.destination.destinationCustomerId) } });
    await assert.rejects(applyStripeLifetimeMigration(db, stripe, exact.runtime, { ...input, ...exact.destination }, () => now), /belongs to a different account/);
    assert.deepEqual(structuredClone(memory.user()), before);
});

test('a stale or reversed Lifetime source cannot claim a Dodo customer', async () => {
    const { db, memory, stripe, state, input } = await lifetimeFixture();
    const { runtime, destination } = await lifetimeDestination(db, input.subject);
    state.charges[0].amount_refunded = 1;
    await assert.rejects(applyStripeLifetimeMigration(db, stripe, runtime, { ...input, ...destination }, () => now), /source_lifetime_payment_or_usage_contract_unverified/);
    assert.equal(memory.collection('billing_lifetime_migration_customers').values.length, 0);
    assert.equal(memory.user().billingMigration, undefined);
    assert.equal(memory.user().localBilling, undefined);
});

test('no-charge Lifetime activation atomically preserves the original purchase and ledger across replay', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { MongoClient } = await import('mongodb');
    const { randomUUID } = await import('node:crypto');
    const { input, memory, stripe } = await lifetimeFixture(value => {
        value.user().lifetimeUsageSetup!.subscriptionParams = { customer, items: [], default_payment_method: 'synthetic-legacy-method' };
    });
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_lifetime_handoff_${randomUUID().replaceAll('-', '')}`);
    try {
        for (const name of ['users', 'billing_catalog_versions'] as const) await db.collection(name).insertMany(memory.collection(name).values);
        const baseline = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in baseline);
        const review = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: end });
        const before = await db.collection('users').findOne({ authSubject: input.subject });
        const { runtime, calls, destination } = await lifetimeDestination(db, input.subject);
        const request = { ...input, reviewId: review.id, ...destination };
        const applied = await applyStripeLifetimeMigration(db, stripe, runtime, request, () => now);
        assert.equal((await applyStripeLifetimeMigration(db, stripe, { ...runtime, collectionEnabled: false, collectionStatus: 'paused' }, request, () => now)).authorizationId,
            applied.authorizationId);
        assert.equal(applied.destinationPayment, undefined);
        assert.equal(applied.sourceLifetimePayment.amountMinor, 1000);
        assert.equal(applied.sourceLifetimePayment.chargeId, 'ch_fixture');
        assert.deepEqual(applied.retiredStripe.lifetimePurchase, before?.lifetimePurchase);
        assert.doesNotMatch(JSON.stringify(applied), /synthetic-legacy-method/);
        const after = await db.collection('users').findOne({ authSubject: input.subject });
        assert.equal(after?.localBilling.source, 'lifetime');
        assert.equal(after?.localBilling.customer.id, destination.destinationCustomerId);
        assert.equal(after?.localBilling.initialPayment.id, before?.lifetimePurchase.paymentIntentId);
        assert.deepEqual(after?.localBilling.allowance, { storageBytes: 0, transcriptionSeconds: 0 });
        assert.equal(after?.localBilling.subscription, undefined);
        assert.equal(after?.lifetimePurchase, undefined);
        assert.equal(after?.stripeSubscriptionId, undefined);
        assert.deepEqual(after?.billingAccount, before?.billingAccount);
        assert.equal(after?.storageUsed, before?.storageUsed);
        assert.equal(after?.transcriptionUsed, before?.transcriptionUsed);
        assert.equal(await db.collection('billing_lifetime_migration_customers').countDocuments(), 1);
        assert.equal(await db.collection('billing_provider_purchases').countDocuments(), 0);
        assert.equal(calls.length, 2);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('Mongo hands off the paid Lifetime conversion once and retains original Stripe credit and refund ownership', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { input, memory, stripe, state, operationId } = await convertedLifetimeFixture();
    const client = await MongoClient.connect(process.env.VOSIFT_TEST_MONGODB_URI!);
    const db = client.db(`vt_lifetime_conversion_${randomUUID().replaceAll('-', '')}`);
    try {
        for (const name of ['users', 'billing_catalog_versions', 'billing_operations']) await db.collection(name).insertMany(memory.collection(name).values);
        const baseline = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in baseline);
        const review = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: end });
        const { runtime, destination, calls } = await lifetimeDestination(db, input.subject);
        const request = { ...input, ...destination, reviewId: review.id };
        const users = db.collection<User>('users'), before = await users.findOne({ authSubject: input.subject });
        const applied = await applyStripeLifetimeMigration(db, stripe, runtime, request, () => now);
        assert.equal((await applyStripeLifetimeMigration(db, stripe, runtime, request, () => now)).authorizationId, applied.authorizationId);
        assert.equal(applied.destinationPayment, undefined);
        assert.deepEqual(applied.sourceLifetimePayment.invoice, { id: invoice, conversionOperationId: operationId });
        assert.equal(applied.sourceLifetimePayment.payment.id, 'pi_paid_fixture');
        assert.deepEqual(applied.retiredStripe.lifetimePurchase, before?.lifetimePurchase);
        const migrated = await users.findOne({ authSubject: input.subject });
        assert.equal(migrated?.localBilling?.initialPayment.id, applied.sourceLifetimePayment.payment.id);
        assert.equal(migrated?.localBilling?.subscription, undefined);
        assert.deepEqual(migrated?.billingAccount, before?.billingAccount);
        assert.equal(await db.collection('billing_provider_purchases').countDocuments(), 0);
        assert.equal(calls.length, 2);

        const originalInvoice = state.invoices[0];
        const ownedNote = { id: 'cn_source', invoice, customer, livemode: false, currency: 'usd', status: 'issued', pre_payment_amount: 0, post_payment_amount: 125 };
        let failChargeRead = false;
        const reversalClient = { ...stripe, invoices: { retrieve: async () => originalInvoice }, creditNotes: { list: async () => ({ data: [ownedNote], has_more: false }) },
            charges: { retrieve: async () => {
                if (failChargeRead) throw new Error('fixture read unavailable');
                return { ...state.charges[0], customer, livemode: false };
            } },
            refunds: { list: async () => ({ has_more: false, data: state.refunds }) }, disputes: { list: async () => ({ has_more: false, data: [] }) },
        } as unknown as Stripe;
        const send = async (id: string, type: Stripe.Event.Type, object: Document) => {
            const event = { id, type, livemode: false, created: +now / 1_000, data: { object } } as unknown as Stripe.Event;
            assert.ok(await retainRetiredStripeDelivery(db, reversalClient, event));
        };
        await send('evt_unrelated_note', 'credit_note.created', { object: 'credit_note', id: 'cn_other', invoice: 'in_other', customer });
        assert.equal((await users.findOne({ authSubject: input.subject }))?.billingAccount?.retiredLifetimeReview, undefined);
        Object.assign(originalInvoice, { post_payment_credit_notes_amount: 125 });
        failChargeRead = true;
        await assert.rejects(send('evt_note_issued', 'credit_note.created', { object: 'credit_note', ...ownedNote }), /fixture read unavailable/);
        assert.equal((await users.findOne({ authSubject: input.subject }))?.billingAccount?.retiredLifetimeReview?.reason, 'unverified');
        failChargeRead = false;
        await send('evt_note_issued', 'credit_note.created', { object: 'credit_note', ...ownedNote });
        assert.equal((await users.findOne({ authSubject: input.subject }))?.billingAccount?.retiredLifetimeReview?.reason, 'credited');
        ownedNote.status = 'void';
        Object.assign(originalInvoice, { post_payment_credit_notes_amount: 0 });
        await send('evt_note_void', 'credit_note.voided', { object: 'credit_note', ...ownedNote });
        assert.equal((await users.findOne({ authSubject: input.subject }))?.billingAccount?.retiredLifetimeReview, undefined);
        assert.deepEqual(await recheckRetiredStripeReversalEvents(db, reversalClient, 'test', new Date(Date.now() + 16 * 60_000)), { checked: 1, failed: 0 });
        assert.equal(await db.collection(RETIRED_STRIPE_EVENTS).countDocuments({ resourceId: ownedNote.id, reviewState: 'reconciled' }), 2);

        state.charges[0].amount_refunded = 250;
        state.refunds.push({ id: 're_original', status: 'succeeded', charge: state.charges[0].id,
            payment_intent: 'pi_paid_fixture', currency: 'usd', amount: 250 } as typeof state.refunds[number]);
        await send('evt_refund', 'charge.refunded', { object: 'charge', id: state.charges[0].id, customer });
        const after = await users.findOne({ authSubject: input.subject });
        assert.equal(after?.billingAccount?.retiredLifetimeReview?.reason, 'refunded');
        assert.equal(after?.billingAccount?.prepaidFundedMicros, before?.billingAccount?.prepaidFundedMicros);
        assert.deepEqual(after?.localBilling, migrated?.localBilling);
        assert.deepEqual(after?.billingEntitlement, migrated?.billingEntitlement);
    } finally { await db.dropDatabase(); await client.close(); }
});

async function publishFixtureOffer(db: Awaited<ReturnType<typeof fixture>>['db']) {
    const draft = prepareOfferPublication({ offers: [{ key: 'plan-fixture', name: 'Fixture paid plan', description: '', features: [], interval: 'month',
        amountMinor: 1200, storageBytes: 1000, weightedSeconds: 500, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
    }], bindings: [{ key: 'plan-fixture', productId: 'prod-fixture' }] }, dodoScope);
    const publication = await publishOfferCatalog(db, draft, null, 'synthetic-approval', async () => {});
    return findPublishedOffer(publication, 'plan-fixture', publication.offers[0].catalogVersion);
}

async function handoffFixture() {
    const lastDay = Math.floor(Date.now() / 1000) * 1000 - 86_400_000;
    const period = { start: new Date(lastDay - 31 * 86_400_000), end: new Date(lastDay) };
    const source = await fixture(memory => {
        memory.user().billingRecovery = { startedAt: new Date(), purgeAt: new Date(Date.now() + 30 * 86_400_000), warnings: [0] };
        memory.user().pendingCheckout = { attemptId: 'expired-checkout-fixture', phase: 'expired', planKey: 'legacy-plan', priceId: 'price_fixture',
            sessionId: 'legacy-session-fixture', params: { customer_email: 'private-fixture@example.test', success_url: 'https://example.test/private-fixture' },
            createdAt: period.start, expiresAt: period.end, url: 'https://example.test/private-fixture' };
    }, period);
    const terms = await publishFixtureOffer(source.db);
    return { ...source, ...stripeFixture(period), terms, period,
        authorizationInput: { ...source.input, destinationMerchantAccount: dodoScope.merchantAccount, planKey: terms.planKey, catalogVersion: terms.catalogVersion } };
}

async function verifiedFixturePurchase(value: Pick<Awaited<ReturnType<typeof handoffFixture>>, 'memory' | 'db' | 'terms'>,
    operationId = 'purchase-fixture', initiatedAt?: Date): Promise<Extract<VerifiedProviderPurchase, { purpose: 'subscription' }>> {
    const { memory, db, terms } = value;
    const subject = memory.user().authSubject;
    const received = await withBillingLease(db, subject, (user, owner) => loadAuthorizedMigrationCheckout(db, user, owner, terms, initiatedAt));
    assert.ok(received);
    return { operationId, subject, receiptId: 'provider-purchase:fixture', purpose: 'subscription', scope: dodoScope,
        customer: externalReference(dodoScope, 'customer', 'dodo-fixture-customer'), offer: terms.offer, offerVersion: terms.catalogVersion,
        subscription: externalReference(dodoScope, 'subscription', 'dodo-fixture-subscription'), payment: externalReference(dodoScope, 'payment', 'dodo-fixture-payment'),
        price: terms.price, terms: { ...terms, migration: received }, periodStart: new Date(Date.now() - 1000),
        periodEnd: new Date(Date.now() + 31 * 86_400_000), cancelAtPeriodEnd: false };
}

test('approved checkout requires fresh independent clearance and verified payment before atomically archiving Stripe', async () => {
    const value = await handoffFixture();
    const { db, stripe, memory, terms, authorizationInput } = value;
    const original = structuredClone(memory.user());
    const approved = await authorizeStripeMigration(db, stripe, authorizationInput);
    assert.equal(approved.state, 'authorized');
    assert.equal((await authorizeStripeMigration(db, stripe, authorizationInput)).authorizationId, approved.authorizationId);
    assert.equal(memory.user().localBilling, undefined);
    assert.equal(memory.user().billingEntitlement?.reference, original.billingEntitlement?.reference);
    assert.equal(memory.user().stripeCustomerId, customer);
    assert.ok(memory.user().billingRecovery);
    await assert.rejects(withBillingLease(db, original.authSubject, (user, owner) => loadAuthorizedMigrationCheckout(db, user, owner, {
        ...terms, price: { ...terms.price, amountMinor: terms.price.amountMinor + 100 },
    })), /migration needs a new review/);
    const purchase = await verifiedFixturePurchase(value);
    await assert.rejects(applyPurchasedBilling({ ...purchase, terms }, db), /migration needs a new review/);
    await applyPurchasedBilling(purchase, db);
    await applyPurchasedBilling(purchase, db);
    const settled = memory.user();
    assert.equal(settled.localBilling?.contractId, purchase.operationId);
    assert.equal(settled.localBilling?.initialPayment.id, purchase.payment.id);
    assert.equal(settled.stripeCustomerId, undefined);
    assert.equal(settled.billingRecovery, undefined);
    assert.deepEqual(settled.billingAccount, original.billingAccount);
    assert.equal(settled.billingMigration?.state, 'applied');
    if (settled.billingMigration?.state !== 'applied') throw new Error('The test needs an applied migration');
    assert.equal(settled.billingMigration.retiredStripe.stripeCustomerId, customer);
    assert.equal(settled.billingMigration.retiredStripe.stripeSubscriptionId, contract);
    assert.equal(settled.billingMigration.retiredStripe.pendingCheckout?.sessionId, 'legacy-session-fixture');
    assert.equal(settled.pendingCheckout, undefined);
    assert.doesNotMatch(JSON.stringify(settled.billingMigration), /private-fixture/);
    assert.deepEqual(settled.billingMigration.retiredStripe.billingPaidBasePeriod, original.billingPaidBasePeriod);
    assert.deepEqual(settled.billingMigration.sourceScope, { provider: 'stripe', merchantAccount: merchant, environment: 'test' });
    await assert.rejects(applyPurchasedBilling({ ...purchase, operationId: 'other-purchase' }, db), /different billing contract/);
});

test('an unresolved source or a changed local snapshot cannot authorize a destination purchase or activate an existing one', async () => {
    const value = await handoffFixture();
    const { db, stripe, state, memory, authorizationInput } = value;
    state.intents.push({ id: 'unsettled-fixture', status: 'processing' });
    await assert.rejects(authorizeStripeMigration(db, stripe, authorizationInput), /source_payment_or_checkout_still_open/);
    assert.equal(memory.user().billingProviderSelection, undefined);
    state.intents.pop();
    await authorizeStripeMigration(db, stripe, authorizationInput);
    const purchase = await verifiedFixturePurchase(value);
    await memory.collection('usage_events').insertOne({ _id: 'late-source-meter-fixture', authSubject: purchase.subject, state: 'accepted', value: 1 });
    await assert.rejects(applyPurchasedBilling(purchase, db), /migration needs a new review/);
    assert.equal(memory.user().localBilling, undefined);
    assert.equal(memory.user().stripeCustomerId, customer);
    const closure = memory.collection('billing_local_contract_closures').values[0];
    assert.deepEqual(closure?.subscription, purchase.subscription);
    assert.deepEqual(closure?.customer, purchase.customer);
});

test('live authorization rejects an absent accepted destination before provider reads', async t => {
    const { db, memory, stripe, state, authorizationInput } = await handoffFixture();
    const previous = process.env.DODO_PAYMENTS_API_KEY;
    delete process.env.DODO_PAYMENTS_API_KEY;
    t.after(() => { if (previous !== undefined) process.env.DODO_PAYMENTS_API_KEY = previous; });
    await assert.rejects(authorizeStripeMigration(db, stripe, { ...authorizationInput, environment: 'live' }), /accepted Dodo collection runtime/);
    assert.equal(state.requests, 0);
    assert.equal(memory.user().billingMigration, undefined);
});

test('Mongo applies the reviewed destination entitlement and retires operational Stripe authority in one update', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { MongoClient } = await import('mongodb');
    const { randomUUID } = await import('node:crypto');
    const value = await handoffFixture();
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_handoff_${randomUUID().replaceAll('-', '')}`);
    try {
        for (const name of ['users', 'billing_offer_pointers', 'billing_offer_publications'] as const) {
            await db.collection(name).insertMany(value.memory.collection(name).values);
        }
        const source = await readStripeMigrationBaseline(db, value.input.subject);
        assert.ok('checkpointId' in source);
        const review = await prepareStripeMigration(db, { subject: value.input.subject, expectedCheckpointId: source.checkpointId, proposedCutoverAt: value.period.end });
        await authorizeStripeMigration(db, value.stripe, { ...value.authorizationInput, reviewId: review.id });
        const purchase = await verifiedFixturePurchase({ ...value, db });
        await applyPurchasedBilling(purchase, db);
        await applyPurchasedBilling(purchase, db);
        const stored = await db.collection('users').findOne({ authSubject: value.input.subject });
        assert.equal(stored?.localBilling?.contractId, purchase.operationId);
        assert.equal(stored?.stripeCustomerId, undefined);
        assert.equal(stored?.billingMigration?.retiredStripe?.stripeCustomerId, customer);
        assert.equal(stored?.billingAccount?.prepaidSpentMicros, 0);
        assert.equal(await db.collection('billing_migration_staging').countDocuments(), 1);
    } finally { await db.dropDatabase(); await client.close(); }
});


test('a confirmed purchase initiated within its authorization window can settle after that window ends', async () => {
    const value = await handoffFixture();
    const { db, memory, stripe, authorizationInput, terms } = value;
    const authorizedAt = new Date(Date.now() - 31 * 60_000);
    const initiatedAt = new Date(authorizedAt.getTime() + 5 * 60_000);
    await authorizeStripeMigration(db, stripe, authorizationInput, () => authorizedAt);
    await assert.rejects(withBillingLease(db, memory.user().authSubject, (user, owner) => loadAuthorizedMigrationCheckout(db, user, owner, terms)), /new review/);
    const alreadyStarted = await verifiedFixturePurchase(value, 'purchase-before-expiry', initiatedAt);
    await applyPurchasedBilling(alreadyStarted, db);
    assert.equal(memory.user().localBilling?.contractId, alreadyStarted.operationId);
});


const originalGrant = 'credgr_original_fixture', replacementGrant = 'credgr_replacement_fixture';
const storedLot = 'stripe-credit-grant:credgr_original_fixture', topupId = 'original-topup-fixture';
const transferId = 'completed-grant-transfer-fixture';
const topupPayment = 'pi_topup_fixture', topupCharge = 'ch_topup_fixture';
const usageInvoice = 'in_meter_fixture';

async function positiveWalletFixture(replaced: boolean, period = { start, end }, cutoverAt = period.end) {
    const storedSpending = replaced ? 1_750_000 : 0;
    const value = await fixture(memory => {
        const user = memory.user(), account = user.billingAccount!;
        account.prepaidFundedMicros = 5_000_000;
        account.prepaidSpentMicros = storedSpending;
        account.fundingLots.proven = { id: storedLot, reference: originalGrant, source: 'stripe', kind: 'prepaid', amountMicros: 5_000_000,
            spentMicros: storedSpending, creditedMicros: 0, costMicros: 0, reservedCostMicros: 0, createdAt: period.start };
        memory.collection('billing_prepaid_topups').values.push({ _id: topupId, authSubject: user.authSubject, state: 'complete', customerId: customer,
            paymentIntentId: topupPayment, creditGrantId: originalGrant, amountMinor: 500, currency: 'usd' });
        if (replaced) {
            memory.collection('billing_grant_transfers').values.push({ _id: transferId, authSubject: user.authSubject, customerId: customer, generation: 0,
                originalLotId: storedLot, originalGrantId: originalGrant, fromGrantId: originalGrant, replacementGrantId: replacementGrant,
                sourceAmountMinor: 500, replacementAmountMinor: 400, expiryRequestedAt: period.start, expiredAt: period.start, state: 'ready' });
            account.invoiceReconciliations = {
                original: { invoiceId: usageInvoice, lineId: 'il_original_meter_fixture', grantDebitsMinor: 100, deltaMicros: 0, at: period.end },
                replacement: { invoiceId: usageInvoice, lineId: 'il_replacement_meter_fixture', grantDebitsMinor: 75, deltaMicros: 0, at: period.end },
            };
        }
    }, period, cutoverAt);
    const { stripe, state } = stripeFixture(period);
    const processed = period.start.valueOf() / 1000, retirement = period.end.valueOf() / 1000;
    const owner = value.input.subject;
    state.intents.push({ id: topupPayment, status: 'succeeded', latest_charge: topupCharge, amount_received: 500, amount: 500, currency: 'usd', created: processed,
        metadata: { purpose: 'usage_topup', topupAttemptId: topupId, authSubject: owner } });
    state.charges.push({ ...state.charges[0], id: topupCharge, payment_intent: topupPayment, amount: 500, amount_captured: 500 });
    const amount = (value: number) => ({ monetary: { currency: 'usd', value } });
    const grant = (id: string, issued: number, data: Record<string, unknown>, metadata: Record<string, string>) => state.grants.push({
        id, category: 'paid', amount: amount(issued), created: processed, metadata: { authSubject: owner, ...metadata }, ...data,
    });
    function moves(id: string, issued: number, retired: number, retirementKind: 'voided' | 'expired', debit?: { line: string; value: number }) {
        const grant = state.grants.find(row => row.id === id)!;
        const begins = Number(grant.created), ends = Number(grant.expires_at ?? grant.voided_at);
        const row = { credit_grant: id, created: begins, effective_at: begins, livemode: false };
        state.grantTransactions.set(id, [
            { ...row, id: `${id}-issuance`, type: 'credit', credit: { type: 'credits_granted', amount: amount(issued) }, debit: null },
            ...(debit ? [{ ...row, id: `${id}-usage`, type: 'debit', credit: null,
                debit: { type: 'credits_applied', amount: amount(debit.value), credits_applied: { invoice: usageInvoice, invoice_line_item: debit.line } } }] : []),
            { ...row, id: `${id}-retirement`, type: 'debit', created: ends, effective_at: ends, credit: null,
                debit: { type: `credits_${retirementKind}`, amount: amount(retired) } },
        ]);
    }
    state.grantAvailableMinor = 0; state.grantLedgerMinor = 0;
    grant(originalGrant, 500, replaced ? { expires_at: retirement - 86400 } : { voided_at: retirement }, { topupAttemptId: topupId, paymentIntentId: topupPayment });
    if (replaced) {
        moves(originalGrant, 500, 400, 'expired', { line: 'il_original_meter_fixture', value: 100 });
        grant(replacementGrant, 400, { expires_at: retirement, created: retirement - 86400 }, { usageGrantTransferId: transferId, originalGrantId: originalGrant, fromGrantId: originalGrant });
        moves(replacementGrant, 400, 325, 'expired', { line: 'il_replacement_meter_fixture', value: 75 });
        state.invoices.push({ ...state.invoices[0], id: usageInvoice, amount_due: 0, amount_paid: 0 });
        state.usageLineAmounts.set(usageInvoice, [{ id: 'il_original_meter_fixture', amount: 100 }, { id: 'il_replacement_meter_fixture', amount: 75 }]);
    } else moves(originalGrant, 500, 500, 'voided');
    const terminal = replaced ? replacementGrant : originalGrant;
    function setLeafRetirement(at?: Date) {
        const last = state.grants.find(row => row.id === terminal)!;
        delete last.expires_at;
        delete last.voided_at;
        if (at) last.expires_at = at.getTime() / 1000;
        moves(terminal, replaced ? 400 : 500, replaced ? 325 : 500, 'expired', replaced ? { line: 'il_replacement_meter_fixture', value: 75 } : undefined);
        if (!at) state.grantTransactions.get(terminal)!.pop();
        state.individualGrantBalances.set(terminal, at ? { available: 0, ledger: 0 } : { available: replaced ? 325 : 500, ledger: replaced ? 325 : 500 });
    }
    return { ...value, stripe, state, terminal, setLeafRetirement };
}

test('the no-charge Lifetime handoff uses the same verified positive wallet after scoped retirement', async () => {
    const armedAt = new Date(end.getTime() + 1_000), retiredAt = new Date(end.getTime() + 2_000), cutoverAt = new Date(end.getTime() + 3_000);
    const wallet = await positiveWalletFixture(false, { start, end }, cutoverAt);
    const { db, memory, stripe, input, state } = await lifetimeFixture(value => {
        value.user().billingAccount = structuredClone(wallet.memory.user().billingAccount);
        value.collection('billing_prepaid_topups').values.push(...wallet.memory.collection('billing_prepaid_topups').values);
    }, { start, end }, cutoverAt);
    state.grants = wallet.state.grants;
    state.grantTransactions = wallet.state.grantTransactions;
    state.individualGrantBalances = wallet.state.individualGrantBalances;
    state.intents.push(wallet.state.intents[1]);
    state.charges.push(wallet.state.charges[1]);
    wallet.setLeafRetirement();
    const before = structuredClone(memory.user().billingAccount);
    const { runtime, destination } = await lifetimeDestination(db, input.subject);
    await assert.rejects(applyStripeLifetimeMigration(db, stripe, runtime, { ...input, ...destination }, () => now), /source_remote_grants_still_eligible/);
    const approval = await armStripeWalletRetirement(db, stripe, input, () => armedAt);
    wallet.setLeafRetirement(retiredAt);
    const applied = await applyStripeLifetimeMigration(db, stripe, runtime, { ...input, ...destination }, () => now);
    assert.equal(applied.walletRetirementReviewId, approval.reviewId);
    assert.equal(applied.destinationPayment, undefined);
    assert.deepEqual(memory.user().billingAccount, before);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
    assert.equal(memory.collection('billing_prepaid_topups').values.length, 1);
});

for (const replaced of [false, true]) test(`positive wallet preview proves captured principal and exact final debits ${replaced ? 'across replacements' : 'for a direct grant'}`, async () => {
    const { db, input, memory, stripe } = await positiveWalletFixture(replaced);
    const unchanged = structuredClone(memory.user().billingAccount);
    const proof = await previewStripeSourceClearance(db, stripe, input, now);
    assert.deepEqual(proof.walletCarryover, { verifiedCashPrincipalMicros: 5_000_000, settledMeterDebitsMicros: replaced ? 1_750_000 : 0,
        provenOpeningMicros: replaced ? 3_250_000 : 5_000_000, purchaseCount: 1, grantCount: replaced ? 2 : 1 });
    assert.equal(proof.sourceClearanceObserved, false, 'Retirement still needs coordination with the source rail before activation');
    assert.deepEqual(proof.blockers, ['source_wallet_retirement_requires_migration_fence']);
    assert.deepEqual(memory.user().billingAccount, unchanged);
});

for (const mismatch of ['cash capture', 'receipt linkage', 'not retired', 'ledger credit', 'invoiced debit', 'reissued principal'] as const) {
    test(`wallet transfer proof refuses unresolved ${mismatch}`, async () => {
        const { db, input, stripe, state } = await positiveWalletFixture(true);
        if (mismatch === 'cash capture') state.charges[1].amount_captured--;
        if (mismatch === 'receipt linkage') state.intents[1].metadata!.topupAttemptId = 'a-different-topup';
        if (mismatch === 'not retired') delete state.grants[1].expires_at;
        if (mismatch === 'ledger credit') state.grantLedgerMinor = 325;
        if (mismatch === 'invoiced debit') state.usageLineAmounts.get(usageInvoice)![0].amount--;
        if (mismatch === 'reissued principal') state.grants[1].amount = { monetary: { currency: 'usd', value: 399 } };
        const proof = await previewStripeSourceClearance(db, stripe, input, now);
        assert.equal(proof.sourceClearanceObserved, false);
        assert.equal(proof.walletCarryover, undefined);
        assert.ok(proof.blockers.includes('source_grant_retirement_and_credit_allocation_need_settlement_proof'));
    });
}

test('a captured top-up missing its local fulfillment cannot clear a supposedly empty wallet', async () => {
    const { db, input } = await fixture();
    const { stripe, state } = stripeFixture();
    state.intents.push({ id: 'pi_delayed_topup_fixture', status: 'succeeded', metadata: { purpose: 'usage_topup' } });
    assert.ok((await previewStripeSourceClearance(db, stripe, input, now)).blockers.includes('source_unreconciled_topup_payment'));
});

test('standalone Mongo review retains the full positive-wallet evidence without counting replacement grants', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { MongoClient } = await import('mongodb');
    const { randomUUID } = await import('node:crypto');
    const { input, stripe, memory } = await positiveWalletFixture(true);
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_wallet_proof_${randomUUID().replaceAll('-', '')}`);
    try {
        for (const name of ['users', 'billing_prepaid_topups', 'billing_grant_transfers'] as const) {
            await db.collection(name).insertMany(memory.collection(name).values);
        }
        const baseline = await readStripeMigrationBaseline(db, input.subject);
        assert.ok('checkpointId' in baseline);
        const review = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: end });
        const before = await db.collection('users').findOne({ authSubject: input.subject });
        const preview = await previewStripeSourceClearance(db, stripe, { ...input, reviewId: review.id }, now);
        assert.equal(preview.walletCarryover?.provenOpeningMicros, 3_250_000);
        assert.equal(preview.walletCarryover?.purchaseCount, 1);
        assert.equal(preview.walletCarryover?.grantCount, 2);
        assert.deepEqual(await db.collection('users').findOne({ authSubject: input.subject }), before);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('a positive wallet must still be entirely spendable on Stripe when retirement is armed', async () => {
    const armAt = new Date(end.getTime() + 1_000), cutover = new Date(end.getTime() + 10_000);
    const value = await positiveWalletFixture(false, { start, end }, cutover);
    const { db, stripe, state, input, memory, terminal, setLeafRetirement } = value;
    await assert.rejects(armStripeWalletRetirement(db, stripe, input, () => armAt), /retirement_and_credit_allocation_need_settlement_proof/);
    setLeafRetirement();
    state.individualGrantBalances.set(terminal, { available: 499, ledger: 500 });
    await assert.rejects(armStripeWalletRetirement(db, stripe, input, () => armAt), /retirement_and_credit_allocation_need_settlement_proof/);
    state.individualGrantBalances.set(terminal, { available: 500, ledger: 500 });
    await assert.rejects(armStripeWalletRetirement(db, stripe, { ...input, merchantAccount: 'acct_wrong' }, () => armAt), /source_merchant_mismatch/);
    assert.equal(memory.user().billingMigrationWalletRetirement, undefined);
    const armed = await armStripeWalletRetirement(db, stripe, input, () => armAt);
    setLeafRetirement(end);
    const retroactive = await previewStripeSourceClearance(db, stripe, input, now);
    assert.ok(retroactive.blockers.includes('source_wallet_retirement_requires_migration_fence'));
    assert.equal(retroactive.sourceClearanceObserved, false);
    assert.deepEqual(await armStripeWalletRetirement(db, stripe, input, () => now), armed);
});

test('a later cutover can reuse the exact scoped retirement proof after the original boundary is missed', async () => {
    const armAt = new Date(end.getTime() + 1_000), cutoverAt = new Date(end.getTime() + 10_000);
    const value = await positiveWalletFixture(false, { start, end }, cutoverAt);
    const { db, stripe, input, setLeafRetirement } = value;
    setLeafRetirement();
    const approved = await armStripeWalletRetirement(db, stripe, input, () => armAt);
    setLeafRetirement(new Date(cutoverAt.getTime() + 1_000));
    assert.equal((await previewStripeSourceClearance(db, stripe, input, now)).sourceClearanceObserved, false);
    const next = await prepareStripeMigration(db, { subject: input.subject, expectedCheckpointId: approved.sourceCheckpointId,
        proposedCutoverAt: new Date(cutoverAt.getTime() + 2_000) });
    const result = await previewStripeSourceClearance(db, stripe, { ...input, reviewId: next.id }, now);
    assert.equal(result.sourceClearanceObserved, true);
    assert.equal(result.walletRetirementReviewId, approved.reviewId);
});

// This small synthetic database is quiescent at the checkpoint. A real concurrent
// deployment needs its approved backup procedure and a consistent snapshot.
async function backupCutover(db: Db, filename: string) {
    const collections = await Promise.all((await db.listCollections({ type: 'collection' }).toArray()).map(async ({ name }) => {
        const collection = db.collection(name);
        const [documents, sourceIndexes] = await Promise.all([collection.find({}).toArray(), collection.indexes()]);
        const indexes = sourceIndexes.filter(index => index.name !== '_id_').map(({ key, name, unique, sparse, partialFilterExpression, expireAfterSeconds }) => ({
            key, name, ...(unique ? { unique } : {}), ...(sparse ? { sparse } : {}),
            ...(partialFilterExpression ? { partialFilterExpression } : {}),
            ...(expireAfterSeconds === undefined ? {} : { expireAfterSeconds }),
        }));
        return { name, documents, indexes };
    }));
    await writeFile(filename, BSON.serialize({ collections }));
}

async function restoreCutover(db: Db, filename: string) {
    const { collections } = BSON.deserialize(await readFile(filename)) as {
        collections: { name: string; documents: Document[]; indexes: IndexDescription[] }[];
    };
    for (const { name, documents, indexes } of collections) {
        const collection = await db.createCollection(name);
        if (documents.length) await collection.insertMany(documents);
        if (indexes.length) await collection.createIndexes(indexes);
    }
}

function monthsAfter(date: Date, months: number) {
    const next = new Date(date);
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(date.getUTCDate(), lastDay));
    return next;
}

function dodoCutoverFixture(
    terms: Awaited<ReturnType<typeof publishFixtureOffer>>, operationId: string, serviceStart: Date, now: () => Date,
) {
    const brandId = 'cutover-brand-fixture', customerId = 'dodo-cutover-customer', subscriptionId = 'dodo-cutover-subscription';
    const checkoutId = 'dodo-cutover-checkout', initialId = 'dodo-cutover-payment', renewalId = 'dodo-cutover-renewal';
    const secret = Buffer.from('synthetic cutover signatures only');
    const initialEnd = monthsAfter(serviceStart, 1), renewalEnd = monthsAfter(serviceStart, 2);
    const metadata = { callery_operation_id: operationId, callery_purpose: 'subscription' };
    const mutations: string[] = [];
    const adapter = createDodoAdapter({
        merchantAccount: dodoScope.merchantAccount, environment: 'test', brandId, apiKey: 'fixture-key',
        webhookSecret: secret.toString('base64'), appOrigin: 'https://app.example.test',
    }, {
        now: () => now().getTime(),
        fetch: async (url, init) => {
            const request = new URL(String(url));
            assert.equal(request.origin, 'https://test.dodopayments.com');
            const path = request.pathname;
            if (init?.method === 'POST' && path === '/checkouts') {
                mutations.push(path);
                const checkoutRequest = JSON.parse(String(init.body));
                assert.deepEqual(checkoutRequest.metadata, metadata);
                assert.deepEqual(checkoutRequest.product_cart, [{ product_id: terms.offer.id, quantity: 1 }]);
                return Response.json({ session_id: checkoutId, checkout_url: `https://test.checkout.dodopayments.com/session/${checkoutId}` });
            }
            assert.equal(init?.method, 'GET');
            if (path === `/products/${terms.offer.id}`) {
                return Response.json({ product_id: terms.offer.id, business_id: dodoScope.merchantAccount, brand_id: brandId, is_recurring: true,
                    credit_entitlements: [], price: { type: 'recurring_price', currency: 'USD', price: terms.price.amountMinor,
                        payment_frequency_count: 1, payment_frequency_interval: 'Month', subscription_period_count: 12, subscription_period_interval: 'Month' } });
            }
            if (path === `/checkouts/${checkoutId}`) return Response.json({ id: checkoutId, payment_id: initialId, payment_status: 'succeeded' });
            if (path === `/subscriptions/${subscriptionId}`) {
                return Response.json({ subscription_id: subscriptionId, brand_id: brandId, customer: { customer_id: customerId },
                    product_id: terms.offer.id, on_demand: false, status: 'active', cancel_at_next_billing_date: false,
                    next_billing_date: (now() < initialEnd ? initialEnd : renewalEnd).toISOString(), has_payment_method: true, metadata: {},
                    payment_frequency_count: 1, payment_frequency_interval: 'Month' });
            }
            assert.ok(path === `/payments/${initialId}` || path === `/payments/${renewalId}`, `Unexpected fixture request: ${path}`);
            const initial = path === `/payments/${initialId}`;
            return Response.json({ payment_id: initial ? initialId : renewalId, business_id: dodoScope.merchantAccount, brand_id: brandId,
                customer: { customer_id: customerId }, currency: 'USD', total_amount: terms.price.amountMinor, tax: 0, status: 'succeeded',
                ...(initial ? { checkout_session_id: checkoutId, metadata } : { metadata: {} }),
                subscription_id: subscriptionId, subscription_ids: [subscriptionId], is_multi_subscription: false, includes_usage: false,
                is_update_payment_method: false, charge_type: initial ? 'new' : 'renewal', refunds: [], disputes: [],
                service_periods: [{ subscription_id: subscriptionId, starts_at: (initial ? serviceStart : initialEnd).toISOString(),
                    ends_at: (initial ? initialEnd : renewalEnd).toISOString() }] });
        },
    });
    function delivery(eventId: string, kind: 'initial' | 'renewal') {
        const initial = kind === 'initial';
        const timestamp = String(Math.floor(now().getTime() / 1000));
        const body = Buffer.from(JSON.stringify({ business_id: dodoScope.merchantAccount, type: 'payment.succeeded',
            timestamp: (initial ? serviceStart : initialEnd).toISOString(), data: { brand_id: brandId, payment_id: initial ? initialId : renewalId } }));
        const signature = createHmac('sha256', secret).update(`${eventId}.${timestamp}.`).update(body).digest('base64');
        return { body, headers: new Headers({ 'webhook-id': eventId, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` }) };
    }
    return { adapter, delivery, mutations, initialEnd, renewalEnd, initialPayment: externalReference(dodoScope, 'payment', initialId),
        renewalPayment: externalReference(dodoScope, 'payment', renewalId) };
}

test('interrupted Stripe to Dodo cutover restores the settled wallet and resumes payment and renewal once', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const epoch = Math.floor(Date.now() / 1_000) * 1_000;
    const period = { start: new Date(epoch - 2 * 86_400_000), end: new Date(epoch - 3_600_000) };
    const armAt = new Date(epoch - 240_000), freezeAt = new Date(epoch - 180_000), cutoverAt = new Date(epoch - 120_000);
    const value = await positiveWalletFixture(true, period, cutoverAt);
    const { memory, stripe, state, terminal, setLeafRetirement } = value;
    setLeafRetirement();
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const fixtureId = randomUUID().replaceAll('-', '');
    const db = client.db(`vt_cutover_${fixtureId}`);
    const restored = client.db(`vt_restore_${fixtureId}`);
    const temporary = await mkdtemp(join(tmpdir(), 'callery-test-cutover-'));
    const filename = join(temporary, 'cutover.bson');
    const sweeps = db.collection('billing_migration_wallet_retirement_events');
    try {
        for (const name of ['users', 'billing_prepaid_topups', 'billing_grant_transfers'] as const) await db.collection(name).insertMany(memory.collection(name).values);
        const users = db.collection<User>('users'), subject = value.input.subject;
        const before = await users.findOne({ authSubject: subject });
        const baseline = await readStripeMigrationBaseline(db, subject);
        assert.ok('checkpointId' in baseline);
        const reviewed = await prepareStripeMigration(db, { subject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: cutoverAt });
        const input = { ...value.input, reviewId: reviewed.id };
        const armed = await armStripeWalletRetirement(db, stripe, input, () => armAt);
        assert.deepEqual(armed.grants, [{ id: terminal, openingMinor: 325 }]);
        assert.equal(armed.openingMicros, 3_250_000);
        assert.deepEqual((await users.findOne({ authSubject: subject }))?.billingAccount, before?.billingAccount);

        const liveGrant = await previewStripeSourceClearance(db, stripe, input);
        assert.ok(liveGrant.blockers.includes('source_remote_grants_still_eligible'));
        assert.equal(liveGrant.sourceClearanceObserved, false);

        setLeafRetirement(freezeAt);
        state.merchant = 'acct_wrong';
        await assert.rejects(syncUsageCreditGrant(terminal, { db, stripe }), /Billing is updating/);
        assert.equal(await sweeps.countDocuments(), 0);
        state.merchant = merchant;
        await syncUsageCreditGrant(terminal, { db, stripe });
        await syncUsageCreditGrant(terminal, { db, stripe });
        assert.equal(await sweeps.countDocuments(), 1);
        assert.equal((await sweeps.findOne())?.openingMinor, 325);
        assert.equal((await db.collection<PrepaidTopup>('billing_prepaid_topups').findOne({ _id: topupId }))?.state, 'complete');

        const terms = await publishFixtureOffer(db);
        let time = new Date(epoch - 61_000);
        const clock = () => time;
        const approved = await authorizeStripeMigration(db, stripe, {
            ...input, destinationMerchantAccount: dodoScope.merchantAccount, planKey: terms.planKey, catalogVersion: terms.catalogVersion,
        }, clock);
        assert.equal(approved.walletRetirementReviewId, reviewed.id);
        time = new Date(epoch - 60_000);
        const operationId = 'cutover-checkout-fixture';
        const { adapter, delivery, mutations, initialEnd, renewalEnd, initialPayment, renewalPayment } = dodoCutoverFixture(terms, operationId, time, clock);
        const checkout = await withBillingLease(db, subject, async (user, owner) => {
            const migration = await loadAuthorizedMigrationCheckout(db, user, owner, terms, time);
            assert.ok(migration);
            const requested = { subject, offerVersion: terms.catalogVersion, terms: { ...terms, migration }, request: {
                operationId, purpose: 'subscription' as const, offer: terms.offer, price: terms.price, interval: 'month' as const,
                customer: { email: user.email }, returnUrl: 'https://app.example.test/settings', cancelUrl: 'https://app.example.test/settings',
            } };
            assert.equal((await startProviderPurchase(requested, { db, adapter, now: clock })).status, 'checkout_ready');
            return requested;
        });

        const deliver = (database: Db, id: string, kind: 'initial' | 'renewal') => acceptProviderEvent(delivery(id, kind), { db: database, adapter, now: clock });
        const reconcile = (database: Db, interrupt?: () => Promise<never>) => processProviderEvents({
            db: database, resolveAdapter: () => adapter, scope: dodoScope, now: clock,
            reconcile: async (event, scoped) => {
                assert.ok(event.resource?.kind === 'payment');
                const ref = externalReference(scoped.scope, 'payment', event.resource.id);
                const payment = await scoped.retrievePayment(ref);
                if (payment.kind === 'renewal') {
                    await applyLocalPaymentChange(database, scoped, payment, providerPurchaseReceiptId(ref, 'wallet_topup'), clock());
                } else {
                    await reconcileProviderPaymentSnapshot(payment, { db: database, adapter: scoped, now: clock,
                        fulfill: async proof => {
                            await applyPurchasedBilling(proof, database);
                            if (interrupt) await interrupt();
                        },
                    });
                }
            },
        }, 1);
        const inbox = 'billing_provider_event_inbox', claims = 'billing_provider_payment_claims';
        await deliver(db, 'initial-delivery-fixture', 'initial');
        assert.equal((await reconcile(db, async () => {
            // Copy after the economic state committed, before either worker could acknowledge it.
            await backupCutover(db, filename);
            throw new Error('Simulated worker interruption');
        })).retried, 1);
        await restoreCutover(restored, filename);
        const restoredUsers = restored.collection<User>('users');
        const after = await restoredUsers.findOne({ authSubject: subject });
        assert.equal(after?.localBilling?.contractId, operationId);
        assert.deepEqual(after?.localBilling?.initialPayment, initialPayment);
        assert.equal(after?.billingMigration?.state, 'applied');
        assert.deepEqual(after.billingMigration.retiredStripe.billingPaidBasePeriod, before?.billingPaidBasePeriod);
        assert.deepEqual(after.billingMigration.destinationPayment, initialPayment);
        assert.equal(after?.billingMigration?.walletRetirementReviewId, reviewed.id);
        assert.deepEqual(after?.billingAccount, before?.billingAccount);
        assert.equal(after?.stripeCustomerId, undefined);
        assert.ok(after);
        assert.equal(getPrepaidState(after).availableMicros, 3_250_000);
        const unfinishedEvent = await restored.collection(inbox).findOne();
        const unfinishedClaim = await restored.collection(claims).findOne();
        assert.equal(unfinishedEvent?.status, 'processing');
        assert.equal(unfinishedClaim?.purchaseId, operationId);
        assert.equal(unfinishedClaim?.fulfilledAt, undefined);
        assert.ok(unfinishedEvent?.lease.until instanceof Date && unfinishedClaim?.lease.until instanceof Date);
        assert.equal((await reconcile(restored)).processed, 0);
        time = new Date(Math.max(unfinishedEvent.lease.until.getTime(), unfinishedClaim.lease.until.getTime()) + 1);
        await deliver(restored, 'initial-delivery-fixture', 'initial');
        assert.equal((await reconcile(restored)).processed, 1);
        assert.equal((await getProviderPurchaseStatus(subject, operationId, restored))?.status, 'paid');
        assert.equal((await startProviderPurchase(checkout, { db: restored, adapter, now: clock })).status, 'paid');
        assert.equal(await restored.collection(inbox).countDocuments({ status: 'processed' }), 1);
        assert.equal(await restored.collection(claims).countDocuments({ fulfilledAt: { $type: 'date' } }), 1);
        assert.equal(await restored.collection('billing_provider_purchases').countDocuments(), 1);
        assert.deepEqual((await restoredUsers.findOne({ authSubject: subject }))?.billingAccount, before?.billingAccount);

        time = new Date(initialEnd.getTime() + 1);
        await deliver(restored, 'renewal-delivery-fixture', 'renewal');
        assert.equal((await reconcile(restored)).processed, 1);
        const audioId = 'included-fixture', model = { provider: 'fixture', model: 'fixture' };
        const periodId = await mutateBillingAccount(subject, (ledger, user) => {
            const usagePeriod = openLocalBillingPeriod(ledger, user, time);
            reserveLocalAudio(ledger, usagePeriod, { id: audioId, consumedSeconds: 15, acceptedAt: time, allowOverage: false,
                executionPolicy: { version: 1, id: audioId, parentReceiptId: audioId, fundingSource: 'customer', ...model,
                    aiModels: { summary: model, transliteration: model, embedding: model }, transcriptEnvelope: defaultTranscriptEnvelope(15),
                    promptVersion: 'fixture', maximumAttempts: 2, acceptedAt: time.toISOString() } });
            const settled = settleLocalAudio(ledger, audioId, usagePeriod.id);
            assert.equal(settled.chargedMicros, 0);
            return usagePeriod.id;
        }, restored);
        // Another delivery for the same provider payment must not reopen the paid window.
        await deliver(restored, 'renewal-duplicate-fixture', 'renewal');
        assert.equal((await reconcile(restored)).processed, 1);
        const renewed = await restoredUsers.findOne({ authSubject: subject });
        assert.ok(renewed);
        assert.deepEqual(renewed.localBilling?.paidThrough, { start: initialEnd, end: renewalEnd, payment: renewalPayment });
        assert.deepEqual(Object.keys(renewed.billingAccount?.localUsage?.periods ?? {}), [periodId]);
        assert.equal(renewed.billingAccount?.localUsage?.periods[periodId]?.includedSeconds, 15);
        assert.deepEqual(getPrepaidState(renewed), getPrepaidState(after));
        assert.equal(await restored.collection('billing_prepaid_topups').countDocuments(), 1);
        assert.equal(await restored.collection('billing_migration_wallet_retirement_events').countDocuments(), 1);
        assert.deepEqual(mutations, ['/checkouts']);
    } finally {
        try { await Promise.all([db.dropDatabase(), restored.dropDatabase(), rm(temporary, { recursive: true, force: true })]); }
        finally { await client.close(); }
    }
});
