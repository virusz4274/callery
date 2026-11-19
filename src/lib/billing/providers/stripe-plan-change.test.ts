import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { stripeLegacyPlanChangeTransport } from './stripe-plan-change';

const change = { _id: 'saved-change', customerId: 'cus_fixture', subscriptionId: 'sub_fixture' };
const invoiceId = 'in_fixture';
const scheduleId = 'sub_sched_fixture';

function fixture() {
    const calls: [string, ...unknown[]][] = [];
    const record = (method: string) => async (...args: unknown[]) => { calls.push([method, ...args]); };
    const client = {
        subscriptions: { update: record('subscriptions.update') },
        invoices: { create: record('invoices.create'), finalizeInvoice: record('invoices.finalize'),
            del: record('invoices.delete'), voidInvoice: record('invoices.void') },
        invoiceItems: { create: record('invoiceItems.create') },
        subscriptionSchedules: { create: record('schedules.create'), update: record('schedules.update'), release: record('schedules.release') },
    } as unknown as Pick<Stripe, 'subscriptions' | 'invoices' | 'invoiceItems' | 'subscriptionSchedules'>;
    return { calls, transport: stripeLegacyPlanChangeTransport(client) };
}

test('accepted native changes preserve the frozen request and historical proration invoice restart identities', async () => {
    const { calls, transport } = fixture();
    const params: Stripe.SubscriptionUpdateParams = { payment_behavior: 'error_if_incomplete', proration_date: 123,
        items: [{ id: 'si_base', price: 'price_next', quantity: 1 }], metadata: { billingOperationId: change._id } };
    await transport.applyAcceptedSubscription({ ...change, params });
    await transport.createProrationInvoice(change);
    await transport.finalizeInvoice(change, invoiceId, 'automatic');
    assert.equal(calls[0][2], params);
    assert.deepEqual(calls, [
        ['subscriptions.update', change.subscriptionId, params, { idempotencyKey: 'plan-change:saved-change' }],
        ['invoices.create', { customer: change.customerId, subscription: change.subscriptionId, pending_invoice_items_behavior: 'include',
            auto_advance: false, metadata: { billingOperationId: change._id } }, { idempotencyKey: 'plan-change-invoice:saved-change' }],
        ['invoices.finalize', invoiceId, { auto_advance: true }, { idempotencyKey: 'plan-change-finalize:saved-change' }],
    ]);
});

test('hosted payment remains isolated from pending usage, with separate keys for lines and paid updates', async () => {
    const { calls, transport } = fixture();
    const metadata = { billingOperationId: change._id };
    const items = [{ id: 'si_base', price: 'price_next' }];
    const line = { amount: 500, currency: 'usd', discountable: false, description: 'Frozen term' };
    await transport.createHostedInvoice(change, 'usd', 'Pro');
    await transport.addHostedInvoiceLine(change, invoiceId, 'base-line', line);
    await transport.finalizeInvoice(change, invoiceId, 'hosted');
    await transport.applyPaidHostedBase({ ...change, params: { metadata } }, items);
    await transport.applyPaidHostedMeters(change, [{ id: 'si_meter', price: 'price_new_meter' }]);
    assert.deepEqual(calls, [
        ['invoices.create', { customer: change.customerId, currency: 'usd', collection_method: 'send_invoice', days_until_due: 1,
            auto_advance: false, discounts: '', automatic_tax: { enabled: false }, pending_invoice_items_behavior: 'exclude',
            description: 'Immediate change to Pro; your current plan continues until payment is confirmed.',
            metadata: { ...metadata, purpose: 'plan_change_payment', sourceSubscriptionId: change.subscriptionId } },
        { idempotencyKey: 'hosted-plan-invoice:saved-change' }],
        ['invoiceItems.create', { customer: change.customerId, invoice: invoiceId, ...line }, { idempotencyKey: 'hosted-plan-line:saved-change:base-line' }],
        ['invoices.finalize', invoiceId, { auto_advance: false }, { idempotencyKey: 'hosted-plan-finalize:saved-change' }],
        ['subscriptions.update', change.subscriptionId, { items, metadata, proration_behavior: 'none', billing_cycle_anchor: { type: 'unchanged' } },
            { idempotencyKey: 'hosted-plan-base:saved-change' }],
        ['subscriptions.update', change.subscriptionId, { items: [{ id: 'si_meter', price: 'price_new_meter' }],
            proration_behavior: 'create_prorations', billing_cycle_anchor: { type: 'unchanged' } },
        { idempotencyKey: 'hosted-plan-meters:saved-change' }],
    ]);
});

test('cancellation and schedule operations preserve their existing compensation keys and cancellation intent', async () => {
    const { calls, transport } = fixture();
    const schedule = { _id: 'owned-schedule', revision: 'saved-revision', subscriptionId: change.subscriptionId };
    const params = { end_behavior: 'release', proration_behavior: 'none', phases: [] } as const;
    await transport.deleteHostedDraft(change, invoiceId);
    for (const reason of ['discard', 'expiry', 'customer', 'source_usage'] as const) await transport.voidHostedInvoice(change, invoiceId, reason);
    await transport.createSchedule(schedule);
    await transport.prepareSchedule(schedule, scheduleId, { ...params, phases: [] });
    for (const reason of ['no_future_phases', 'paid_upgrade', 'closed_account'] as const) await transport.releaseSchedule(scheduleId, reason);
    assert.deepEqual(calls, [
        ['invoices.delete', invoiceId, {}, { idempotencyKey: 'hosted-plan-discard:saved-change' }],
        ['invoices.void', invoiceId, {}, { idempotencyKey: 'hosted-plan-discard:saved-change' }],
        ['invoices.void', invoiceId, {}, { idempotencyKey: 'hosted-plan-expire:saved-change' }],
        ['invoices.void', invoiceId, {}, { idempotencyKey: 'hosted-plan-cancel:saved-change' }],
        ['invoices.void', invoiceId, {}, { idempotencyKey: 'source-usage-upgrade-cancel:saved-change' }],
        ['schedules.create', { from_subscription: change.subscriptionId }, { idempotencyKey: 'billing-schedule-create:owned-schedule:saved-revision' }],
        ['schedules.update', scheduleId, params, { idempotencyKey: 'billing-schedule-prepare:owned-schedule:saved-revision' }],
        ['schedules.release', scheduleId, { preserve_cancel_date: false }, { idempotencyKey: `billing-schedule-release:${scheduleId}` }],
        ['schedules.release', scheduleId, { preserve_cancel_date: false }, { idempotencyKey: `paid-upgrade-release:${scheduleId}` }],
        ['schedules.release', scheduleId, { preserve_cancel_date: true }, { idempotencyKey: `closed-account-schedule-release:${scheduleId}` }],
    ]);
});
