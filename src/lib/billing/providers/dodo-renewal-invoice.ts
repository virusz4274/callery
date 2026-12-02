import 'server-only';
import { z } from 'zod';
import type { MeteredRenewalTarget, PaymentSnapshot, RenewalRecoveryTarget } from './contract';

const ID = z.string().min(1).max(200).regex(/^[\w-]+$/);
const Timestamp = z.iso.datetime({ offset: true });
const Minor = z.number().int().nonnegative().max(2_147_483_647);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const RenewalLine = z.object({
    kind: z.string(), product_id: ID.nullish(), subscription_id: ID.nullish(), period_start: Timestamp.nullish(),
    period_end: Timestamp.nullish(), quantity: Minor, unit_amount: Minor, tax_inclusive: z.boolean(),
});

export const DodoRenewalInvoice = z.object({
    invoice_id: ID, business_id: ID, customer: z.object({ customer_id: ID }), subscription_ids: z.array(ID), status: z.string(),
    billing_mode: z.string(), collection_method: z.string(), currency: Currency, credits: z.number().int(),
    discount_ids: z.array(ID), amount_due: Minor, amount_paid: Minor, amount_refunded: Minor, total_amount: Minor, tax: Minor,
    lines: z.array(RenewalLine),
    payments: z.array(z.object({ payment_id: ID, amount: Minor, status: z.string().nullish() })),
});

// Invoice detail excludes reversed or late-refunded collections from amount_paid.
// The payment itself must supply the exact renewal reason and service period.
// https://docs.dodopayments.com/api-reference/invoices/get-invoice.md
export const DodoPaidRenewalInvoice = DodoRenewalInvoice.extend({
    finalized_at: Timestamp, tags: z.array(z.string()), refund_ids: z.array(ID),
    frequency: z.object({ type: z.string(), interval: z.string(), count: Minor }),
    lines: z.array(RenewalLine.extend({ addon_id: ID.nullish(), tax: Minor, amount: Minor })),
});

export const DodoMeteredRenewalInvoice = DodoPaidRenewalInvoice.extend({
    collection_method: DodoPaidRenewalInvoice.shape.collection_method.nullish(),
});

export const DodoZeroCashRenewalInvoice = DodoPaidRenewalInvoice.extend({
    created_at: Timestamp, finalized_at: Timestamp.nullable(), retry_count: Minor,
    payments: DodoRenewalInvoice.shape.payments.nullable(),
    frequency: DodoPaidRenewalInvoice.shape.frequency.partial({ interval: true, count: true }),
    lines: DodoPaidRenewalInvoice.shape.lines.nullable(), collection_method: z.string().nullable(),
});

export const DodoRenewalDiscount = z.object({
    discount_id: ID, business_id: ID, restricted_to: z.array(ID),
    type: z.string(), amount: Minor, currency_options: z.array(z.unknown()),
    customer_eligibility: z.string(), created_at: Timestamp, starts_at: Timestamp.nullish(), expires_at: Timestamp.nullish(),
});

type ZeroCashInvoice = z.infer<typeof DodoZeroCashRenewalInvoice>;

export function matchesDodoZeroCashRenewal(invoice: ZeroCashInvoice, id: string, target: RenewalRecoveryTarget) {
    const [line] = invoice.lines ?? [];
    return invoice.invoice_id === id && invoice.business_id === target.customer.merchantAccount && invoice.customer.customer_id === target.customer.id
        && invoice.billing_mode === 'normal' && invoice.collection_method === 'auto_charge'
        && invoice.subscription_ids.length === 1 && invoice.subscription_ids[0] === target.subscription.id
        && invoice.frequency.type === 'recurring' && invoice.frequency.count === 1
        && invoice.frequency.interval === (target.interval === 'month' ? 'Month' : 'Year')
        && line && invoice.lines?.length === 1 && line.kind === 'subscription' && line.addon_id == null && line.quantity === 1 && !line.tax_inclusive
        && line.subscription_id === target.subscription.id && line.product_id === target.offer.id
        && Date.parse(line.period_start ?? '') === Date.parse(target.startsAt) && Date.parse(line.period_end ?? '') === Date.parse(target.endsAt)
        && line.unit_amount === target.principal.amountMinor && invoice.tax === line.tax
        && invoice.currency === 'USD' && target.principal.currency.toUpperCase() === 'USD';
}

