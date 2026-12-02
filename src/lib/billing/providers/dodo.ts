import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { RENEWAL_SCHEDULE_MARGIN_MS } from '../renewal-boundary';
import {
    assertProviderReference, externalReference, NATIVE_USAGE_EVENT_NAMES, PaymentProviderError, type CheckoutRequest, type ExternalReference, type OperationCorrelation,
    type PaymentProviderAdapter, type PaymentReversal, type PaymentSnapshot, type PaymentStatus, type ProviderScope, type SubscriptionSnapshot,
    type PostpaidOffer,
    type FullRefundRequest, type MeteredRenewalTarget, type MeteredSubscriptionTarget, type PartialRefundTarget, type RenewalRecoveryTarget, type UsageMeters, type VerifyWebhookRequest,
} from './contract';
import { DodoPlanChangePreview, normalizeDodoPlanChangePreview } from './dodo-plan-change-preview';
import {
    DodoMeteredRenewalInvoice, DodoPaidRenewalInvoice, DodoRenewalDiscount, DodoRenewalInvoice, DodoZeroCashRenewalInvoice, dodoZeroCashCoverage,
    isDodoPaidDiscountedRenewalInvoice, matchesDodoZeroCashRenewal, verifiesDodoFullRenewalDiscount, verifiesDodoMeteredRenewalInvoice,
} from './dodo-renewal-invoice';
import { createDodoUpgradeInvoiceCapability, DodoUpgradeDraftMissing } from './dodo-upgrade-invoice';
import { DodoMeterDefinition, DodoUsageEvent, DodoUsageHistory, dodoMeteredUsage, matchesDodoMeterPrices, sameDodoMeterTerms } from './dodo-metered';

const ID = z.string().min(1).max(200).regex(/^[\w-]+$/);
const Timestamp = z.iso.datetime({ offset: true });
const Minor = z.number().int().nonnegative().max(2_147_483_647);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Purpose = z.enum(['subscription', 'lifetime', 'wallet_topup', 'funding_authorization']);
const Metadata = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const CreatedCheckout = z.object({ session_id: ID, checkout_url: z.unknown() });
const Checkout = z.object({ id: ID, created_at: Timestamp.optional(), payment_id: ID.nullish(), payment_status: z.string().nullish() });
const Customer = z.object({ customer_id: ID });
const ReversalIndex = z.object({ business_id: ID, payment_id: ID, created_at: Timestamp });
const RefundIndex = ReversalIndex.extend({ refund_id: ID });
const DisputeIndex = ReversalIndex.extend({ dispute_id: ID });
const RefundDetail = RefundIndex.extend({ brand_id: ID, customer: Customer, status: z.string() });
const ManagedRefundDetail = RefundDetail.extend({
    metadata: Metadata, is_partial: z.boolean(), amount: Minor.nullish(), currency: Currency.nullish(),
});
const RefundablePaymentLines = z.object({
    currency: z.literal('USD'), partial_refund_allowed: z.boolean(),
    items: z.array(z.object({ items_id: ID, amount: Minor, tax: Minor, refundable_amount: Minor })),
});
const DisputeDetail = DisputeIndex.extend({ brand_id: ID, customer: Customer, dispute_status: z.string() });
const RefundList = z.object({ items: z.array(RefundIndex) });
const DisputeList = z.object({ items: z.array(DisputeIndex) });
const Product = z.object({
    product_id: ID, business_id: ID, brand_id: ID, is_recurring: z.boolean(), credit_entitlements: z.array(z.unknown()),
    addons: z.array(ID).nullish(), entitlements: z.array(z.unknown()).optional(), pricing_mode: z.string().nullish(),
    price: z.object({
        type: z.string(), currency: Currency, price: Minor.optional(), fixed_price: Minor.optional(), tax_inclusive: z.boolean().nullish(),
        meters: z.array(z.unknown()).nullish(), zero_amount_payment_method_optional: z.boolean().nullish(),
        discount: z.number().nullish(), discount_bps: z.number().nullish(), purchasing_power_parity: z.boolean().nullish(),
        pay_what_you_want: z.boolean().nullish(), payment_frequency_count: z.number().int().positive().optional(),
        payment_frequency_interval: z.string().optional(), trial_period_days: Minor.nullish(),
        subscription_period_count: z.number().int().positive().optional(), subscription_period_interval: z.string().optional(),
    }),
});
const Subscription = z.object({
    subscription_id: ID, brand_id: ID, customer: Customer, product_id: ID, on_demand: z.boolean(),
    status: z.string(), cancel_at_next_billing_date: z.boolean(), next_billing_date: Timestamp,
    has_payment_method: z.boolean(), metadata: Metadata,
    created_at: Timestamp.optional(),
    previous_billing_date: Timestamp.nullish(),
    billing_mode: z.string().optional(), payment_frequency_interval: z.string().optional(), recurring_pre_tax_amount: Minor.optional(),
    tax_inclusive: z.boolean().optional(),
    payment_frequency_count: z.number().int().positive().optional(), quantity: z.number().int().positive().optional(),
    currency: Currency.optional(), discounts: z.array(z.unknown()).nullish(), discount_id: ID.nullish(),
    addons: z.array(z.unknown()).optional(), meters: z.array(z.unknown()).optional(),
    credit_entitlement_cart: z.array(z.unknown()).optional(), meter_credit_entitlement_cart: z.array(z.unknown()).optional(),
    scheduled_change: z.object({ id: ID, product_id: ID, effective_at: Timestamp, quantity: z.number().int().positive(),
        addons: z.array(z.unknown()).optional() }).nullish(),
});
const RetryState = z.object({
    can_retry: z.boolean(), sends_allowed: Minor, sends_used: Minor,
    next_automatic_retry_at: Timestamp.nullish(), retry_available_at: Timestamp.nullish(),
});
const RenewalRetryResult = z.object({
    invoice_id: ID, payment_id: ID, is_manual_retry: z.literal(true), sends_used: Minor,
});
const PaymentList = z.object({
    items: z.array(z.object({ payment_id: ID, brand_id: ID, customer: Customer, metadata: Metadata.optional() })),
});
const SubscriptionList = z.object({
    items: z.array(z.object({ subscription_id: ID, customer: Customer, on_demand: z.boolean(), product_id: ID.optional(), metadata: Metadata.optional() })),
});
const Payment = z.object({
    payment_id: ID, business_id: ID, brand_id: ID, customer: Customer, currency: Currency, total_amount: Minor,
    status: z.string().nullish(), tax: Minor.nullish(), checkout_session_id: ID.nullish(), metadata: Metadata,
    error_code: z.string().nullish(),
    subscription_id: ID.nullish(), subscription_ids: z.array(ID), is_multi_subscription: z.boolean(),
    includes_usage: z.boolean(), is_update_payment_method: z.boolean(), charge_type: z.string().nullish(),
    created_at: Timestamp.optional(), invoice_id: ID.nullish(), payment_link: z.unknown().optional(), discounts: z.unknown().optional(),
    refund_status: z.string().nullish(), refunds: z.array(z.object({
        status: z.string(), refund_id: ID.optional(), payment_id: ID.optional(), business_id: ID.optional(),
        currency: Currency.nullish(), amount: Minor.nullish(), is_partial: z.boolean().optional(),
    })),
    disputes: z.array(z.object({
        dispute_status: z.string(), dispute_id: ID.optional(), payment_id: ID.optional(), business_id: ID.optional(),
    })),
    product_cart: z.array(z.object({ product_id: ID, quantity: z.number().int().positive() })).nullish(),
    service_periods: z.array(z.object({
        subscription_id: ID, starts_at: Timestamp, ends_at: Timestamp, proration_factor: z.string().optional(),
    })),
});
const Event = z.object({ business_id: ID, type: z.string(), timestamp: Timestamp, data: z.record(z.string(), z.unknown()) });
const HOSTED_CHECKOUT_VALIDITY_MS = (24 * 60 + 5) * 60_000;
const POSTPAID_TRANSIENT_DECLINES = new Set(['INSUFFICIENT_FUNDS', 'ISSUER_UNAVAILABLE', 'PROCESSING_ERROR', 'NETWORK_ERROR', 'NETWORK_TIMEOUT', 'TRY_AGAIN_LATER']);
// These documented errors reject a checkout before creating a session.
const CHECKOUT_POLICY_REFUSALS: Readonly<Record<string, number>> = {
    CART_AMOUNT_EXCEEDS_LIMIT: 422, NO_ELIGIBLE_PAYMENT_METHODS: 422, MERCHANT_NOT_LIVE: 403,
    BUSINESS_ARCHIVED: 403, PAYMENT_NOT_PERMITTED: 403, INSUFFICIENT_PERMISSION: 403, IP_ADDRESS_NOT_ALLOWED: 403,
};
export const DODO_TEST_HOSTED_INVOICE_ORIGINS = ['https://test.checkout.dodopayments.com', 'https://test.customer.dodopayments.com'] as const;

interface DodoConfiguration {
    merchantAccount: string;
    brandId: string;
    environment: ProviderScope['environment'];
    apiKey: string;
    webhookSecret: string;
    /** The canonical app origin for purchase and portal return URLs. */
    appOrigin: string;
    /** Enable only after provider acceptance proves that the hosted top-up offer
     * cannot spend Dodo wallet credit. Hosted checkout has no per-request balance switch. */
    manualWalletTopupsEnabled?: boolean;
    automaticTopupsEnabled?: boolean;
    /** Portal actions also need to be restricted in the Dodo dashboard. */
    customerPortalEnabled?: boolean;
    newCollectionEnabled?: boolean;
    upgradeInvoiceAcceptance?: { hostedInvoiceOrigin: typeof DODO_TEST_HOSTED_INVOICE_ORIGINS[number] };
    /** Approved separately from checkout. Returns always use the original captured payment. */
    walletRefundPolicy?: { validUntil: string };
    /** An accepted live publication owns each allowed purchase and the exact principal. */
    collectionPolicy?: {
        offers: Array<Pick<CheckoutRequest, 'offer' | 'price' | 'interval' | 'usageMeters'> & { purpose: 'subscription' | 'lifetime' }>;
        postpaidOffers?: PostpaidOffer[];
        walletProductId?: string;
        mandateProductId?: string;
        scheduledPlanChanges: boolean;
        validUntil?: string;
    };
}

interface Transport {
    fetch?: typeof fetch;
    now?: () => number;
    /** Only injected fixture transport may use a synthetic hosted domain. */
    upgradeInvoiceTestAcceptance?: { hostedInvoiceOrigin: string };
}

function paymentStatus(status: string | null | undefined): PaymentStatus {
    switch (status) {
        case 'succeeded': case 'failed': return status;
        case 'cancelled': return 'canceled';
        case 'requires_payment_method': case 'requires_customer_action': return 'action_required';
        case 'processing': case 'requires_merchant_action': case 'requires_confirmation': case 'requires_capture': return 'pending';
        default: return 'uncertain';
    }
}

function subscriptionStatus(status: string): SubscriptionSnapshot['status'] {
    switch (status) {
        case 'pending': case 'active': case 'paused': return status;
        case 'on_hold': case 'past_due': return 'payment_due';
        case 'cancelled': case 'expired': case 'failed': return 'ended';
        default: return 'unknown';
    }
}

function readCorrelation(metadata: z.infer<typeof Metadata>): OperationCorrelation | undefined {
    const id = ID.safeParse(metadata.callery_operation_id), purpose = Purpose.safeParse(metadata.callery_purpose);
    if (id.success && purpose.success) return { operationId: id.data, purpose: purpose.data };
}

function correlation(operationId: string, purpose: OperationCorrelation['purpose']) {
    if (!ID.safeParse(operationId).success) throw new PaymentProviderError('invalid_request', 'Invalid billing operation identity.');
    return { callery_operation_id: operationId, callery_purpose: purpose };
}

type PostpaidCorrelation = NonNullable<PaymentSnapshot['postpaidCorrelation']>;

function readPostpaidCorrelation(metadata: z.infer<typeof Metadata>): PostpaidCorrelation | undefined {
    const id = ID.safeParse(metadata.callery_postpaid_operation_id), purpose = metadata.callery_postpaid_purpose;
    if (id.success && (purpose === 'setup' || purpose === 'charge')) return { operationId: id.data, purpose };
}

