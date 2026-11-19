import 'server-only';
import type Stripe from 'stripe';

type Change = { _id: string; customerId: string; subscriptionId: string };
type AcceptedChange = Change & { params: Stripe.SubscriptionUpdateParams };
type Schedule = { _id: string; revision: string; subscriptionId: string };
type HostedVoidReason = 'discard' | 'expiry' | 'customer' | 'source_usage';
type ScheduleReleaseReason = 'no_future_phases' | 'paid_upgrade' | 'closed_account';
type PlanChangeClient = Pick<Stripe, 'subscriptions' | 'invoices' | 'invoiceItems' | 'subscriptionSchedules'>;

export interface StripePlanChangeTransport {
    applyAcceptedSubscription(change: AcceptedChange): Promise<Stripe.Subscription>;
    applyPaidHostedBase(change: AcceptedChange, items: Stripe.SubscriptionUpdateParams.Item[]): Promise<Stripe.Subscription>;
    applyPaidHostedMeters(change: Change, items: Stripe.SubscriptionUpdateParams.Item[]): Promise<Stripe.Subscription>;
    createProrationInvoice(change: Change): Promise<Stripe.Invoice>;
    createHostedInvoice(change: Change, currency: string, planName: string): Promise<Stripe.Invoice>;
    addHostedInvoiceLine(change: Change, invoiceId: string, key: string, line: Omit<Stripe.InvoiceItemCreateParams, 'customer' | 'invoice'>): Promise<Stripe.InvoiceItem>;
    finalizeInvoice(change: Change, invoiceId: string, collection: 'hosted' | 'automatic'): Promise<Stripe.Invoice>;
    deleteHostedDraft(change: Change, invoiceId: string): Promise<Stripe.DeletedInvoice>;
    voidHostedInvoice(change: Change, invoiceId: string, reason: HostedVoidReason): Promise<Stripe.Invoice>;
    createSchedule(schedule: Schedule): Promise<Stripe.SubscriptionSchedule>;
    prepareSchedule(schedule: Schedule, scheduleId: string, params: Stripe.SubscriptionScheduleUpdateParams): Promise<Stripe.SubscriptionSchedule>;
    releaseSchedule(scheduleId: string, reason: ScheduleReleaseReason): Promise<Stripe.SubscriptionSchedule>;
}

const hostedVoidKey: Record<HostedVoidReason, string> = {
    discard: 'hosted-plan-discard', expiry: 'hosted-plan-expire', customer: 'hosted-plan-cancel', source_usage: 'source-usage-upgrade-cancel',
};

const scheduleReleaseKey: Record<ScheduleReleaseReason, string> = {
    no_future_phases: 'billing-schedule-release', paid_upgrade: 'paid-upgrade-release', closed_account: 'closed-account-schedule-release',
};

/** Preserve Stripe's archived payloads and request identities across retries and webhook recovery. */
export function stripeLegacyPlanChangeTransport(stripe: PlanChangeClient): StripePlanChangeTransport {
    return {
        applyAcceptedSubscription(change) {
            return stripe.subscriptions.update(change.subscriptionId, change.params, { idempotencyKey: `plan-change:${change._id}` });
        },
        applyPaidHostedBase(change, items) {
            return stripe.subscriptions.update(change.subscriptionId, { items, proration_behavior: 'none',
                billing_cycle_anchor: { type: 'unchanged' }, metadata: change.params.metadata }, { idempotencyKey: `hosted-plan-base:${change._id}` });
        },
        applyPaidHostedMeters(change, items) {
            return stripe.subscriptions.update(change.subscriptionId, { items, proration_behavior: 'create_prorations',
                billing_cycle_anchor: { type: 'unchanged' } }, { idempotencyKey: `hosted-plan-meters:${change._id}` });
        },
        createProrationInvoice(change) {
            return stripe.invoices.create({ customer: change.customerId, subscription: change.subscriptionId,
                pending_invoice_items_behavior: 'include', auto_advance: false, metadata: { billingOperationId: change._id } },
            { idempotencyKey: `plan-change-invoice:${change._id}` });
        },
        createHostedInvoice(change, currency, planName) {
            return stripe.invoices.create({ customer: change.customerId, currency, collection_method: 'send_invoice', days_until_due: 1,
                auto_advance: false, discounts: '', automatic_tax: { enabled: false }, pending_invoice_items_behavior: 'exclude',
                description: `Immediate change to ${planName}; your current plan continues until payment is confirmed.`,
                metadata: { billingOperationId: change._id, purpose: 'plan_change_payment', sourceSubscriptionId: change.subscriptionId } },
            { idempotencyKey: `hosted-plan-invoice:${change._id}` });
        },
        addHostedInvoiceLine(change, invoiceId, key, line) {
            return stripe.invoiceItems.create({ customer: change.customerId, invoice: invoiceId, ...line },
                { idempotencyKey: `hosted-plan-line:${change._id}:${key}` });
        },
        finalizeInvoice(change, invoiceId, collection) {
            const automatic = collection === 'automatic';
            return stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: automatic },
                { idempotencyKey: `${automatic ? 'plan-change-finalize' : 'hosted-plan-finalize'}:${change._id}` });
        },
        deleteHostedDraft(change, invoiceId) {
            return stripe.invoices.del(invoiceId, {}, { idempotencyKey: `${hostedVoidKey.discard}:${change._id}` });
        },
        voidHostedInvoice(change, invoiceId, reason) {
            return stripe.invoices.voidInvoice(invoiceId, {}, { idempotencyKey: `${hostedVoidKey[reason]}:${change._id}` });
        },
        createSchedule(schedule) {
            return stripe.subscriptionSchedules.create({ from_subscription: schedule.subscriptionId },
                { idempotencyKey: `billing-schedule-create:${schedule._id}:${schedule.revision}` });
        },
        prepareSchedule(schedule, scheduleId, params) {
            return stripe.subscriptionSchedules.update(scheduleId, params,
                { idempotencyKey: `billing-schedule-prepare:${schedule._id}:${schedule.revision}` });
        },
        releaseSchedule(scheduleId, reason) {
            return stripe.subscriptionSchedules.release(scheduleId, { preserve_cancel_date: reason === 'closed_account' },
                { idempotencyKey: `${scheduleReleaseKey[reason]}:${scheduleId}` });
        },
    };
}

export function planChangeTransport(runtime: { stripe: PlanChangeClient; planChangeTransport?: StripePlanChangeTransport }): StripePlanChangeTransport {
    return runtime.planChangeTransport ?? stripeLegacyPlanChangeTransport(runtime.stripe);
}