export function dodoZeroCashCoverage(invoice: ZeroCashInvoice, target: RenewalRecoveryTarget) {
    const line = invoice.lines?.[0];
    if (!line) return;
    if (invoice.discount_ids.length === 0 && line.amount === target.principal.amountMinor
        && invoice.total_amount === line.amount + invoice.tax && invoice.credits === -invoice.total_amount) {
        return { kind: 'provider_credit' as const, amountMinor: invoice.total_amount };
    }
    if (invoice.discount_ids.length === 1 && invoice.total_amount === 0 && invoice.tax === 0 && invoice.credits === 0
        && (line.amount === 0 || line.amount === target.principal.amountMinor)) {
        return { kind: 'discount' as const, discountId: invoice.discount_ids[0], amountMinor: target.principal.amountMinor };
    }
}

export function verifiesDodoFullRenewalDiscount(discount: z.infer<typeof DodoRenewalDiscount>, id: string,
    target: RenewalRecoveryTarget, finalizedAt: string) {
    const finalized = Date.parse(finalizedAt);
    return discount.discount_id === id && discount.business_id === target.customer.merchantAccount
        && (discount.restricted_to.length === 0 || discount.restricted_to.includes(target.offer.id))
        && discount.type === 'percentage' && discount.amount === 10_000 && discount.currency_options.length === 0
        && ['any', 'existing'].includes(discount.customer_eligibility) && Date.parse(discount.created_at) <= finalized
        && (!discount.starts_at || Date.parse(discount.starts_at) <= finalized)
        && (!discount.expires_at || Date.parse(discount.expires_at) > finalized);
}

const AppliedDiscounts = z.array(z.object({ discount_id: ID, business_id: ID, restricted_to: z.array(ID) })).min(1);

export function isDodoPaidDiscountedRenewalInvoice(
    invoice: z.infer<typeof DodoPaidRenewalInvoice>, target: RenewalRecoveryTarget, payment: PaymentSnapshot, rawDiscounts: unknown,
) {
    const [line] = invoice.lines;
    const discounts = AppliedDiscounts.safeParse(rawDiscounts);
    if (!discounts.success || discounts.data.some(discount => discount.business_id !== target.customer.merchantAccount
        || (discount.restricted_to.length > 0 && !discount.restricted_to.includes(target.offer.id)))) return false;
    const applied = new Set(discounts.data.map(discount => discount.discount_id));
    const succeeded = invoice.payments.filter(attempt => attempt.status === 'succeeded');
    return invoice.invoice_id === payment.invoiceReference && invoice.business_id === target.customer.merchantAccount
        && invoice.customer.customer_id === target.customer.id
        && invoice.status === 'paid' && invoice.billing_mode === 'normal' && invoice.collection_method === 'auto_charge'
        && invoice.subscription_ids.length === 1 && invoice.subscription_ids[0] === target.subscription.id
        && invoice.frequency.type === 'recurring' && invoice.frequency.count === 1
        && invoice.frequency.interval === (target.interval === 'month' ? 'Month' : 'Year')
        && invoice.lines.length === 1 && line.kind === 'subscription' && line.addon_id == null && line.quantity === 1 && !line.tax_inclusive
        && line.subscription_id === target.subscription.id && line.product_id === target.offer.id
        && Date.parse(line.period_start ?? '') === Date.parse(target.startsAt) && Date.parse(line.period_end ?? '') === Date.parse(target.endsAt)
        && line.unit_amount === target.principal.amountMinor && invoice.tax === line.tax
        && invoice.currency === target.principal.currency.toUpperCase() && invoice.currency === payment.total.currency
        && invoice.total_amount === payment.total.amountMinor && invoice.tax === payment.taxMinor
        && invoice.total_amount - invoice.tax === payment.netMinor && payment.netMinor >= 0 && payment.netMinor < target.principal.amountMinor
        && line.amount >= payment.netMinor && line.amount <= line.unit_amount
        && invoice.amount_paid === invoice.total_amount && invoice.amount_due === 0 && invoice.credits === 0
        && invoice.amount_refunded === 0 && invoice.tags.length === 0 && invoice.refund_ids.length === 0
        && applied.size === discounts.data.length && invoice.discount_ids.length === applied.size
        && new Set(invoice.discount_ids).size === applied.size && invoice.discount_ids.every(id => applied.has(id))
        && new Set(invoice.payments.map(attempt => attempt.payment_id)).size === invoice.payments.length
        && succeeded.length === 1 && succeeded[0].payment_id === payment.payment.id && succeeded[0].amount === invoice.amount_paid
        && invoice.payments.every(attempt => attempt.status === 'succeeded' || attempt.status === 'failed' || attempt.status === 'cancelled');
}

