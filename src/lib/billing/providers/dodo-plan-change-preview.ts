import { z } from 'zod';
import { PaymentProviderError, type ImmediatePlanChangePreviewRequest } from './contract';

const Minor = z.number().int().nonnegative();
const Timestamp = z.iso.datetime({ offset: true });

export const DodoPlanChangePreview = z.object({
    immediate_charge: z.object({
        effective_at: Timestamp,
        summary: z.object({
            currency: z.literal('USD'), customer_credits: z.literal(0), customer_credits_currency: z.literal('USD'),
            total_amount: Minor.positive(), tax: Minor,
        }),
    }),
    new_plan: z.object({
        subscription_id: z.string(), brand_id: z.string(), customer: z.object({ customer_id: z.string() }), product_id: z.string(),
        currency: z.literal('USD'), next_billing_date: Timestamp, previous_billing_date: Timestamp,
        recurring_pre_tax_amount: Minor.positive(), payment_frequency_interval: z.enum(['Month', 'Year']),
        payment_frequency_count: z.literal(1), quantity: z.literal(1), billing_mode: z.literal('normal'),
        status: z.literal('active'), on_demand: z.literal(false), tax_inclusive: z.literal(false),
        cancel_at_next_billing_date: z.literal(false), trial_period_days: z.literal(0),
        addons: z.array(z.never()).length(0), meters: z.array(z.never()).length(0),
        credit_entitlement_cart: z.array(z.never()).length(0),
        meter_credit_entitlement_cart: z.array(z.never()).length(0),
        discount_id: z.null().optional(),
        discount_cycles_remaining: z.null().optional(),
        discounts: z.array(z.never()).length(0).nullish(),
    }),
});

export function normalizeDodoPlanChangePreview(response: z.infer<typeof DodoPlanChangePreview>, input: ImmediatePlanChangePreviewRequest, brandId: string) {
    const { new_plan: target, immediate_charge: charge } = response;
    const { summary } = charge;
    const start = Date.parse(input.paidPeriod.startsAt), end = Date.parse(input.paidPeriod.endsAt);
    const effective = Date.parse(charge.effective_at);
    if (target.subscription_id !== input.subscription.id || target.customer.customer_id !== input.customer.id
        || target.product_id !== input.targetOffer.id || target.brand_id !== brandId
        || target.recurring_pre_tax_amount !== input.targetPrice.amountMinor || input.targetPrice.currency !== target.currency
        || target.payment_frequency_interval !== (input.interval === 'month' ? 'Month' : 'Year')
        || Date.parse(target.previous_billing_date) !== start || Date.parse(target.next_billing_date) !== end
        || effective < start || effective >= end || summary.total_amount <= summary.tax) {
        throw new PaymentProviderError('invalid_response', 'Dodo Payments did not return a positive upgrade preview for the current paid period.');
    }
    return { due: { currency: summary.currency, amountMinor: summary.total_amount }, taxMinor: summary.tax, effectiveAt: charge.effective_at };
}