function postpaidCorrelation(operationId: string, purpose: PostpaidCorrelation['purpose']) {
    if (!ID.safeParse(operationId).success) throw new PaymentProviderError('invalid_request', 'Invalid postpaid operation identity.');
    return { callery_postpaid_operation_id: operationId, callery_postpaid_purpose: purpose };
}

function postpaidPaymentKind(row: z.infer<typeof Payment>, intent: PostpaidCorrelation): PaymentSnapshot['kind'] {
    if (!row.subscription_id || row.subscription_ids.length > 1 || row.subscription_ids.some(id => id !== row.subscription_id)
        || row.is_multi_subscription || row.includes_usage) return 'unknown';
    if (intent.purpose === 'charge') {
        return !row.checkout_session_id && !row.is_update_payment_method && row.charge_type === 'on_demand' && !row.service_periods.length
            ? 'on_demand' : 'unknown';
    }
    if (!row.checkout_session_id || (row.charge_type !== 'new' && row.charge_type !== 'on_demand')) return 'unknown';
    if (row.total_amount === 0) return 'authorization';
    return row.is_update_payment_method ? 'unknown' : 'on_demand';
}

function paymentKind(payment: z.infer<typeof Payment>, intent: OperationCorrelation | undefined): PaymentSnapshot['kind'] {
    if (payment.is_update_payment_method || intent?.purpose === 'funding_authorization') return 'authorization';
    if (payment.is_multi_subscription || payment.includes_usage && (payment.charge_type !== 'renewal'
        || payment.status === 'succeeded' && !payment.service_periods.length)) return 'unknown';
    switch (payment.charge_type) {
        case 'new': return 'subscription_start';
        case 'renewal': return 'renewal';
        case 'plan_change': return 'plan_change';
        case 'on_demand': return 'on_demand';
        case null: case undefined: return payment.product_cart?.length ? 'one_time' : 'unknown';
        default: return 'unknown';
    }
}

function reversals(payment: z.infer<typeof Payment>): PaymentSnapshot['reversals'] {
    if (payment.disputes.some(dispute => !['dispute_won', 'dispute_cancelled'].includes(dispute.dispute_status))) return 'disputed';
    if (payment.refund_status === 'full' || payment.refund_status === 'partial') return payment.refund_status;
    if (payment.refunds.some(refund => ['pending', 'review'].includes(refund.status))) return 'pending';
    return payment.refund_status || payment.refunds.some(refund => refund.status !== 'failed') ? 'unknown' : 'none';
}

function reversalStatus(kind: 'refund' | 'dispute', status: string): PaymentReversal['status'] {
    if (kind === 'refund') {
        if (status === 'succeeded') return 'reversed';
        if (status === 'failed') return 'cleared';
        if (status === 'pending' || status === 'review') return 'pending';
    } else {
        if (status === 'dispute_won' || status === 'dispute_cancelled') return 'cleared';
        if (status === 'dispute_accepted' || status === 'dispute_lost') return 'reversed';
        if (status === 'dispute_opened' || status === 'dispute_challenged' || status === 'dispute_expired') return 'pending';
    }
    return 'unknown';
}

function pageQuery(limit = 20, page = 0) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(page) || page < 0) {
        throw new PaymentProviderError('invalid_request', 'Invalid payment history page.');
    }
    return new URLSearchParams({ page_size: String(limit), page_number: String(page) });
}

function getUrl(value: string, code: 'invalid_request' | 'invalid_response') {
    let url: URL;
    try { url = new URL(value); }
    catch { throw new PaymentProviderError(code, 'Invalid payment redirect URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new PaymentProviderError(code, 'Payment redirects require HTTPS.');
    return url;
}

function verifyDodoWebhook(input: VerifyWebhookRequest, secret: Buffer, now: number) {
    const eventId = input.headers.get('webhook-id');
    const timestamp = input.headers.get('webhook-timestamp');
    const signatures = input.headers.get('webhook-signature');
    const invalid = new PaymentProviderError('invalid_webhook', 'Dodo Payments webhook verification failed.');
    if (!eventId || !ID.safeParse(eventId).success || !timestamp || !/^\d{1,12}$/.test(timestamp) || !signatures
        || Math.abs(now - Number(timestamp) * 1000) > 300_000) throw invalid;

    // Sign the raw bytes received from the HTTP request before parsing JSON.
    const signature = createHmac('sha256', secret).update(`${eventId}.${timestamp}.`).update(input.body).digest();
    const matches = signatures.split(/\s+/).some(value => {
        if (!value.startsWith('v1,')) return false;
        const received = Buffer.from(value.slice(3), 'base64');
        return received.length === signature.length && timingSafeEqual(received, signature);
    });
    if (!matches) throw invalid;
    try { return { eventId, event: Event.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.body))) }; }
    catch { throw invalid; }
}

/** REST transport for a Dodo merchant and brand. The application controls durable
 * operation claims, pricing checks, collection consent, and fulfillment. */