export function verifiesDodoMeteredRenewalInvoice(
    invoice: z.infer<typeof DodoMeteredRenewalInvoice>, target: MeteredRenewalTarget, payment: PaymentSnapshot, usageAmounts: number[],
) {
    const base = invoice.lines.filter(line => line.kind === 'subscription');
    const metered = invoice.lines.filter(line => line.kind === 'meter');
    const usageMinor = usageAmounts.reduce((total, amount) => total + amount, 0);
    if (invoice.invoice_id !== payment.invoiceReference || invoice.business_id !== target.customer.merchantAccount
        || invoice.customer.customer_id !== target.customer.id || invoice.status !== 'paid' || invoice.billing_mode !== 'normal'
        || (invoice.collection_method != null && invoice.collection_method !== 'auto_charge')
        || invoice.subscription_ids.length !== 1 || invoice.subscription_ids[0] !== target.subscription.id
        || invoice.frequency.type !== 'recurring' || invoice.frequency.count !== 1
        || invoice.frequency.interval !== (target.interval === 'month' ? 'Month' : 'Year')
        || invoice.currency !== 'USD' || invoice.currency !== payment.total.currency
        || invoice.total_amount !== payment.total.amountMinor || invoice.tax !== payment.taxMinor
        || invoice.total_amount - invoice.tax !== target.principal.amountMinor + usageMinor
        || invoice.amount_paid !== invoice.total_amount || invoice.amount_due || invoice.amount_refunded || invoice.credits
        || invoice.refund_ids.length || invoice.tags.length || invoice.discount_ids.length
        || base.length + metered.length !== invoice.lines.length || base.length > 1 || (base.length === 0 && target.principal.amountMinor !== 0)
        || invoice.lines.reduce((total, line) => total + line.tax, 0) !== invoice.tax
        || new Set(invoice.payments.map(attempt => attempt.payment_id)).size !== invoice.payments.length) return false;
    const [line] = base;
    if (line && (line.subscription_id !== target.subscription.id || line.product_id !== target.offer.id
        || line.quantity !== 1 || line.tax_inclusive || line.addon_id != null
        || Date.parse(line.period_start ?? '') !== Date.parse(target.startsAt) || Date.parse(line.period_end ?? '') !== Date.parse(target.endsAt)
        || line.unit_amount !== target.principal.amountMinor || line.amount !== line.unit_amount)) return false;
    if (metered.length > 2 || metered.some(line => line.quantity !== 1 || line.tax_inclusive || line.addon_id != null
        || (line.subscription_id != null && line.subscription_id !== target.subscription.id)
        || (line.product_id != null && line.product_id !== target.offer.id)
        || (line.period_start != null && Date.parse(line.period_start) !== Date.parse(target.usageStartsAt))
        || (line.period_end != null && Date.parse(line.period_end) !== Date.parse(target.usageEndsAt))
        || line.amount !== line.unit_amount)) return false;
    const paidAmounts = metered.map(line => line.amount).filter(Boolean).sort((a, b) => a - b);
    const verifiedAmounts = usageAmounts.filter(Boolean).sort((a, b) => a - b);
    const succeeded = invoice.payments.filter(attempt => attempt.status === 'succeeded');
    return paidAmounts.length === verifiedAmounts.length && paidAmounts.every((amount, index) => amount === verifiedAmounts[index])
        && succeeded.length === 1 && succeeded[0].payment_id === payment.payment.id && succeeded[0].amount === invoice.amount_paid
        && invoice.payments.every(attempt => ['succeeded', 'failed', 'cancelled'].includes(attempt.status ?? ''));
}
