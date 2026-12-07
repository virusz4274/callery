import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from '../amounts';
import {
    assertProviderReference, externalReference, PaymentProviderError, type CheckoutRequest, type ExternalReference,
    type OperationCorrelation, type PaymentProviderAdapter, type PaymentReversal, type PaymentSnapshot, type PaymentStatus,
    type PostpaidOffer, type ProviderScope, type VerifyWebhookRequest,
} from './contract';

const ID = z.string().min(1).max(200).regex(/^[\w-]+$/);
const Timestamp = z.iso.datetime({ offset: true });
const Minor = z.number().int().nonnegative().max(MAX_PAYMENT_PRINCIPAL_MINOR);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Metadata = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const CreatedCheckout = z.object({ session_id: ID, checkout_url: z.unknown() });
const Checkout = z.object({ id: ID, created_at: Timestamp.optional(), payment_id: ID.nullish(), payment_status: z.string().nullish() });
const Customer = z.object({ customer_id: ID });
const ReversalIndex = z.object({ business_id: ID, payment_id: ID, created_at: Timestamp });
const RefundIndex = ReversalIndex.extend({ refund_id: ID });
const DisputeIndex = ReversalIndex.extend({ dispute_id: ID });
const RefundDetail = RefundIndex.extend({ brand_id: ID, customer: Customer, status: z.string() });
const DisputeDetail = DisputeIndex.extend({ brand_id: ID, customer: Customer, dispute_status: z.string() });
const RefundList = z.object({ items: z.array(RefundIndex) });
const DisputeList = z.object({ items: z.array(DisputeIndex) });
const Product = z.object({
    product_id: ID, business_id: ID, brand_id: ID, is_recurring: z.boolean(), credit_entitlements: z.array(z.unknown()),
    addons: z.array(ID).nullish(), entitlements: z.array(z.unknown()).optional(), pricing_mode: z.string().nullish(),
    price: z.object({
        type: z.string(), currency: Currency, price: Minor.optional(), tax_inclusive: z.boolean().nullish(),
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
    billing_mode: z.string().optional(), tax_inclusive: z.boolean().optional(), quantity: z.number().int().positive().optional(),
    currency: Currency.optional(), discounts: z.array(z.unknown()).nullish(), discount_id: ID.nullish(),
    addons: z.array(z.unknown()).optional(), meters: z.array(z.unknown()).optional(),
    credit_entitlement_cart: z.array(z.unknown()).optional(), meter_credit_entitlement_cart: z.array(z.unknown()).optional(),
    scheduled_change: z.object({ id: ID, product_id: ID, effective_at: Timestamp, quantity: z.number().int().positive(),
        addons: z.array(z.unknown()).optional() }).nullish(),
});
const PaymentList = z.object({
    items: z.array(z.object({ payment_id: ID, brand_id: ID, customer: Customer, metadata: Metadata.optional() })),
});
const SubscriptionList = z.object({
    items: z.array(z.object({ subscription_id: ID, customer: Customer, on_demand: z.boolean(), metadata: Metadata.optional() })),
});
const Payment = z.object({
    payment_id: ID, business_id: ID, brand_id: ID, customer: Customer, currency: Currency, total_amount: Minor,
    status: z.string().nullish(), tax: Minor.nullish(), checkout_session_id: ID.nullish(), metadata: Metadata,
    error_code: z.string().nullish(),
    subscription_id: ID.nullish(), subscription_ids: z.array(ID), is_multi_subscription: z.boolean(),
    includes_usage: z.boolean(), is_update_payment_method: z.boolean(), charge_type: z.string().nullish(),
    created_at: Timestamp.optional(), invoice_id: ID.nullish(), payment_link: z.unknown().optional(),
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
interface DodoConfiguration {
    merchantAccount: string;
    brandId: string;
    environment: ProviderScope['environment'];
    apiKey: string;
    webhookSecret: string;
    /** The canonical app origin for purchase and portal return URLs. */
    appOrigin: string;
    /** Portal actions also need to be restricted in the Dodo dashboard. */
    customerPortalEnabled?: boolean;
    newCollectionEnabled?: boolean;
    /** A live acceptance proof owns each allowed purchase and the exact principal. */
    collectionPolicy?: {
        offers: Array<Pick<CheckoutRequest, 'offer' | 'price'> & { purpose: 'lifetime' }>;
        postpaidOffers?: PostpaidOffer[];
        validUntil?: string;
    };
}

interface Transport {
    fetch?: typeof fetch;
    now?: () => number;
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

function readLifetimeCorrelation(metadata: z.infer<typeof Metadata>): OperationCorrelation | undefined {
    const id = ID.safeParse(metadata.callery_operation_id);
    if (id.success && metadata.callery_purpose === 'lifetime') return { operationId: id.data, purpose: 'lifetime' };
}

function lifetimeCorrelation(operationId: string) {
    if (!ID.safeParse(operationId).success) throw new PaymentProviderError('invalid_request', 'Invalid billing operation identity.');
    return { callery_operation_id: operationId, callery_purpose: 'lifetime' };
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

function oneTimePaymentKind(row: z.infer<typeof Payment>): PaymentSnapshot['kind'] {
    return row.charge_type == null && !row.subscription_id && row.subscription_ids.length === 0
        && !row.is_multi_subscription && !row.includes_usage && !row.is_update_payment_method
        && row.service_periods.length === 0 && row.product_cart?.length
        ? 'one_time' : 'unknown';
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

    function assertNewCollection() {
        const liveAccepted = config.newCollectionEnabled === true && policy
            && Date.parse(policy.validUntil ?? '') > (transport.now ?? Date.now)();
        if (config.newCollectionEnabled === false || (environment === 'live' && !liveAccepted)) {
            throw new PaymentProviderError('unsupported', 'New Dodo Payments collection is paused.');
        }
    }

    function assertLifetimeCheckoutPolicy(input: CheckoutRequest, productId: string) {
        assertNewCollection();
        if (input.purpose !== 'lifetime') {
            throw new PaymentProviderError('unsupported', 'Recurring Dodo checkout requires postpaid authorization.');
        }
        if (environment === 'test') return;
        if (!policy?.offers.some(approved => approved.offer.id === productId && approved.offer.kind === 'offer'
            && approved.offer.provider === scope.provider && approved.offer.merchantAccount === merchantAccount && approved.offer.environment === environment
            && approved.price.currency === input.price.currency && approved.price.amountMinor === input.price.amountMinor)) {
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
    async function request<T>(schema: z.ZodType<T>, path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: object): Promise<T> {
        const write = method !== 'GET';
        try {
            const result = await fetchRequest(`${apiOrigin}${path}`, {
                method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined,
            });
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

    async function getAuthorization(id: string) {
        const row = await request(Subscription, `/subscriptions/${id}`);
        assertIdentity(row.subscription_id, id);
        assertIdentity(row.brand_id, brandId);
        if (!row.on_demand) throw new PaymentProviderError('invalid_request', 'This subscription cannot be used for the requested billing operation.');
        return row;
    }

    async function verifyProduct(input: Pick<CheckoutRequest, 'offer' | 'price'>, recurring: boolean) {
        const id = resourceId('offer', input.offer);
        const product = await request(Product, `/products/${id}`);
        assertIdentity(product.product_id, id);
        assertIdentity(product.business_id, merchantAccount);
        assertIdentity(product.brand_id, brandId);
        const price = product.price;
        const priceType = recurring ? 'recurring_price' : 'one_time_price';
        if (product.is_recurring !== recurring || price.type !== priceType || price.currency !== input.price.currency
            || product.credit_entitlements.length || product.addons?.length || product.entitlements?.length
            || price.discount || price.discount_bps || price.purchasing_power_parity || price.trial_period_days
            || price.meters?.length || (recurring && (product.pricing_mode != null || price.zero_amount_payment_method_optional))) {
            throw new PaymentProviderError('invalid_request', 'The Dodo offer settings do not match this purchase.');
        }
        if (recurring) {
            if (price.payment_frequency_interval !== 'Month' || price.payment_frequency_count !== 1) {
                throw new PaymentProviderError('invalid_request', 'The Dodo offer has a different billing interval.');
            }
            const term = price.subscription_period_count ?? 0;
            const termMonths = price.subscription_period_interval === 'Year' ? term * 12
                : price.subscription_period_interval === 'Month' ? term : 0;
            if (termMonths <= 1) throw new PaymentProviderError('invalid_request', 'The Dodo offer expires before it can renew.');
        }
        if (price.tax_inclusive) {
            throw new PaymentProviderError('invalid_request', 'This purchase requires a Dodo product with a separate tax amount.');
        }
        if (price.pay_what_you_want || price.price !== input.price.amountMinor) {
            throw new PaymentProviderError('invalid_request', 'The Dodo offer has a different purchase amount.');
        }
    }

    async function verifyLifetimeOffer(input: Pick<CheckoutRequest, 'offer' | 'price' | 'purpose' | 'interval'>) {
        if (input.purpose !== 'lifetime' || input.interval !== undefined || input.price.currency !== 'USD'
            || !Minor.safeParse(input.price.amountMinor).success || input.price.amountMinor === 0) {
            throw new PaymentProviderError('invalid_request', 'Lifetime purchase requires a fixed positive USD amount.');
        }
        await verifyProduct(input, false);
    }

    async function verifyPostpaidOffer(input: PostpaidOffer) {
        if (input.price.currency !== 'USD' || !Minor.safeParse(input.price.amountMinor).success
            || input.mandateOnly !== (input.price.amountMinor === 0) || input.interval !== 'month') {
            throw new PaymentProviderError('invalid_request', 'The Dodo authorization and initial charge do not match the postpaid offer.');
        }
        await verifyProduct(input, true);
    }

    function authorizationEnded(row: z.infer<typeof Subscription>) {
        return ['cancelled', 'expired', 'failed'].includes(row.status);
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
            ...(authorizationEnded(row) ? { terminal: true as const } : {}),
            hasPaymentMethod: row.has_payment_method,
            ...(operationId ? { operationId } : {}),
            ...(row.created_at ? { createdAt: row.created_at } : {}),
        };
    }

    async function listAuthorizations(customer: ExternalReference<'customer'>, since: Date | undefined, limit: number, page: number) {
        const query = pageQuery(limit, page);
        const customerId = resourceId('customer', customer);
        query.set('brand_id', brandId);
        query.set('customer_id', customerId);
        if (since) query.set('created_at_gte', since.toISOString());
        const { items } = await request(SubscriptionList, `/subscriptions?${query}`);
        const authorizations = items.flatMap(row => {
            assertIdentity(row.customer.customer_id, customerId);
            const matches = row.metadata && readPostpaidCorrelation(row.metadata)?.purpose === 'setup';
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
        if (authorizationEnded(current)) return;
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

    async function listPayments({ customer, authorization, since, status, operationId, limit = 20, page = 0 }:
        Parameters<NonNullable<PaymentProviderAdapter['paymentHistory']>['list']>[0] & { authorization?: ExternalReference<'authorization'> }, postpaid = false) {
        const query = pageQuery(limit, page);
        query.set('brand_id', brandId);
        const customerId = customer && resourceId('customer', customer);
        if (customerId) query.set('customer_id', customerId);
        if (authorization) query.set('subscription_id', resourceId('authorization', authorization));
        if (since) query.set('created_at_gte', since.toISOString());
        if (status) query.set('status', status);
        const { items } = await request(PaymentList, `/payments?${query}`);
        const payments = items.flatMap(row => {
            assertIdentity(row.brand_id, brandId);
            if (customerId) assertIdentity(row.customer.customer_id, customerId);
            const correlation = row.metadata && (postpaid ? readPostpaidCorrelation(row.metadata) : readLifetimeCorrelation(row.metadata));
            const candidateOperation = correlation?.operationId;
            return operationId && candidateOperation !== operationId ? [] : [externalReference(scope, 'payment', row.payment_id)];
        });
        return { payments, ...(items.length === limit ? { nextPage: page + 1 } : {}) };
    }

    return {
        scope,
        catalog: { verifyOffer: verifyLifetimeOffer },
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
                return postpaidAuthorization(await getAuthorization(resourceId('authorization', ref)));
            },
            listAuthorizations(customer, since, limit = 20, page = 0) {
                return listAuthorizations(customer, since, limit, page);
            },
            listPayments({ authorization, operationId, ...input }) {
                postpaidCorrelation(operationId, 'charge');
                return listPayments({ ...input, authorization, operationId }, true);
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
                const current = await beforeWrite(() => getAuthorization(id));
                const verified = postpaidAuthorization(current, true);
                if (verified.customer.id !== customerId || verified.offer.id !== offerId || verified.operationId !== purchaseOperationId) {
                    throw new PaymentProviderError('invalid_request', 'The Dodo postpaid authorization does not match this charge.');
                }
                if (verified.status !== 'ready') throw new PaymentProviderError('unsupported', 'The Dodo postpaid payment method is unavailable.');
                return chargeAuthorization(id, amount.amountMinor, metadata);
            },
            async revokeAuthorization(ref) {
                const id = resourceId('authorization', ref);
                const current = await getAuthorization(id);
                if (!postpaidAuthorization(current).operationId) {
                    throw new PaymentProviderError('invalid_request', 'This Dodo authorization is outside postpaid billing.');
                }
                await revokeAuthorization(id, current);
            },
        },
        paymentHistory: { list: listPayments },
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
            assertLifetimeCheckoutPolicy(input, product);
            const existing = 'id' in input.customer;
            const customer = 'id' in input.customer ? { customer_id: resourceId('customer', input.customer) } : input.customer;
            const returnUrl = checkUrl(input.returnUrl, appOrigin, 'invalid_request');
            const cancelUrl = checkUrl(input.cancelUrl, appOrigin, 'invalid_request');
            const metadata = lifetimeCorrelation(input.operationId);
            await beforeWrite(() => verifyLifetimeOffer(input));
            assertLifetimeCheckoutPolicy(input, product);
            return startHostedCheckout({
                product_cart: [{ product_id: product, quantity: 1 }],
                customer, billing_currency: 'USD', confirm: false,
                feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: !existing },
                return_url: returnUrl, cancel_url: cancelUrl, metadata,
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
            const intent = postpaidIntent ? undefined : readLifetimeCorrelation(row.metadata);
            const kind = postpaidIntent ? postpaidPaymentKind(row, postpaidIntent) : oneTimePaymentKind(row);
            const status = paymentStatus(row.status);
            const setupAuthorization = kind === 'authorization' && postpaidIntent?.purpose === 'setup';
            const canContinue = setupAuthorization || !row.is_update_payment_method && (postpaidIntent
                ? kind === 'on_demand' : row.checkout_session_id && intent?.purpose === 'lifetime' && kind === 'one_time');
            const hasAuthorization = kind === 'on_demand' || setupAuthorization;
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
            return {
                payment: ref, customer: externalReference(scope, 'customer', row.customer.customer_id),
                ...(row.checkout_session_id ? { checkout: externalReference(scope, 'checkout', row.checkout_session_id) } : {}),
                ...(row.subscription_id && hasAuthorization
                    ? { authorization: externalReference(scope, 'authorization', row.subscription_id) } : {}),
                status, ...(customerActionUrl ? { customerActionUrl } : {}), total: { currency: row.currency, amountMinor: row.total_amount },
                ...(row.created_at ? { createdAt: row.created_at } : {}),
                ...(row.invoice_id ? { invoiceReference: row.invoice_id } : {}),
                ...(row.tax != null ? { taxMinor: row.tax } : {}),
                ...(netAmountAvailable && row.tax != null ? { netMinor: row.total_amount - row.tax } : {}),
                correlation: intent, ...(postpaidIntent ? { postpaidCorrelation: postpaidIntent } : {}),
                ...(setupAuthorization && (status === 'failed' || status === 'canceled') && (row.payment_link == null || originalCheckoutLink)
                    ? { postpaidSetupNoContinuation: true as const } : {}),
                ...(postpaidChargeNoContinuation ? { postpaidChargeNoContinuation: true as const } : {}),
                ...(postpaidRetryable ? { postpaidRetryable: true as const } : {}),
                kind, products: (row.product_cart ?? []).map(product => ({
                    offer: externalReference(scope, 'offer', product.product_id), quantity: product.quantity,
                })),
                servicePeriods: [], reversals: reversalState, ...(reversalDetails.length ? { reversalDetails } : {}),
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