export function createDodoAdapter(config: DodoConfiguration, transport: Transport = {}): PaymentProviderAdapter {
    const { merchantAccount, brandId, environment } = config;
    const scope = Object.freeze({ provider: 'dodo', merchantAccount, environment });
    const appOrigin = getUrl(config.appOrigin, 'invalid_request').origin;
    const apiKey = config.apiKey.trim();
    const secret = Buffer.from(config.webhookSecret.trim().replace(/^whsec_/, ''), 'base64');
    if (!ID.safeParse(merchantAccount).success || !ID.safeParse(brandId).success || secret.length === 0
        || (environment !== 'test' && environment !== 'live') || !apiKey
        || (environment === 'test' && apiKey.startsWith('dodo_live_'))
        || (environment === 'live' && apiKey.startsWith('dodo_test_'))) {
        throw new PaymentProviderError('invalid_request', 'Dodo Payments account configuration is invalid.');
    }
    const apiOrigin = environment === 'test' ? 'https://test.dodopayments.com' : 'https://live.dodopayments.com';
    const checkoutOrigin = environment === 'test' ? 'https://test.checkout.dodopayments.com' : 'https://checkout.dodopayments.com';
    const portalOrigin = environment === 'test' ? 'https://test.customer.dodopayments.com' : 'https://customer.dodopayments.com';
    const fetchRequest = transport.fetch ?? fetch;
    const policy = config.collectionPolicy;
    const refundPolicy = config.walletRefundPolicy;
    const canCreateFullRefund = environment === 'test' || Boolean(refundPolicy && appOrigin === 'https://app.getcallery.com'
        && /^dodo_live_[\w.-]+$/.test(apiKey) && Date.parse(refundPolicy.validUntil) > (transport.now ?? Date.now)());

    function assertNewCollection() {
        const liveAccepted = config.newCollectionEnabled === true && policy
            && Date.parse(policy.validUntil ?? '') > (transport.now ?? Date.now)();
        if (config.newCollectionEnabled === false || (environment === 'live' && !liveAccepted)) {
            throw new PaymentProviderError('unsupported', 'New Dodo Payments collection is paused.');
        }
    }

    function approvedOffer(productId: string) {
        return policy?.offers.find(offer => offer.offer.id === productId);
    }

    function assertCheckoutPolicy(input: CheckoutRequest, productId: string) {
        assertNewCollection();
        if (environment !== 'live') return;
        if (input.purpose === 'wallet_topup' && policy?.walletProductId === productId) return;
        if (input.purpose === 'funding_authorization' && policy?.mandateProductId === productId) return;
        const approved = approvedOffer(productId);
        if (!approved || approved.purpose !== input.purpose || approved.interval !== input.interval
            || approved.price.currency !== input.price.currency || approved.price.amountMinor !== input.price.amountMinor
            || !sameDodoMeterTerms(approved.usageMeters, input.usageMeters)) {
            throw new PaymentProviderError('unsupported', 'The Dodo Payments offer is outside the accepted launch publication.');
        }
    }

    function assertPostpaidCollection() {
        assertNewCollection();
        if (environment === 'live' && !policy?.postpaidOffers?.length) {
            throw new PaymentProviderError('unsupported', 'Dodo postpaid collection has no accepted launch publication.');
        }
    }

    function assertPostpaidCheckoutPolicy(input: PostpaidOffer) {
        assertPostpaidCollection();
        if (environment === 'test') return;
        if (!policy?.postpaidOffers?.some(approved => approved.offer.id === input.offer.id && approved.offer.kind === 'offer'
            && approved.offer.provider === scope.provider && approved.offer.merchantAccount === merchantAccount && approved.offer.environment === environment
            && approved.interval === input.interval
            && approved.mandateOnly === input.mandateOnly && approved.price.currency === input.price.currency
            && approved.price.amountMinor === input.price.amountMinor)) {
            throw new PaymentProviderError('unsupported', 'The Dodo postpaid offer is outside the accepted launch publication.');
        }
    }

    function checkUrl(value: string, origin: string, code: 'invalid_request' | 'invalid_response') {
        const url = getUrl(value, code);
        if (url.origin !== origin) throw new PaymentProviderError(code, 'Unexpected payment redirect origin.');
        return url.href;
    }

    function resourceId<K extends ExternalReference['kind']>(kind: K, ref: ExternalReference<K>) {
        assertProviderReference(scope, kind, ref);
        if (!ID.safeParse(ref.id).success) throw new PaymentProviderError('invalid_request', 'Invalid Dodo Payments resource identity.');
        return ref.id;
    }

    // Requests which can create a remote resource must not be replayed here.
    // An absent or invalid response cannot establish whether a write took effect.
    async function request<T>(schema: z.ZodType<T>, path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', body?: object,
        write = method !== 'GET', invoiceHeaders?: { 'If-Match': string } | { 'Idempotency-Key': string }, missing?: PaymentProviderError): Promise<T> {
        try {
            const result = await fetchRequest(`${apiOrigin}${path}`, {
                method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...invoiceHeaders },
                body: body ? JSON.stringify(body) : undefined,
            });
            if (missing && method === 'GET' && result.status === 404) throw missing;
            if (path === '/events/ingest' && method === 'POST' && (result.status === 400 || result.status === 422)) {
                throw new PaymentProviderError('invalid_request', 'Dodo rejected the submitted usage data.');
            }
            if (path === '/checkouts' && method === 'POST' && (result.status === 403 || result.status === 422)) {
                const refusal = z.object({ code: z.string() }).safeParse(await result.json().catch(() => undefined));
                if (refusal.success && CHECKOUT_POLICY_REFUSALS[refusal.data.code] === result.status) {
                    throw new PaymentProviderError('preflight_failed', 'Dodo did not open checkout for this purchase.');
                }
            }
            if (!result.ok) throw new PaymentProviderError(write ? 'uncertain' : 'unavailable', 'Dodo Payments could not complete the request.');
            const data = schema.safeParse(result.status === 204 ? undefined : await result.json());
            if (!data.success) throw new PaymentProviderError(write ? 'uncertain' : 'invalid_response', 'Dodo Payments returned incomplete evidence.');
            return data.data;
        } catch (error) {
            if (error instanceof PaymentProviderError) throw error;
            throw new PaymentProviderError(write ? 'uncertain' : 'unavailable', 'Dodo Payments could not be contacted.');
        }
    }

    function assertIdentity(actual: string, expected: string) {
        if (actual !== expected) throw new PaymentProviderError('invalid_response', 'Dodo Payments returned a different resource or account.');
    }

    async function beforeWrite<T>(read: () => Promise<T>) {
        try { return await read(); }
        catch (error) {
            if (error instanceof PaymentProviderError && ['unavailable', 'invalid_response'].includes(error.code)) {
                throw new PaymentProviderError('preflight_failed', 'Dodo could not verify the operation before submission.');
            }
            throw error;
        }
    }

    function subscriptionSnapshot(row: z.infer<typeof Subscription>): SubscriptionSnapshot {
        const change = row.scheduled_change;
        const interval = row.payment_frequency_count === 1 && (row.payment_frequency_interval === 'Month' ? 'month'
            : row.payment_frequency_interval === 'Year' ? 'year' : undefined);
        return {
            subscription: externalReference(scope, 'subscription', row.subscription_id),
            customer: externalReference(scope, 'customer', row.customer.customer_id),
            offer: externalReference(scope, 'offer', row.product_id),
            status: subscriptionStatus(row.status), cancelAtPeriodEnd: row.cancel_at_next_billing_date,
            ...((row.status === 'cancelled' || row.status === 'expired') && row.billing_mode === 'normal' && row.quantity === 1
                && !row.scheduled_change && row.addons?.length === 0 && row.meters?.length === 0
                && row.credit_entitlement_cart?.length === 0 && row.meter_credit_entitlement_cart?.length === 0
                ? { terminalForReplacement: true as const } : {}),
            nextBillingAt: row.next_billing_date,
            ...(row.previous_billing_date ? { currentPeriodStartsAt: row.previous_billing_date } : {}),
            ...(interval ? { interval } : {}),
            ...(change?.quantity === 1 && !change.addons?.length ? { scheduledChange: {
                id: change.id, offer: externalReference(scope, 'offer', change.product_id), effectiveAt: change.effective_at,
            } } : {}),
        };
    }

    async function getSubscription(id: string, onDemand: boolean) {
        const row = await request(Subscription, `/subscriptions/${id}`);
        assertIdentity(row.subscription_id, id);
        assertIdentity(row.brand_id, brandId);
        if (row.on_demand !== onDemand) throw new PaymentProviderError('invalid_request', 'This subscription cannot be used for the requested billing operation.');
        return row;
    }

    async function canVerifyRenewalSubscription(target: RenewalRecoveryTarget) {
        const row = await getSubscription(resourceId('subscription', target.subscription), false);
        return row.customer.customer_id === resourceId('customer', target.customer)
            && row.product_id === resourceId('offer', target.offer) && !row.scheduled_change && !row.cancel_at_next_billing_date
            && row.has_payment_method && row.billing_mode === 'normal' && subscriptionStatus(row.status) === 'payment_due'
            && row.payment_frequency_count === 1 && row.payment_frequency_interval === (target.interval === 'month' ? 'Month' : 'Year');
    }

    async function verifiedRenewalPayment(id: string, target: RenewalRecoveryTarget) {
        const row = await request(Payment, `/payments/${id}`);
        assertIdentity(row.payment_id, id);
        assertIdentity(row.business_id, merchantAccount);
        assertIdentity(row.brand_id, brandId);
        assertIdentity(row.customer.customer_id, resourceId('customer', target.customer));
        const intent = readCorrelation(row.metadata);
        if (row.status !== 'failed' || paymentKind(row, intent) !== 'renewal' || (intent && intent.purpose !== 'subscription')
            || row.subscription_ids.length !== 1 || row.subscription_ids[0] !== resourceId('subscription', target.subscription)
            || row.currency !== target.principal.currency || row.tax == null || row.total_amount - row.tax !== target.principal.amountMinor
            || reversals(row) !== 'none' || !row.created_at || Date.parse(row.created_at) < Date.parse(target.startsAt)) {
            throw new PaymentProviderError('invalid_response', 'Dodo has not verified the original failed renewal.');
        }
        return row;
    }

    async function renewalInvoice(target: RenewalRecoveryTarget, id: string) {
        const row = await request(DodoRenewalInvoice, `/billing/invoices/${id}`);
        assertIdentity(row.invoice_id, id);
        assertIdentity(row.business_id, merchantAccount);
        assertIdentity(row.customer.customer_id, resourceId('customer', target.customer));
        const sub = resourceId('subscription', target.subscription);
        const product = resourceId('offer', target.offer);
        const [line] = row.lines;
        if (row.subscription_ids.length !== 1 || row.subscription_ids[0] !== sub || row.billing_mode !== 'normal'
            || row.collection_method !== 'auto_charge' || row.lines.length !== 1 || line.kind !== 'subscription'
            || line.subscription_id !== sub || line.product_id !== product || line.quantity !== 1 || line.tax_inclusive
            || Date.parse(line.period_start ?? '') !== Date.parse(target.startsAt) || Date.parse(line.period_end ?? '') !== Date.parse(target.endsAt)
            || row.currency !== target.principal.currency || line.unit_amount !== target.principal.amountMinor
            || row.total_amount - row.tax !== target.principal.amountMinor || target.principal.amountMinor <= 0
            || row.credits !== 0 || row.discount_ids.length || row.amount_refunded !== 0
            || new Set(row.payments.map(payment => payment.payment_id)).size !== row.payments.length) {
            throw new PaymentProviderError('invalid_response', 'Dodo has not verified the exact renewal invoice.');
        }
        return row;
    }

    function openRenewal(row: z.infer<typeof DodoRenewalInvoice>) {
        return (row.status === 'open' || row.status === 'past_due') && row.amount_due === row.total_amount && row.amount_paid === 0
            && row.payments.length > 0 && row.payments.every(attempt => attempt.status === 'failed' || attempt.status === 'cancelled');
    }

    async function verifyOffer(input: Pick<CheckoutRequest, 'offer' | 'price' | 'purpose' | 'interval' | 'usageMeters'>, postpaid = false) {
        const id = resourceId('offer', input.offer);
        const { usageMeters } = input;
        if (usageMeters && input.purpose !== 'subscription') throw new PaymentProviderError('invalid_request', 'Only recurring Dodo offers can have usage meters.');
        const product = await request(Product, `/products/${id}`);
        assertIdentity(product.product_id, id);
        assertIdentity(product.business_id, merchantAccount);
        assertIdentity(product.brand_id, brandId);
        const price = product.price;
        const recurring = input.purpose === 'subscription' || input.purpose === 'funding_authorization';
        const variableTopup = input.purpose === 'wallet_topup' && price.pay_what_you_want === true;
        const priceType = usageMeters ? 'usage_based_price' : recurring ? 'recurring_price' : 'one_time_price';
        if (product.is_recurring !== recurring || price.type !== priceType
            || price.currency !== input.price.currency || product.credit_entitlements.length || product.addons?.length || product.entitlements?.length
            || price.discount || price.discount_bps
            || price.purchasing_power_parity || price.trial_period_days
            || (postpaid && (product.pricing_mode != null || price.zero_amount_payment_method_optional))
            || (usageMeters ? product.pricing_mode != null || price.zero_amount_payment_method_optional
                || !matchesDodoMeterPrices(price.meters, usageMeters) : price.meters?.length)) {
            throw new PaymentProviderError('invalid_request', 'The Dodo offer settings do not match this purchase.');
        }
        if (input.purpose === 'subscription') {
            const interval = input.interval === 'month' ? 'Month' : input.interval === 'year' ? 'Year' : undefined;
            if (!interval || price.payment_frequency_interval !== interval || price.payment_frequency_count !== 1) {
                throw new PaymentProviderError('invalid_request', 'The Dodo offer has a different billing interval.');
            }
            const paymentMonths = interval === 'Year' ? 12 : 1;
            const term = price.subscription_period_count ?? 0;
            const termMonths = price.subscription_period_interval === 'Year' ? term * 12
                : price.subscription_period_interval === 'Month' ? term : 0;
            if (termMonths <= paymentMonths) {
                throw new PaymentProviderError('invalid_request', 'The Dodo offer expires before it can renew.');
            }
        }
        if (input.purpose !== 'funding_authorization' && price.tax_inclusive) {
            throw new PaymentProviderError('invalid_request', 'This purchase requires a Dodo product with a separate tax amount.');
        }
        const actualPrincipal = usageMeters ? price.fixed_price : price.price;
        if (input.purpose !== 'funding_authorization' && (actualPrincipal == null || (variableTopup ? actualPrincipal > input.price.amountMinor
            : price.pay_what_you_want || actualPrincipal !== input.price.amountMinor))) {
            throw new PaymentProviderError('invalid_request', 'The Dodo offer has a different purchase amount.');
        }
        if (usageMeters) {
            for (const kind of Object.keys(NATIVE_USAGE_EVENT_NAMES) as (keyof UsageMeters)[]) {
                const { meterId } = usageMeters[kind];
                if (!ID.safeParse(meterId).success) throw new PaymentProviderError('invalid_request', 'Invalid Dodo meter identity.');
                const meter = await request(DodoMeterDefinition, `/meters/${meterId}`);
                if (meter.id !== meterId || meter.business_id !== merchantAccount || meter.event_name !== NATIVE_USAGE_EVENT_NAMES[kind]
                    || meter.aggregation.type !== 'sum' || meter.aggregation.key !== 'quantity' || meter.filter != null || meter.archived_at) {
                    throw new PaymentProviderError('invalid_request', 'The Dodo meter settings do not match the published usage contract.');
                }
            }
        }
    }

    async function verifyPostpaidOffer(input: PostpaidOffer) {
        if (input.price.currency !== 'USD' || !Minor.safeParse(input.price.amountMinor).success
            || input.mandateOnly !== (input.price.amountMinor === 0) || (input.mandateOnly && input.interval !== 'month')) {
            throw new PaymentProviderError('invalid_request', 'The Dodo authorization and initial charge do not match the postpaid offer.');
        }
        await verifyOffer({ ...input, purpose: 'subscription' }, true);
    }

    async function verifyMeteredSubscription(target: MeteredSubscriptionTarget): Promise<SubscriptionSnapshot | null> {
        const row = await getSubscription(resourceId('subscription', target.subscription), false);
        const start = Date.parse(row.previous_billing_date ?? '');
        const end = Date.parse(row.next_billing_date);
        const intent = readCorrelation(row.metadata);
        if (row.customer.customer_id !== resourceId('customer', target.customer) || row.product_id !== resourceId('offer', target.offer)
            || row.quantity !== 1 || row.billing_mode !== 'normal' || row.currency !== 'USD' || target.principal.currency !== 'USD'
            || row.recurring_pre_tax_amount !== target.principal.amountMinor || row.tax_inclusive
            || row.payment_frequency_count !== 1 || row.payment_frequency_interval !== (target.interval === 'month' ? 'Month' : 'Year')
            || subscriptionStatus(row.status) !== 'active' || !row.has_payment_method || !Number.isFinite(start) || end <= start
            || row.addons?.length !== 0 || row.discounts?.length || row.discount_id
            || row.credit_entitlement_cart?.length !== 0 || row.meter_credit_entitlement_cart?.length !== 0
            || !matchesDodoMeterPrices(row.meters, target.usageMeters, true)
            || (target.operationId && (intent?.purpose !== 'subscription' || intent.operationId !== target.operationId))) return null;
        return subscriptionSnapshot(row);
    }

    async function findMeteredSubscription(target: Omit<MeteredSubscriptionTarget, 'subscription' | 'operationId'> & { operationId: string }) {
        if (target.principal.amountMinor !== 0 || !ID.safeParse(target.operationId).success) {
            throw new PaymentProviderError('invalid_request', 'Only an identified zero-base setup can be located without a payment.');
        }
        const customerId = resourceId('customer', target.customer);
        const offerId = resourceId('offer', target.offer);
        const limit = 50;
        let candidate: string | undefined;
        for (let page = 0; page < 5; page++) {
            const query = pageQuery(limit, page);
            query.set('customer_id', customerId);
            const { items } = await request(SubscriptionList, `/subscriptions?${query}`);
            for (const item of items) {
                const intent = item.metadata && readCorrelation(item.metadata);
                if (item.on_demand || item.customer.customer_id !== customerId || item.product_id !== offerId
                    || intent?.purpose !== 'subscription' || intent.operationId !== target.operationId) continue;
                if (candidate && candidate !== item.subscription_id) {
                    throw new PaymentProviderError('invalid_response', 'Dodo returned multiple subscriptions for the same usage setup.');
                }
                candidate = item.subscription_id;
            }
            if (items.length < limit) {
                return candidate ? verifyMeteredSubscription({
                    ...target, subscription: externalReference(scope, 'subscription', candidate),
                }) : null;
            }
        }
        throw new PaymentProviderError('unavailable', 'The Dodo usage setup could not be uniquely verified.');
    }

    function meteredUsageHistory(target: MeteredRenewalTarget, subscriptionId: string) {
        const query = pageQuery(10, 0);
        query.set('start_date', target.usageStartsAt);
        query.set('end_date', target.usageEndsAt);
        return request(DodoUsageHistory, `/subscriptions/${subscriptionId}/usage-history?${query}`);
    }

    async function verifyZeroMeteredRenewal(target: MeteredRenewalTarget) {
        const subscriptionId = resourceId('subscription', target.subscription);
        const starts = Date.parse(target.startsAt), ends = Date.parse(target.endsAt);
        const usageStarts = Date.parse(target.usageStartsAt), usageEnds = Date.parse(target.usageEndsAt);
        if (target.principal.amountMinor !== 0 || ![starts, ends, usageStarts, usageEnds].every(Number.isFinite)
            || usageStarts >= usageEnds || usageEnds !== starts || starts >= ends) return null;
        const current = await verifyMeteredSubscription(target);
        if (!current || current.scheduledChange || Date.parse(current.currentPeriodStartsAt ?? '') !== starts
            || Date.parse(current.nextBillingAt) !== ends) return null;
        const history = await meteredUsageHistory(target, subscriptionId);
        const usage = dodoMeteredUsage(history, target);
        return usage && !Object.values(usage.quantities).some(Boolean) ? current : null;
    }

    async function verifyMeteredRenewal(target: MeteredRenewalTarget, payment: PaymentSnapshot) {
        const paymentId = resourceId('payment', payment.payment);
        const customerId = resourceId('customer', target.customer);
        const subscriptionId = resourceId('subscription', target.subscription);
        const offerId = resourceId('offer', target.offer);
        const starts = Date.parse(target.startsAt), ends = Date.parse(target.endsAt);
        const usageStarts = Date.parse(target.usageStartsAt), usageEnds = Date.parse(target.usageEndsAt);
        if (!ID.safeParse(payment.invoiceReference).success || ![starts, ends, usageStarts, usageEnds].every(Number.isFinite)
            || usageStarts >= usageEnds || usageEnds !== starts || starts >= ends
            || target.principal.currency !== 'USD' || !Minor.safeParse(target.principal.amountMinor).success
            || resourceId('customer', payment.customer) !== customerId || payment.status !== 'succeeded'
            || payment.kind !== 'renewal' || payment.reversals !== 'none') return null;
        const row = await request(Payment, `/payments/${paymentId}`);
        assertIdentity(row.payment_id, paymentId);
        assertIdentity(row.business_id, merchantAccount);
        assertIdentity(row.brand_id, brandId);
        assertIdentity(row.customer.customer_id, customerId);
        const [period] = row.service_periods, intent = readCorrelation(row.metadata);
        if (!row.invoice_id || row.invoice_id !== payment.invoiceReference || row.status !== 'succeeded'
            || paymentKind(row, intent) !== 'renewal' || (intent && intent.purpose !== 'subscription')
            || row.metadata.callery_plan_change_id || row.checkout_session_id || reversals(row) !== 'none'
            || row.subscription_id !== subscriptionId || row.subscription_ids.length !== 1 || row.subscription_ids[0] !== subscriptionId
            || row.service_periods.length !== 1 || period.subscription_id !== subscriptionId
            || Date.parse(period.starts_at) !== starts || Date.parse(period.ends_at) !== ends
            || !/^1(?:\.0+)?$/.test(period.proration_factor ?? '')
            || row.tax == null || row.total_amount !== payment.total.amountMinor || row.currency !== 'USD' || payment.total.currency !== row.currency
            || row.tax !== payment.taxMinor || row.total_amount - row.tax !== payment.netMinor
            || row.includes_usage !== (payment.includesUsage === true)
            || (row.product_cart?.length && (row.product_cart.length !== 1 || row.product_cart[0].product_id !== offerId
                || row.product_cart[0].quantity !== 1))) return null;
        const current = await verifyMeteredSubscription(target);
        if (!current || current.scheduledChange || Date.parse(current.nextBillingAt) < ends) return null;
        const history = await meteredUsageHistory(target, subscriptionId);
        const usage = dodoMeteredUsage(history, target);
        if (!usage || (row.includes_usage && !history.items.length)) return null;
        const usageMinor = usage.amounts.reduce((total, amount) => total + amount, 0);
        if (payment.netMinor !== target.principal.amountMinor + usageMinor || (usageMinor > 0 && !row.includes_usage)) return null;
        const invoice = await request(DodoMeteredRenewalInvoice, `/billing/invoices/${row.invoice_id}`);
        return verifiesDodoMeteredRenewalInvoice(invoice, target, payment, usage.amounts) ? { usageMinor, quantities: usage.quantities } : null;
    }

    function authorizationReady(row: z.infer<typeof Subscription>) {
        return row.status === 'active' && !row.cancel_at_next_billing_date && row.has_payment_method
            && readCorrelation(row.metadata)?.purpose === 'funding_authorization';
    }

    function postpaidAuthorization(row: z.infer<typeof Subscription>, allowOnHold = false) {
        const intent = readPostpaidCorrelation(row.metadata);
        const operationId = intent?.purpose === 'setup' ? intent.operationId : undefined;
        const eligibleStatus = row.status === 'active' || (allowOnHold && row.status === 'on_hold');
        const ready = Boolean(operationId && eligibleStatus && !row.cancel_at_next_billing_date && row.has_payment_method
            && row.billing_mode === 'normal' && row.quantity === 1 && row.currency === 'USD' && row.tax_inclusive === false
            && !row.scheduled_change && row.addons?.length === 0 && row.meters?.length === 0 && !row.discounts?.length && !row.discount_id
            && row.credit_entitlement_cart?.length === 0 && row.meter_credit_entitlement_cart?.length === 0);
        return {
            authorization: externalReference(scope, 'authorization', row.subscription_id),
            customer: externalReference(scope, 'customer', row.customer.customer_id),
            offer: externalReference(scope, 'offer', row.product_id),
            status: ready ? 'ready' as const : 'unavailable' as const,
            ...(subscriptionStatus(row.status) === 'ended' ? { terminal: true as const } : {}),
            hasPaymentMethod: row.has_payment_method,
            ...(operationId ? { operationId } : {}),
            ...(row.created_at ? { createdAt: row.created_at } : {}),
        };
    }

    async function listAuthorizations(customer: ExternalReference<'customer'>, since: Date | undefined, limit: number, page: number, postpaid: boolean) {
        const query = pageQuery(limit, page);
        const customerId = resourceId('customer', customer);
        query.set('brand_id', brandId);
        query.set('customer_id', customerId);
        if (since) query.set('created_at_gte', since.toISOString());
        const { items } = await request(SubscriptionList, `/subscriptions?${query}`);
        const authorizations = items.flatMap(row => {
            assertIdentity(row.customer.customer_id, customerId);
            const matches = !postpaid || (row.metadata && readPostpaidCorrelation(row.metadata)?.purpose === 'setup');
            return row.on_demand && matches ? [externalReference(scope, 'authorization', row.subscription_id)] : [];
        });
        return { authorizations, ...(items.length === limit ? { nextPage: page + 1 } : {}) };
    }

    async function chargeAuthorization(id: string, amountMinor: number, metadata: Record<string, string>) {
        assertNewCollection();
        const result = await request(z.object({ payment_id: ID }), `/subscriptions/${id}/charge`, 'POST', {
            product_price: amountMinor, product_currency: 'USD',
            customer_balance_config: { allow_customer_credits_purchase: false, allow_customer_credits_usage: false },
            metadata,
        });
        return externalReference(scope, 'payment', result.payment_id);
    }

    async function revokeAuthorization(id: string, current: z.infer<typeof Subscription>) {
        if (subscriptionStatus(current.status) === 'ended') return;
        const updated = await request(Subscription, `/subscriptions/${id}`, 'PATCH', { status: 'cancelled' });
        if (updated.subscription_id !== id || updated.brand_id !== brandId || !updated.on_demand || updated.status !== 'cancelled') {
            throw new PaymentProviderError('uncertain', 'Dodo Payments has not confirmed the authorization removal.');
        }
    }

    async function startHostedCheckout(body: object) {
        const result = await request(CreatedCheckout, '/checkouts', 'POST', body);
        const checkout = externalReference(scope, 'checkout', result.session_id);
        if (typeof result.checkout_url === 'string') {
            try { return { checkout, redirectUrl: checkUrl(result.checkout_url, checkoutOrigin, 'invalid_response') }; }
            catch { /* The remote checkout exists even when the redirect was rejected. */ }
        }
        throw new PaymentProviderError('uncertain', 'Dodo Payments created a checkout with an unexpected redirect URL.', checkout);
    }

    async function listPayments({ customer, subscription, since, status, operationId, limit = 20, page = 0 }:
        Parameters<NonNullable<PaymentProviderAdapter['paymentHistory']>['list']>[0], postpaid = false) {
        const query = pageQuery(limit, page);
        query.set('brand_id', brandId);
        const customerId = customer && resourceId('customer', customer);
        if (customerId) query.set('customer_id', customerId);
        if (subscription) {
            const kind = subscription.kind === 'authorization' ? 'authorization' : 'subscription';
            query.set('subscription_id', resourceId(kind, subscription));
        }
        if (since) query.set('created_at_gte', since.toISOString());
        if (status) query.set('status', status);
        const { items } = await request(PaymentList, `/payments?${query}`);
        const payments = items.flatMap(row => {
            assertIdentity(row.brand_id, brandId);
            if (customerId) assertIdentity(row.customer.customer_id, customerId);
            const candidateOperation = postpaid
                ? (row.metadata && readPostpaidCorrelation(row.metadata)?.operationId)
                : row.metadata?.callery_operation_id;
            return operationId && candidateOperation !== operationId ? [] : [externalReference(scope, 'payment', row.payment_id)];
        });
        return { payments, ...(items.length === limit ? { nextPage: page + 1 } : {}) };
    }

    async function quotePartial(target: PartialRefundTarget) {
        const paymentId = resourceId('payment', target.payment), customerId = resourceId('customer', target.customer);
        if (target.amount.currency !== 'USD' || !Minor.safeParse(target.amount.amountMinor).success || target.amount.amountMinor <= 0
            || !Minor.safeParse(target.capturedMinor).success || !Minor.safeParse(target.alreadyRefundedMinor).success
            || target.alreadyRefundedMinor + target.amount.amountMinor >= target.capturedMinor) {
            throw new PaymentProviderError('preflight_failed', 'An exact partial return of a tax-free USD payment is required.');
        }
        const payment = await request(Payment, `/payments/${paymentId}`);
        const intent = readCorrelation(payment.metadata);
        const prior = payment.refunds.filter(row => row.status !== 'failed');
        const verifiedPrior = prior.filter(row => row.status === 'succeeded' && row.refund_id && row.payment_id === paymentId
            && row.business_id === merchantAccount && row.currency === 'USD' && row.amount && row.is_partial === true);
        if (payment.payment_id !== paymentId || payment.business_id !== merchantAccount || payment.brand_id !== brandId
            || payment.customer.customer_id !== customerId || payment.status !== 'succeeded' || payment.currency !== 'USD' || payment.tax !== 0
            || payment.total_amount !== target.capturedMinor || intent?.purpose !== 'wallet_topup' || !['one_time', 'on_demand'].includes(paymentKind(payment, intent))
            || reversals(payment) !== (target.alreadyRefundedMinor > 0 ? 'partial' : 'none')
            || verifiedPrior.length !== prior.length || new Set(verifiedPrior.map(row => row.refund_id)).size !== prior.length
            || verifiedPrior.reduce((sum, row) => sum + row.amount!, 0) !== target.alreadyRefundedMinor) {
            throw new PaymentProviderError('preflight_failed', 'Dodo could not verify the original tax-free wallet purchase and prior refunds.');
        }
        const lines = await request(RefundablePaymentLines, `/payments/${paymentId}/line-items?currency=USD`);
        const [line] = lines.items;
        if (!lines.partial_refund_allowed || lines.items.length !== 1 || line.tax !== 0 || line.amount !== target.capturedMinor
            || line.refundable_amount !== target.capturedMinor - target.alreadyRefundedMinor
            || line.refundable_amount < target.amount.amountMinor) {
            throw new PaymentProviderError('preflight_failed', 'Dodo could not prove one refundable line in the original payment currency.');
        }
        return { lineItemId: line.items_id };
    }

    // Issued invoice totals are immutable, but the provider's hosted payment
    // currency, brand routing and actual expiry still require merchant evidence.
    const configuredInvoiceOrigin = config.upgradeInvoiceAcceptance?.hostedInvoiceOrigin;
    const fixtureInvoiceOrigin = transport.fetch && transport.upgradeInvoiceTestAcceptance?.hostedInvoiceOrigin;
    const acceptedInvoiceOrigin = environment !== 'test' ? undefined
        : configuredInvoiceOrigin && DODO_TEST_HOSTED_INVOICE_ORIGINS.includes(configuredInvoiceOrigin) ? configuredInvoiceOrigin
            : fixtureInvoiceOrigin ? getUrl(fixtureInvoiceOrigin, 'invalid_request').origin : undefined;
    return {
        scope,
        catalog: { verifyOffer },
        postpaid: {
            verifyOffer: verifyPostpaidOffer,
            async startCheckout(input) {
                const product = resourceId('offer', input.offer);
                assertPostpaidCheckoutPolicy(input);
                const existing = 'id' in input.customer;
                const customer = 'id' in input.customer ? { customer_id: resourceId('customer', input.customer) } : input.customer;
                const returnUrl = checkUrl(input.returnUrl, appOrigin, 'invalid_request');
                const cancelUrl = checkUrl(input.cancelUrl, appOrigin, 'invalid_request');
                const metadata = postpaidCorrelation(input.operationId, 'setup');
                await beforeWrite(() => verifyPostpaidOffer(input));
                assertPostpaidCheckoutPolicy(input);
                return startHostedCheckout({
                    product_cart: [{ product_id: product, quantity: 1 }], customer, billing_currency: 'USD', confirm: false,
                    feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: !existing },
                    return_url: returnUrl, cancel_url: cancelUrl, metadata, allowed_payment_method_types: ['credit', 'debit'],
                    subscription_data: { on_demand: input.mandateOnly ? { mandate_only: true } : {
                        mandate_only: false, product_price: input.price.amountMinor, product_currency: 'USD',
                    } },
                });
            },
            async retrieveAuthorization(ref) {
                return postpaidAuthorization(await getSubscription(resourceId('authorization', ref), true));
            },
            listAuthorizations(customer, since, limit = 20, page = 0) {
                return listAuthorizations(customer, since, limit, page, true);
            },
            listPayments({ authorization, operationId, ...input }) {
                postpaidCorrelation(operationId, 'charge');
                return listPayments({ ...input, subscription: authorization, operationId }, true);
            },
            async charge({ operationId, authorization, customer, offer, amount, purchaseOperationId }) {
                assertPostpaidCollection();
                const id = resourceId('authorization', authorization);
                const customerId = resourceId('customer', customer), offerId = resourceId('offer', offer);
                const metadata = postpaidCorrelation(operationId, 'charge');
                if (amount.currency !== 'USD' || !Minor.safeParse(amount.amountMinor).success || amount.amountMinor === 0
                    || !ID.safeParse(purchaseOperationId).success) {
                    throw new PaymentProviderError('invalid_request', 'An exact positive USD amount and saved postpaid setup are required.');
                }
                const current = await beforeWrite(() => getSubscription(id, true));
                const verified = postpaidAuthorization(current, true);
                if (verified.customer.id !== customerId || verified.offer.id !== offerId || verified.operationId !== purchaseOperationId) {
                    throw new PaymentProviderError('invalid_request', 'The Dodo postpaid authorization does not match this charge.');
                }
                if (verified.status !== 'ready') throw new PaymentProviderError('unsupported', 'The Dodo postpaid payment method is unavailable.');
                return chargeAuthorization(id, amount.amountMinor, metadata);
            },
            async revokeAuthorization(ref) {
                const id = resourceId('authorization', ref);
                const current = await getSubscription(id, true);
                if (!postpaidAuthorization(current).operationId) {
                    throw new PaymentProviderError('invalid_request', 'This Dodo authorization is outside postpaid billing.');
                }
                await revokeAuthorization(id, current);
            },
        },
        usage: {
            async ingest(events) {
                if (!events.length || events.length > 1000 || new Set(events.map(event => event.eventId)).size !== events.length) {
                    throw new PaymentProviderError('invalid_request', 'A Dodo usage batch requires 1–1000 distinct events.');
                }
                const now = (transport.now ?? Date.now)();
                const rows = events.map(event => {
                    const time = Date.parse(event.timestamp);
                    if (!ID.safeParse(event.eventId).success || !Timestamp.safeParse(event.timestamp).success
                        || !Object.values(NATIVE_USAGE_EVENT_NAMES).includes(event.eventName)
                        || !Number.isSafeInteger(event.quantity) || event.quantity <= 0 || time < now - 60 * 60_000 || time > now + 5 * 60_000) {
                        throw new PaymentProviderError('invalid_request', 'The Dodo usage event identity, amount, or timestamp is outside the accepted range.');
                    }
                    return { event_id: event.eventId, customer_id: resourceId('customer', event.customer),
                        event_name: event.eventName, timestamp: event.timestamp, metadata: { quantity: event.quantity } };
                });
                const result = await request(z.object({ ingested_count: z.number().int().min(0).max(rows.length) }),
                    '/events/ingest', 'POST', { events: rows });
                return result.ingested_count;
            },
            async retrieve(eventId) {
                if (!ID.safeParse(eventId).success) throw new PaymentProviderError('invalid_request', 'Invalid Dodo usage event identity.');
                const missing = new PaymentProviderError('unavailable', 'Dodo did not find the usage event.');
                let row;
                try { row = await request(DodoUsageEvent, `/events/${eventId}`, 'GET', undefined, false, undefined, missing); }
                catch (error) { if (error === missing) return null; throw error; }
                assertIdentity(row.event_id, eventId);
                assertIdentity(row.business_id, merchantAccount);
                return { eventId, customer: externalReference(scope, 'customer', row.customer_id),
                    eventName: row.event_name, timestamp: new Date(row.timestamp).toISOString(), quantity: row.metadata.quantity };
            },
        },
        ...(acceptedInvoiceOrigin ? { immediateUpgradeInvoices: createDodoUpgradeInvoiceCapability({
            scope, brandId, now: transport.now ?? Date.now, referenceId: resourceId,
            request: (schema, path, method = 'GET', body, headers, allowDeletedDraft) =>
                request(schema, path, method, body, method !== 'GET', headers, allowDeletedDraft ? new DodoUpgradeDraftMissing() : undefined),
            verifyHostedUrl: url => checkUrl(url, acceptedInvoiceOrigin, 'invalid_response'),
            assertNewCollection,
            verifyTarget: terms => beforeWrite(() => verifyOffer({
                offer: terms.targetOffer, price: terms.targetPrice, purpose: 'subscription', interval: terms.interval,
            })),
            async readSubscription(terms) {
                const row = await beforeWrite(() => getSubscription(resourceId('subscription', terms.subscription), false));
                if (row.billing_mode !== 'normal' || !row.has_payment_method || row.currency !== 'USD' || row.quantity !== 1
                    || row.scheduled_change || row.discounts?.length || row.discount_id || row.addons?.length !== 0 || row.meters?.length !== 0
                    || row.credit_entitlement_cart?.length !== 0 || row.meter_credit_entitlement_cart?.length !== 0
                    || typeof row.recurring_pre_tax_amount !== 'number') {
                    throw new PaymentProviderError('preflight_failed', 'Dodo could not prove a standard source subscription for an immediate upgrade.');
                }
                return { contract: subscriptionSnapshot(row), renewalPriceMinor: row.recurring_pre_tax_amount };
            },
        }) } : {}),
        migrationCustomer: {
            async verifyLifetimeOwner(customer, accountKey) {
                const id = resourceId('customer', customer);
                if (!/^[a-f0-9]{64}$/.test(accountKey)) throw new PaymentProviderError('invalid_request', 'Invalid migration account key.');
                const row = await request(z.object({ customer_id: ID, business_id: ID, blocked_at: z.string().nullish(),
                    metadata: z.object({ callery_lifetime_owner: z.string() }) }), `/customers/${id}`);
                assertIdentity(row.business_id, merchantAccount);
                assertIdentity(row.customer_id, id);
                if (row.blocked_at || row.metadata.callery_lifetime_owner !== accountKey) {
                    throw new PaymentProviderError('invalid_response', 'The Dodo customer does not match the reviewed Lifetime owner.');
                }
            },
        },
        async previewImmediatePlanChange(input) {
            const id = resourceId('subscription', input.subscription);
            const target = resourceId('offer', input.targetOffer);
            resourceId('customer', input.customer);
            const result = await request(DodoPlanChangePreview, `/subscriptions/${id}/change-plan/preview`, 'POST', {
                product_id: target, quantity: 1, effective_at: 'immediately',
                proration_billing_mode: 'prorated_immediately_keep_cycle', on_payment_failure: 'prevent_change',
            }, false);
            return normalizeDodoPlanChangePreview(result, input, brandId);
        },
        paymentHistory: { list: listPayments },
        refunds: {
            quotePartial,
            ...(environment === 'test' ? { async createPartial(target: PartialRefundTarget & Pick<FullRefundRequest, 'operationId'> & { lineItemId: string }) {
                if (!ID.safeParse(target.operationId).success || !ID.safeParse(target.lineItemId).success) {
                    throw new PaymentProviderError('preflight_failed', 'The partial return operation and original line are required.');
                }
                const quote = await beforeWrite(() => quotePartial(target));
                if (quote.lineItemId !== target.lineItemId) {
                    throw new PaymentProviderError('preflight_failed', 'The approved refund line has changed.');
                }
                const row = await request(ManagedRefundDetail, '/refunds', 'POST', {
                    payment_id: target.payment.id, currency: 'USD',
                    items: [{ item_id: target.lineItemId, amount: target.amount.amountMinor, tax_inclusive: true }],
                    metadata: { callery_refund_operation: target.operationId, callery_refund_line_item: target.lineItemId },
                });
                if (row.brand_id !== brandId || row.business_id !== merchantAccount || row.payment_id !== target.payment.id
                    || row.customer.customer_id !== target.customer.id || row.metadata.callery_refund_operation !== target.operationId
                    || row.metadata.callery_refund_line_item !== target.lineItemId || !row.is_partial
                    || row.amount != null && (row.amount !== target.amount.amountMinor || row.currency !== 'USD')) {
                    throw new PaymentProviderError('uncertain', 'Dodo returned a partial refund outside the approved payment scope or value.');
                }
                return externalReference(scope, 'refund', row.refund_id);
            } } : {}),
            ...(canCreateFullRefund ? { async createFull({ payment, customer, operationId }: FullRefundRequest) {
                if (environment === 'live' && Date.parse(refundPolicy!.validUntil) <= (transport.now ?? Date.now)()) {
                    throw new PaymentProviderError('preflight_failed', 'The live wallet refund acceptance has expired.');
                }
                const paymentId = resourceId('payment', payment), customerId = resourceId('customer', customer);
                if (!ID.safeParse(operationId).success) throw new PaymentProviderError('invalid_request', 'The refund operation ID is invalid.');
                const row = await request(ManagedRefundDetail, '/refunds', 'POST', { payment_id: paymentId, metadata: { callery_refund_operation: operationId } });
                if (row.brand_id !== brandId || row.business_id !== merchantAccount || row.payment_id !== paymentId
                    || row.customer.customer_id !== customerId || row.metadata.callery_refund_operation !== operationId || row.is_partial) {
                    throw new PaymentProviderError('uncertain', 'Dodo returned a refund outside the approved payment scope.');
                }
                return externalReference(scope, 'refund', row.refund_id);
            } } : {}),
            async listForPayment({ payment, customer, since }) {
                const paymentId = resourceId('payment', payment), customerId = resourceId('customer', customer);
                const refs = new Set<string>();
                for (let page = 0; page < 3; page++) {
                    const query = pageQuery(20, page);
                    query.set('customer_id', customerId);
                    query.set('created_at_gte', since.toISOString());
                    const { items } = await request(RefundList, `/refunds?${query}`);
                    for (const row of items) if (row.business_id === merchantAccount && row.payment_id === paymentId) refs.add(row.refund_id);
                    if (items.length < 20) break;
                }
                return [...refs].map(id => externalReference(scope, 'refund', id));
            },
            async retrieve(ref) {
                const id = resourceId('refund', ref);
                const row = await request(ManagedRefundDetail, `/refunds/${id}`);
                if (row.brand_id !== brandId || row.business_id !== merchantAccount || row.refund_id !== id) {
                    throw new PaymentProviderError('invalid_response', 'The refund does not belong to this Dodo connection.');
                }
                const operationId = ID.safeParse(row.metadata.callery_refund_operation);
                const lineItemId = ID.safeParse(row.metadata.callery_refund_line_item);
                return { refund: ref, payment: externalReference(scope, 'payment', row.payment_id),
                    customer: externalReference(scope, 'customer', row.customer.customer_id),
                    ...(operationId.success ? { operationId: operationId.data } : {}),
                    ...(lineItemId.success ? { lineItemId: lineItemId.data } : {}),
                    full: !row.is_partial, ...(row.amount != null && row.currency ? { amount: { amountMinor: row.amount, currency: row.currency } } : {}),
                    status: reversalStatus('refund', row.status) };
            },
        },
        reversalHistory: {
            partition: brandId,
            async list({ kind, from, to, limit, page }) {
                const query = pageQuery(limit, page);
                if (!Number.isFinite(from.valueOf()) || !Number.isFinite(to.valueOf()) || from >= to) {
                    throw new PaymentProviderError('invalid_request', 'Invalid Dodo reversal history range.');
                }
                query.set('created_at_gte', from.toISOString());
                query.set('created_at_lte', to.toISOString());
                const items = kind === 'refund'
                    ? (await request(RefundList, `/refunds?${query}`)).items.map(row => ({ ...row, id: row.refund_id }))
                    : (await request(DisputeList, `/disputes?${query}`)).items.map(row => ({ ...row, id: row.dispute_id }));
                const candidates = items.map(row => {
                    assertIdentity(row.business_id, merchantAccount);
                    const createdAt = Date.parse(row.created_at);
                    if (createdAt < from.valueOf() || createdAt > to.valueOf()) {
                        throw new PaymentProviderError('invalid_response', 'Dodo returned a reversal outside the requested time range.');
                    }
                    return { reference: externalReference(scope, kind, row.id), payment: externalReference(scope, 'payment', row.payment_id),
                        createdAt: new Date(createdAt).toISOString() };
                });
                return { candidates, ...(items.length === limit ? { nextPage: page + 1 } : {}) };
            },
            async retrieve(candidate) {
                const kind = candidate.reference.kind;
                const id = resourceId(kind, candidate.reference);
                const paymentId = resourceId('payment', candidate.payment);
                const row = kind === 'refund'
                    ? await request(RefundDetail, `/refunds/${id}`).then(refund => ({ ...refund, id: refund.refund_id, currentStatus: refund.status }))
                    : await request(DisputeDetail, `/disputes/${id}`).then(dispute => ({ ...dispute, id: dispute.dispute_id, currentStatus: dispute.dispute_status }));
                assertIdentity(row.id, id);
                assertIdentity(row.business_id, merchantAccount);
                assertIdentity(row.payment_id, paymentId);
                if (Date.parse(row.created_at) !== Date.parse(candidate.createdAt)) {
                    throw new PaymentProviderError('invalid_response', 'Dodo returned a reversal with a different creation time.');
                }
                // The documented list endpoints cover the business. Only look
                // up payments after the reversal itself establishes its brand.
                if (row.brand_id !== brandId) return null;
                return { customer: externalReference(scope, 'customer', row.customer.customer_id), status: reversalStatus(kind, row.currentStatus) };
            },
        },
        async startCheckout(input) {
            const product = resourceId('offer', input.offer);
            assertCheckoutPolicy(input, product);
            const existing = 'id' in input.customer;
            const customer = 'id' in input.customer ? { customer_id: resourceId('customer', input.customer) } : input.customer;
            const mandate = input.purpose === 'funding_authorization', topup = input.purpose === 'wallet_topup';
            const zeroBase = input.purpose === 'subscription' && input.usageMeters && input.price.amountMinor === 0;
            if (topup && config.manualWalletTopupsEnabled !== true) {
                throw new PaymentProviderError('unsupported', 'Manual usage funding requires verified Dodo checkout balance settings.');
            }
            if (mandate && (!config.automaticTopupsEnabled || !existing)) {
                throw new PaymentProviderError('unsupported', 'Automatic usage funding requires a supported existing billing customer.');
            }
            if (!Minor.safeParse(input.price.amountMinor).success || input.price.currency !== 'USD'
                || (mandate ? input.price.amountMinor !== 0 : input.price.amountMinor === 0 && (!zeroBase || !existing))) {
                throw new PaymentProviderError('invalid_request', 'Invalid purchase amount or currency.');
            }
            const returnUrl = checkUrl(input.returnUrl, appOrigin, 'invalid_request');
            const cancelUrl = checkUrl(input.cancelUrl, appOrigin, 'invalid_request');
            const metadata = correlation(input.operationId, input.purpose);
            await beforeWrite(() => verifyOffer(input));
            assertNewCollection();
            return startHostedCheckout({
                product_cart: [{ product_id: product, quantity: 1, ...(topup ? { amount: input.price.amountMinor } : {}) }],
                customer, billing_currency: 'USD', confirm: false,
                feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: !existing },
                return_url: returnUrl, cancel_url: cancelUrl, metadata,
                ...(mandate ? {
                    allowed_payment_method_types: ['credit', 'debit'],
                    subscription_data: { on_demand: { mandate_only: true } },
                } : {}),
            });
        },
        async retrieveCheckout(ref) {
            const id = resourceId('checkout', ref);
            const checkout = await request(Checkout, `/checkouts/${id}`);
            assertIdentity(checkout.id, id);
            // Dodo's unconfirmed hosted sessions expire after 24 hours. Leave
            // extra time for clock skew and require no indication of any payment.
            // https://docs.dodopayments.com/developer-resources/checkout-session
            const deadline = checkout.created_at && Date.parse(checkout.created_at) + HOSTED_CHECKOUT_VALIDITY_MS;
            const expired = deadline && checkout.payment_id == null && checkout.payment_status == null
                && (transport.now ?? Date.now)() >= deadline;
            return {
                checkout: ref, status: expired ? 'canceled' : checkout.payment_status ? paymentStatus(checkout.payment_status) : 'pending',
                ...(deadline ? { expiresAt: new Date(deadline).toISOString() } : {}),
                ...(expired ? { closedWithoutPayment: true } : {}),
                ...(checkout.payment_id ? { payment: externalReference(scope, 'payment', checkout.payment_id) } : {}),
            };
        },
        async retrievePayment(ref) {
            const id = resourceId('payment', ref);
            const row = await request(Payment, `/payments/${id}`);
            assertIdentity(row.payment_id, id);
            assertIdentity(row.business_id, merchantAccount);
            assertIdentity(row.brand_id, brandId);
            const postpaidIntent = readPostpaidCorrelation(row.metadata);
            const intent = postpaidIntent ? undefined : readCorrelation(row.metadata);
            const kind = postpaidIntent ? postpaidPaymentKind(row, postpaidIntent) : paymentKind(row, intent);
            const status = paymentStatus(row.status);
            const initialPurchase = (intent?.purpose === 'wallet_topup' || intent?.purpose === 'lifetime')
                ? row.charge_type == null : intent?.purpose === 'subscription' && kind === 'subscription_start';
            const setupAuthorization = kind === 'authorization' && postpaidIntent?.purpose === 'setup';
            const canContinue = setupAuthorization || !row.is_update_payment_method && (postpaidIntent
                ? kind === 'on_demand' : row.checkout_session_id && initialPurchase);
            const hasAuthorization = kind === 'on_demand' || (kind === 'authorization' && postpaidIntent !== undefined)
                || intent?.purpose === 'funding_authorization';
            let customerActionUrl: string | undefined;
            let originalCheckoutLink = false;
            if (canContinue && !row.includes_usage && !row.is_multi_subscription
                && (status === 'failed' || status === 'canceled' || status === 'action_required') && typeof row.payment_link === 'string') {
                // Checkout Sessions are single-use. A payment-specific link
                // may still let the same customer continue the same payment.
                // https://docs.dodopayments.com/developer-resources/handle-payment-failures
                try {
                    const link = checkUrl(row.payment_link, checkoutOrigin, 'invalid_response');
                    originalCheckoutLink = Boolean(row.checkout_session_id && new URL(link).pathname.replace(/\/$/, '') === `/session/${row.checkout_session_id}`);
                    if (!originalCheckoutLink) customerActionUrl = link;
                } catch { /* An unverified link must not hide the payment status. */ }
            }
            const changeId = ID.safeParse(row.metadata.callery_plan_change_id);
            const netAmountAvailable = row.tax != null && row.tax <= row.total_amount;
            const refundDetails = row.refunds.flatMap(refund => {
                if (!refund.refund_id || refund.payment_id !== id || refund.business_id !== merchantAccount) return [];
                const full = refund.is_partial === false && refund.amount === row.total_amount && refund.currency === row.currency;
                const amount = full && netAmountAvailable && row.tax != null ? row.total_amount - row.tax
                    : row.tax === 0 && refund.amount != null && refund.currency === row.currency ? refund.amount : undefined;
                return [{
                    reference: externalReference(scope, 'refund', refund.refund_id), status: reversalStatus('refund', refund.status),
                    ...(typeof amount === 'number' ? { amount: { amountMinor: amount, currency: row.currency } } : {}),
                    ...(full ? { full: true as const } : {}),
                }];
            });
            const disputeDetails = row.disputes.flatMap(dispute =>
                dispute.dispute_id && dispute.payment_id === id && dispute.business_id === merchantAccount ? [{
                    reference: externalReference(scope, 'dispute', dispute.dispute_id), status: reversalStatus('dispute', dispute.dispute_status),
                }] : []);
            const reversalDetails = [...refundDetails, ...disputeDetails];
            const reversalState = reversals(row);
            const postpaidChargeNoContinuation = postpaidIntent?.purpose === 'charge' && kind === 'on_demand'
                && (status === 'failed' || status === 'canceled') && row.payment_link == null;
            const postpaidRetryable = postpaidChargeNoContinuation && status === 'failed' && reversalState === 'none' && row.error_code != null
                && POSTPAID_TRANSIENT_DECLINES.has(row.error_code.toUpperCase());
            const servicePeriods = status === 'succeeded' && ['subscription_start', 'renewal', 'plan_change'].includes(kind)
                ? row.service_periods.map(period => {
                    if (!row.subscription_ids.includes(period.subscription_id) || Date.parse(period.starts_at) >= Date.parse(period.ends_at)) {
                        throw new PaymentProviderError('invalid_response', 'Dodo Payments returned inconsistent service dates.');
                    }
                    return {
                        subscription: externalReference(scope, 'subscription', period.subscription_id),
                        startsAt: period.starts_at, endsAt: period.ends_at,
                        ...(period.proration_factor !== undefined ? { prorationFactor: period.proration_factor } : {}),
                    };
                })
                : [];
            return {
                payment: ref, customer: externalReference(scope, 'customer', row.customer.customer_id),
                ...(row.subscription_id && row.subscription_ids.length === 1 && row.subscription_ids[0] === row.subscription_id
                    && ['subscription_start', 'renewal', 'plan_change'].includes(kind)
                    ? { subscription: externalReference(scope, 'subscription', row.subscription_id) } : {}),
                ...(row.checkout_session_id ? { checkout: externalReference(scope, 'checkout', row.checkout_session_id) } : {}),
                ...(row.subscription_id && hasAuthorization
                    ? { authorization: externalReference(scope, 'authorization', row.subscription_id) } : {}),
                status, ...(customerActionUrl ? { customerActionUrl } : {}), total: { currency: row.currency, amountMinor: row.total_amount },
                ...(row.created_at ? { createdAt: row.created_at } : {}),
                ...(row.invoice_id ? { invoiceReference: row.invoice_id } : {}),
                ...(row.tax != null ? { taxMinor: row.tax } : {}),
                ...(netAmountAvailable && row.tax != null ? { netMinor: row.total_amount - row.tax } : {}),
                ...(row.includes_usage ? { includesUsage: true } : {}),
                correlation: intent, ...(postpaidIntent ? { postpaidCorrelation: postpaidIntent } : {}),
                ...(setupAuthorization && (status === 'failed' || status === 'canceled') && (row.payment_link == null || originalCheckoutLink)
                    ? { postpaidSetupNoContinuation: true as const } : {}),
                ...(postpaidChargeNoContinuation ? { postpaidChargeNoContinuation: true as const } : {}),
                ...(postpaidRetryable ? { postpaidRetryable: true as const } : {}),
                kind, products: (row.product_cart ?? []).map(product => ({
                    offer: externalReference(scope, 'offer', product.product_id), quantity: product.quantity,
                })),
                ...(changeId.success ? { planChangeOperationId: changeId.data } : {}),
                servicePeriods, reversals: reversalState, ...(reversalDetails.length ? { reversalDetails } : {}),
            };
        },
        async verifyWebhook(input) {
            const { eventId, event } = verifyDodoWebhook(input, secret, (transport.now ?? Date.now)());
            if (event.business_id !== merchantAccount || (event.data.brand_id != null && event.data.brand_id !== brandId)) {
                throw new PaymentProviderError('invalid_webhook', 'Dodo Payments webhook belongs to a different merchant or brand.');
            }
            const normalized = { ...scope, eventId, occurredAt: event.timestamp, providerEventType: event.type };
            const payment = ID.safeParse(event.data.payment_id), subscription = ID.safeParse(event.data.subscription_id);
            const refund = ID.safeParse(event.data.refund_id), dispute = ID.safeParse(event.data.dispute_id);
            if (event.type.startsWith('payment.') && payment.success) {
                return { ...normalized, resource: externalReference(scope, 'payment', payment.data) };
            }
            if (event.type.startsWith('subscription.') && subscription.success) {
                const kind = event.data.on_demand === true ? 'authorization' : 'subscription';
                return { ...normalized, resource: externalReference(scope, kind, subscription.data) };
            }
            if (event.type.startsWith('refund.') && refund.success && payment.success) {
                return { ...normalized, resource: externalReference(scope, 'refund', refund.data), relatedPayment: externalReference(scope, 'payment', payment.data),
                    reversalStatus: reversalStatus('refund', String(event.data.status ?? event.type.slice('refund.'.length))) };
            }
            if (event.type.startsWith('dispute.') && dispute.success && payment.success) {
                return { ...normalized, resource: externalReference(scope, 'dispute', dispute.data), relatedPayment: externalReference(scope, 'payment', payment.data),
                    reversalStatus: reversalStatus('dispute', String(event.data.dispute_status ?? event.type.replace('.', '_'))) };
            }
            return normalized;
        },
        recurring: {
            async retrieve(ref) {
                return subscriptionSnapshot(await getSubscription(resourceId('subscription', ref), false));
            },
            verifyMeteredSubscription,
            findMeteredSubscription,
            verifyMeteredRenewal,
            verifyZeroMeteredRenewal,
            async inspectZeroCashRenewal(target, ref) {
                const id = resourceId('invoice', ref);
                const subscriptionId = resourceId('subscription', target.subscription);
                const customerId = resourceId('customer', target.customer);
                const offerId = resourceId('offer', target.offer);
                const starts = Date.parse(target.startsAt), ends = Date.parse(target.endsAt);
                if (!Number.isFinite(starts) || !Number.isFinite(ends) || starts >= ends || target.principal.currency.toUpperCase() !== 'USD'
                    || !Minor.safeParse(target.principal.amountMinor).success || target.principal.amountMinor <= 0) {
                    throw new PaymentProviderError('invalid_request', 'The saved USD renewal terms are invalid.');
                }
                const invoice = await request(DodoZeroCashRenewalInvoice, `/billing/invoices/${id}`);
                assertIdentity(invoice.invoice_id, id);
                assertIdentity(invoice.business_id, merchantAccount);
                assertIdentity(invoice.customer.customer_id, customerId);
                const finalized = Date.parse(invoice.finalized_at ?? '');
                if (invoice.status !== 'paid' || !invoice.finalized_at || finalized < Date.parse(invoice.created_at)
                    || finalized < starts || finalized >= ends) {
                    return { state: 'needs_review', reason: 'invoice_not_finalized_paid' };
                }
                if (invoice.amount_due || invoice.amount_paid || invoice.amount_refunded || invoice.retry_count
                    || invoice.tags.length || invoice.refund_ids.length || invoice.payments?.length) {
                    return { state: 'needs_review', reason: 'invoice_charge_or_reversal' };
                }
                if (!matchesDodoZeroCashRenewal(invoice, id, target)) {
                    return { state: 'needs_review', reason: 'invoice_contract_mismatch' };
                }
                const current = await getSubscription(subscriptionId, false);
                if (current.customer.customer_id !== customerId || current.product_id !== offerId || current.quantity !== 1
                    || current.billing_mode !== 'normal' || current.currency !== 'USD' || current.scheduled_change || current.cancel_at_next_billing_date
                    || current.payment_frequency_count !== 1 || current.payment_frequency_interval !== (target.interval === 'month' ? 'Month' : 'Year')
                    || subscriptionStatus(current.status) !== 'active' || Date.parse(current.next_billing_date) !== ends
                    || Date.parse(current.previous_billing_date ?? '') !== starts
                    || current.addons?.length !== 0 || current.meters?.length !== 0
                    || current.credit_entitlement_cart?.length !== 0 || current.meter_credit_entitlement_cart?.length !== 0) {
                    return { state: 'needs_review', reason: 'subscription_mismatch' };
                }
                const coverage = dodoZeroCashCoverage(invoice, target);
                if (!coverage) return { state: 'needs_review', reason: 'coverage_unverified' };
                const { amountMinor } = coverage;
                const amount = { currency: 'USD', amountMinor };
                if (coverage.kind === 'discount') {
                    const discount = await request(DodoRenewalDiscount, `/discounts/${coverage.discountId}`);
                    if (!verifiesDodoFullRenewalDiscount(discount, coverage.discountId, target, invoice.finalized_at)) {
                        return { state: 'needs_review', reason: 'coverage_unverified' };
                    }
                }
                return {
                    state: 'evidence_verified', reviewReason: 'invoice_origin_unverified', invoice: ref, finalizedAt: invoice.finalized_at,
                    subscription: target.subscription, offer: target.offer, period: { startsAt: target.startsAt, endsAt: target.endsAt },
                    principal: { currency: 'USD', amountMinor: target.principal.amountMinor },
                    cash: { currency: 'USD', amountMinor: 0 }, preCreditTotal: { currency: 'USD', amountMinor: invoice.total_amount },
                    coverage: coverage.kind === 'provider_credit' ? { kind: coverage.kind, amount }
                        : { kind: coverage.kind, discountId: coverage.discountId, amount },
                };
            },
            async verifyVoidedRenewal(payment, subscription) {
                const paymentId = resourceId('payment', payment.payment);
                const subscriptionId = resourceId('subscription', subscription);
                const customerId = resourceId('customer', payment.customer);
                if (!payment.invoiceReference || !ID.safeParse(payment.invoiceReference).success || payment.kind !== 'renewal'
                    || (payment.status !== 'failed' && payment.status !== 'canceled')) return false;
                const invoice = await request(DodoRenewalInvoice, `/billing/invoices/${payment.invoiceReference}`);
                return invoice.invoice_id === payment.invoiceReference && invoice.business_id === merchantAccount
                    && invoice.customer.customer_id === customerId && invoice.subscription_ids.length === 1 && invoice.subscription_ids[0] === subscriptionId
                    && invoice.billing_mode === 'normal' && invoice.collection_method === 'auto_charge' && invoice.currency === payment.total.currency
                    && invoice.status === 'void' && invoice.amount_due === 0 && invoice.amount_paid === 0 && invoice.amount_refunded === 0 && invoice.credits === 0
                    && invoice.lines.length === 1 && invoice.lines[0].subscription_id === subscriptionId && invoice.lines[0].kind === 'subscription'
                    && new Set(invoice.payments.map(attempt => attempt.payment_id)).size === invoice.payments.length
                    && invoice.payments.every(attempt => attempt.status === 'failed' || attempt.status === 'cancelled')
                    && invoice.payments.some(attempt => attempt.payment_id === paymentId && attempt.amount === payment.total.amountMinor
                        && attempt.status === (payment.status === 'failed' ? 'failed' : 'cancelled'));
            },
            async verifyDiscountedRenewal(target, payment) {
                const paymentId = resourceId('payment', payment.payment);
                const subscriptionId = resourceId('subscription', target.subscription);
                const customerId = resourceId('customer', target.customer);
                const offerId = resourceId('offer', target.offer);
                const starts = Date.parse(target.startsAt), ends = Date.parse(target.endsAt);
                if (!ID.safeParse(payment.invoiceReference).success || !Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts
                    || resourceId('customer', payment.customer) !== customerId || payment.status !== 'succeeded'
                    || payment.kind !== 'renewal' || payment.includesUsage || payment.reversals !== 'none') return false;
                const row = await request(Payment, `/payments/${paymentId}`);
                assertIdentity(row.payment_id, paymentId);
                assertIdentity(row.business_id, merchantAccount);
                assertIdentity(row.brand_id, brandId);
                assertIdentity(row.customer.customer_id, customerId);
                const [period] = row.service_periods, intent = readCorrelation(row.metadata);
                if (!row.invoice_id || row.invoice_id !== payment.invoiceReference || row.status !== 'succeeded' || row.includes_usage
                    || paymentKind(row, intent) !== 'renewal' || (intent && intent.purpose !== 'subscription')
                    || row.metadata.callery_plan_change_id || row.checkout_session_id || reversals(row) !== 'none'
                    || row.subscription_id !== subscriptionId || row.subscription_ids.length !== 1 || row.subscription_ids[0] !== subscriptionId
                    || row.service_periods.length !== 1 || period.subscription_id !== subscriptionId
                    || Date.parse(period.starts_at) !== starts || Date.parse(period.ends_at) !== ends
                    || !/^1(?:\.0+)?$/.test(period.proration_factor ?? '')
                    || row.tax == null || row.total_amount !== payment.total.amountMinor || row.currency !== payment.total.currency
                    || row.tax !== payment.taxMinor || (row.product_cart?.length && (row.product_cart.length !== 1
                        || row.product_cart[0].product_id !== offerId || row.product_cart[0].quantity !== 1))) return false;
                const current = await getSubscription(subscriptionId, false);
                if (current.customer.customer_id !== customerId || current.product_id !== offerId || current.quantity !== 1
                    || current.billing_mode !== 'normal' || current.currency !== row.currency || current.scheduled_change
                    || current.payment_frequency_count !== 1 || current.payment_frequency_interval !== (target.interval === 'month' ? 'Month' : 'Year')
                    || subscriptionStatus(current.status) !== 'active' || Date.parse(current.next_billing_date) < ends
                    || current.addons?.length !== 0 || current.meters?.length !== 0
                    || current.credit_entitlement_cart?.length !== 0 || current.meter_credit_entitlement_cart?.length !== 0) return false;
                const invoice = await request(DodoPaidRenewalInvoice, `/billing/invoices/${row.invoice_id}`);
                return isDodoPaidDiscountedRenewalInvoice(invoice, target, payment, row.discounts);
            },
            async cancelAtPeriodEnd(ref) {
                const id = resourceId('subscription', ref);
                const current = await getSubscription(id, false);
                if (current.cancel_at_next_billing_date || subscriptionStatus(current.status) === 'ended') return subscriptionSnapshot(current);
                const updated = await request(Subscription, `/subscriptions/${id}`, 'PATCH', { cancel_at_next_billing_date: true });
                if (updated.subscription_id !== id || updated.brand_id !== brandId || updated.on_demand || !updated.cancel_at_next_billing_date) {
                    throw new PaymentProviderError('uncertain', 'Dodo Payments has not confirmed the requested cancellation.');
                }
                return subscriptionSnapshot(updated);
            },
        },
        renewalRecovery: {
            async quote(target) {
                const subscriptionId = resourceId('subscription', target.subscription);
                const customerId = resourceId('customer', target.customer);
                if (!await canVerifyRenewalSubscription(target)) return { state: 'unavailable' };
                const query = pageQuery(12, 0);
                query.set('brand_id', brandId);
                query.set('customer_id', customerId);
                query.set('subscription_id', subscriptionId);
                query.set('created_at_gte', target.startsAt);
                query.set('status', 'failed');
                const { items } = await request(PaymentList, `/payments?${query}`);
                if (items.length >= 12) return { state: 'unavailable' };
                const candidates = await Promise.all(items.map(async item => {
                    assertIdentity(item.brand_id, brandId);
                    assertIdentity(item.customer.customer_id, customerId);
                    const payment = await verifiedRenewalPayment(item.payment_id, target);
                    return payment.invoice_id ? { payment: item.payment_id, invoice: payment.invoice_id } : undefined;
                }));
                const linked = candidates.filter(candidate => candidate !== undefined);
                const invoices = [...new Set(linked.map(row => row.invoice))];
                if (invoices.length !== 1) return { state: 'unavailable' };
                const invoice = await renewalInvoice(target, invoices[0]);
                const failed = invoice.payments.find(row => row.status === 'failed'
                    && linked.some(candidate => candidate.payment === row.payment_id && candidate.invoice === invoice.invoice_id));
                if (!failed || !openRenewal(invoice)) return { state: 'unavailable' };
                const state = await request(RetryState, `/payments/${failed.payment_id}/retry`);
                if (state.next_automatic_retry_at) return { state: 'automatic', at: state.next_automatic_retry_at };
                if (!state.can_retry || state.sends_used >= state.sends_allowed
                    || (state.retry_available_at && Date.parse(state.retry_available_at) > (transport.now ?? Date.now)())) {
                    return state.sends_used < state.sends_allowed && state.retry_available_at
                        ? { state: 'cooldown', at: state.retry_available_at } : { state: 'unavailable' };
                }
                return { state: 'ready', quote: {
                    invoice: externalReference(scope, 'invoice', invoice.invoice_id),
                    failedPayment: externalReference(scope, 'payment', failed.payment_id),
                    due: { amountMinor: invoice.amount_due, currency: invoice.currency }, sendsUsed: state.sends_used,
                } };
            },
            async retry(target, quote) {
                assertNewCollection();
                if (environment !== 'test') throw new PaymentProviderError('unsupported', 'Manual renewal retry requires sandbox acceptance.');
                const invoiceId = resourceId('invoice', quote.invoice);
                const id = resourceId('payment', quote.failedPayment);
                await beforeWrite(async () => {
                    if (!await canVerifyRenewalSubscription(target)) throw new PaymentProviderError('invalid_request', 'The subscription is not eligible for a manual retry.');
                    const payment = await verifiedRenewalPayment(id, target);
                    const invoice = await renewalInvoice(target, invoiceId);
                    const state = await request(RetryState, `/payments/${id}/retry`);
                    if (payment.invoice_id !== invoiceId || !invoice.payments.some(row => row.payment_id === id && row.status === 'failed')
                        || !openRenewal(invoice) || invoice.amount_due !== quote.due.amountMinor || invoice.currency !== quote.due.currency
                        || !state.can_retry || state.sends_used !== quote.sendsUsed || state.sends_used >= state.sends_allowed || state.next_automatic_retry_at
                        || (state.retry_available_at && Date.parse(state.retry_available_at) > (transport.now ?? Date.now)())) {
                        throw new PaymentProviderError('invalid_request', 'The renewal changed. Review the current balance before trying again.');
                    }
                });
                assertNewCollection();
                const attempt = await request(RenewalRetryResult, `/payments/${id}/retry`, 'POST');
                if (attempt.invoice_id !== invoiceId || attempt.payment_id === id || attempt.sends_used !== quote.sendsUsed + 1) {
                    throw new PaymentProviderError('uncertain', 'Dodo has not confirmed the renewal retry. The original invoice will be checked.');
                }
                return externalReference(scope, 'payment', attempt.payment_id);
            },
            async inspect(target, ref) {
                const invoice = await renewalInvoice(target, resourceId('invoice', ref));
                return {
                    paid: invoice.status === 'paid' && invoice.amount_due === 0 && invoice.amount_paid === invoice.total_amount,
                    payments: invoice.payments.map(row => ({
                        ref: externalReference(scope, 'payment', row.payment_id), status: paymentStatus(row.status),
                    })),
                };
            },
        },
        scheduledPlanChanges: {
            async schedule({ subscription, offer, operationId, fullRenewal }) {
                assertNewCollection();
                const id = resourceId('subscription', subscription);
                const product = resourceId('offer', offer);
                if (fullRenewal && environment !== 'test') {
                    throw new PaymentProviderError('unsupported', 'This full renewal change requires sandbox acceptance.');
                }
                if (environment === 'live') {
                    const approved = approvedOffer(product);
                    if (!policy?.scheduledPlanChanges || approved?.purpose !== 'subscription' || approved.interval !== 'month') {
                        throw new PaymentProviderError('unsupported', 'This Dodo plan change is outside the accepted launch publication.');
                    }
                    await beforeWrite(() => verifyOffer(approved));
                }
                if (!ID.safeParse(operationId).success) throw new PaymentProviderError('invalid_request', 'Invalid plan change identity.');
                const prior = await beforeWrite(() => getSubscription(id, false));
                if (prior.status !== 'active' || prior.cancel_at_next_billing_date || prior.scheduled_change || prior.product_id === product) {
                    throw new PaymentProviderError('invalid_request', 'The subscription cannot schedule this plan change.');
                }
                if (fullRenewal) {
                    const source = resourceId('offer', fullRenewal.sourceOffer);
                    const customer = resourceId('customer', fullRenewal.customer);
                    const intendedRenewal = Date.parse(fullRenewal.effectiveAt);
                    const sourceFrequency = fullRenewal.from === 'year' ? 'Year' : 'Month';
                    if ((fullRenewal.from !== 'year' && fullRenewal.to !== 'year')
                        || intendedRenewal !== Date.parse(prior.next_billing_date) || prior.product_id !== source
                        || prior.customer.customer_id !== customer || prior.billing_mode !== 'normal' || !prior.has_payment_method
                        || prior.currency !== 'USD' || prior.payment_frequency_interval !== sourceFrequency || prior.payment_frequency_count !== 1
                        || prior.quantity !== 1 || prior.discounts?.length || prior.discount_id || prior.addons?.length !== 0
                        || prior.meters?.length !== 0 || prior.credit_entitlement_cart?.length !== 0 || prior.meter_credit_entitlement_cart?.length !== 0) {
                        throw new PaymentProviderError('invalid_request', 'The source is not an eligible paid test subscription for this renewal change.');
                    }
                    await beforeWrite(() => verifyOffer({ offer, price: fullRenewal.targetPrice, interval: fullRenewal.to, purpose: 'subscription' }));
                    if (intendedRenewal <= (transport.now ?? Date.now)() + RENEWAL_SCHEDULE_MARGIN_MS) {
                        throw new PaymentProviderError('invalid_request', 'The intended renewal is too close to schedule this change.');
                    }
                } else if (prior.payment_frequency_interval === 'Year') {
                    throw new PaymentProviderError('unsupported', 'Annual subscriptions require a verified full renewal change.');
                }
                const noImmediatePayment = z.object({
                    payment_id: z.null().optional(), payment_link: z.null().optional(), client_secret: z.null().optional(),
                    refund_id: z.null().optional(), invoice_id: z.null().optional(),
                });
                assertNewCollection();
                await request(noImmediatePayment, `/subscriptions/${id}/change-plan`, 'POST', {
                    product_id: product, quantity: 1, effective_at: 'next_billing_date',
                    proration_billing_mode: fullRenewal ? 'full_immediately' : 'do_not_bill', on_payment_failure: 'prevent_change',
                    metadata: { callery_plan_change_id: operationId },
                });
                const updated = await getSubscription(id, false).catch(() => null);
                const change = updated?.scheduled_change;
                if (!updated || updated.product_id !== prior.product_id || updated.customer.customer_id !== prior.customer.customer_id
                    || Date.parse(updated.next_billing_date) !== Date.parse(prior.next_billing_date)
                    || change?.product_id !== product || change.quantity !== 1 || change.addons?.length
                    || Date.parse(change.effective_at) !== Date.parse(prior.next_billing_date)) {
                    throw new PaymentProviderError('uncertain', 'Dodo Payments has not confirmed the scheduled plan change.');
                }
                return subscriptionSnapshot(updated);
            },
            async cancel(ref, expectedChangeId) {
                const id = resourceId('subscription', ref);
                const prior = await beforeWrite(() => getSubscription(id, false));
                if (!prior.scheduled_change) return subscriptionSnapshot(prior);
                if (expectedChangeId && prior.scheduled_change.id !== expectedChangeId) {
                    throw new PaymentProviderError('invalid_request', 'The provider has a different scheduled plan change.');
                }
                await request(z.undefined(), `/subscriptions/${id}/change-plan/scheduled`, 'DELETE');
                const updated = await getSubscription(id, false).catch(() => null);
                if (!updated || updated.scheduled_change) {
                    throw new PaymentProviderError('uncertain', 'Dodo Payments has not confirmed scheduled plan removal.');
                }
                return subscriptionSnapshot(updated);
            },
        },
        automaticTopups: {
            listAuthorizations(customer, since, limit = 20, page = 0) {
                return listAuthorizations(customer, since, limit, page, false);
            },
            async retrieve(ref) {
                const row = await getSubscription(resourceId('authorization', ref), true);
                return {
                    authorization: ref, customer: externalReference(scope, 'customer', row.customer.customer_id),
                    offer: externalReference(scope, 'offer', row.product_id),
                    status: authorizationReady(row) ? 'ready' : 'unavailable', correlation: readCorrelation(row.metadata),
                };
            },
            async charge({ operationId, authorization, customer, amount }) {
                assertNewCollection();
                if (!config.automaticTopupsEnabled) {
                    throw new PaymentProviderError('unsupported', 'New automatic usage funding charges are currently disabled.');
                }
                const id = resourceId('authorization', authorization);
                const customerId = resourceId('customer', customer);
                if (amount.currency !== 'USD' || !Minor.safeParse(amount.amountMinor).success || amount.amountMinor === 0) {
                    throw new PaymentProviderError('invalid_request', 'Invalid automatic usage funding amount.');
                }
                const current = await beforeWrite(() => getSubscription(id, true));
                if (!authorizationReady(current) || current.customer.customer_id !== customerId
                    || (environment === 'live' && current.product_id !== policy?.mandateProductId)) {
                    throw new PaymentProviderError('invalid_request', 'The automatic usage funding authorization is unavailable.');
                }
                return chargeAuthorization(id, amount.amountMinor, correlation(operationId, 'wallet_topup'));
            },
            async revoke(ref) {
                const id = resourceId('authorization', ref);
                const current = await getSubscription(id, true);
                await revokeAuthorization(id, current);
            },
        },
        ...(config.customerPortalEnabled ? { customerPortal: {
            async create(ref, returnUrl) {
                if (environment === 'live') assertNewCollection();
                const id = resourceId('customer', ref);
                const query = new URLSearchParams({ return_url: checkUrl(returnUrl, appOrigin, 'invalid_request'), send_email: 'false' });
                const row = await request(z.object({ link: z.string() }), `/customers/${id}/customer-portal/session?${query}`, 'POST');
                return checkUrl(row.link, portalOrigin, 'invalid_response');
            },
        } } : {}),
    };
}
