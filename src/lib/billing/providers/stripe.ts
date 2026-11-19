import 'server-only';
import type Stripe from 'stripe';
import { getStripe } from '@/lib/stripe';
import { getInvoiceSubscriptionId, invoiceLinePriceId, stripeObjectId } from '@/lib/stripe/objects';
import {
    assertProviderReference, externalReference, PaymentProviderError, type CheckoutRequest, type ExternalReference,
    type OperationCorrelation, type PaymentProviderAdapter, type PaymentReversal, type PaymentSnapshot,
    type PaymentStatus, type ProviderScope, type SubscriptionSnapshot,
} from './contract';

interface Configuration {
    merchantAccount: string;
    environment: ProviderScope['environment'];
    appOrigin: string;
    webhookSecret: string;
    allowNewCheckout?: boolean;
}

const operationId = /^[\w-]{1,200}$/;
const validAmount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const invalid = () => new PaymentProviderError('invalid_response', 'Stripe returned inconsistent payment evidence.');

async function stripeRequest<T>(read: () => Promise<T>, phase: 'read' | 'before_write' | 'write' = 'read') {
    try { return await read(); }
    catch {
        throw new PaymentProviderError(
            phase === 'write' ? 'uncertain' : phase === 'before_write' ? 'preflight_failed' : 'unavailable',
            'Stripe could not complete the request.',
        );
    }
}

function redirect(value: string, origin: string, code: 'invalid_request' | 'uncertain') {
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && url.origin === origin && !url.username && !url.password) return url.href;
    } catch { /* Report an invalid origin without returning request data. */ }
    throw new PaymentProviderError(code, 'An unexpected Stripe checkout redirect was returned.');
}

function paymentStatus(status: Stripe.PaymentIntent['status']): PaymentStatus {
    switch (status) {
        case 'succeeded': return 'succeeded';
        case 'canceled': return 'canceled';
        case 'requires_payment_method': case 'requires_action': return 'action_required';
        case 'processing': case 'requires_capture': case 'requires_confirmation': return 'pending';
        default: return 'uncertain';
    }
}

function subscriptionStatus(status: Stripe.Subscription['status']): SubscriptionSnapshot['status'] {
    switch (status) {
        case 'active': return 'active';
        case 'paused': return 'paused';
        case 'incomplete': case 'trialing': return 'pending';
        case 'past_due': case 'unpaid': return 'payment_due';
        case 'canceled': case 'incomplete_expired': return 'ended';
        default: return 'unknown';
    }
}

function refundStatus(status: string | null): PaymentReversal['status'] {
    if (status === 'succeeded') return 'reversed';
    if (status === 'failed' || status === 'canceled') return 'cleared';
    if (status === 'pending' || status === 'requires_action') return 'pending';
    return 'unknown';
}

function disputeStatus(status: string): PaymentReversal['status'] {
    if (status === 'lost') return 'reversed';
    if (status === 'won' || status === 'warning_closed' || status === 'prevented') return 'cleared';
    if (['needs_response', 'under_review', 'warning_needs_response', 'warning_under_review'].includes(status)) return 'pending';
    return 'unknown';
}

function checkoutCorrelation(session: Stripe.Checkout.Session, intent: Stripe.PaymentIntent): OperationCorrelation | undefined {
    const id = session.metadata?.callery_operation_id, purpose = session.metadata?.callery_purpose;
    if (id && operationId.test(id) && session.client_reference_id === id && intent.metadata?.callery_operation_id === id
        && intent.metadata.callery_purpose === purpose && (purpose === 'lifetime' || purpose === 'wallet_topup')) return { operationId: id, purpose };
}

/** Read provider payments through the shared Stripe SDK. The legacy Stripe
 * billing engine continues to reconcile versioned meters, grants, and invoices. */
export async function createStripePaymentAdapter(config: Configuration, transport: { stripe?: Stripe } = {}): Promise<PaymentProviderAdapter> {
    if (!/^acct_[A-Za-z0-9]+$/.test(config.merchantAccount) || !config.webhookSecret.trim()
        || !(config.environment === 'test' || config.environment === 'live')) {
        throw new PaymentProviderError('invalid_request', 'Stripe account configuration is invalid.');
    }
    let appOrigin: string;
    try {
        const url = new URL(config.appOrigin);
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid Stripe app origin');
        appOrigin = url.origin;
    } catch {
        throw new PaymentProviderError('invalid_request', 'Stripe checkout requires an HTTPS app origin.');
    }
    const stripe = transport.stripe ?? getStripe();
    const currentAccount = await stripeRequest(() => stripe.accounts.retrieve(null));
    if (currentAccount.id !== config.merchantAccount) throw new PaymentProviderError('invalid_request', 'The Stripe key belongs to a different account.');
    const scope = Object.freeze({ provider: 'stripe', merchantAccount: currentAccount.id, environment: config.environment });
    const live = scope.environment === 'live';

    function id<K extends ExternalReference['kind']>(ref: ExternalReference<K>, kind: K, prefix: string) {
        assertProviderReference(scope, kind, ref);
        if (!ref.id.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(ref.id)) throw new PaymentProviderError('invalid_request', 'Invalid Stripe resource identity.');
        return ref.id;
    }

    function assertObject(object: { id: string; livemode: boolean }, expected: string) {
        if (object.id !== expected || object.livemode !== live) throw invalid();
    }

    function normalizeSubscription(row: Stripe.Subscription): SubscriptionSnapshot {
        const base = row.items.data.filter(item => item.price.recurring?.usage_type === 'licensed');
        const customer = stripeObjectId(row.customer);
        if (!customer || row.items.has_more || base.length !== 1 || base[0].quantity !== 1
            || !validAmount(base[0].current_period_end)) {
            throw new PaymentProviderError('unsupported', 'This Stripe contract has no single licensed base offer.');
        }
        const item = base[0], recurring = item.price.recurring;
        const interval = recurring?.interval_count === 1 ? (recurring.interval === 'month' ? 'month'
            : recurring.interval === 'year' ? 'year' : undefined) : undefined;
        return {
            subscription: externalReference(scope, 'subscription', row.id), customer: externalReference(scope, 'customer', customer),
            offer: externalReference(scope, 'offer', item.price.id), status: subscriptionStatus(row.status),
            nextBillingAt: iso(item.current_period_end), cancelAtPeriodEnd: row.cancel_at_period_end,
            ...(validAmount(item.current_period_start) ? { currentPeriodStartsAt: iso(item.current_period_start) } : {}),
            ...(interval ? { interval } : {}),
        };
    }

    async function getSubscription(ref: ExternalReference<'subscription'>, phase: 'read' | 'before_write' = 'read') {
        const subId = id(ref, 'subscription', 'sub_');
        const result = await stripeRequest(() => stripe.subscriptions.retrieve(subId), phase);
        assertObject(result, subId);
        return normalizeSubscription(result);
    }

    async function directCheckout(intent: Stripe.PaymentIntent, customer: string) {
        const sessions = await stripeRequest(() => stripe.checkout.sessions.list({ payment_intent: intent.id, limit: 2 }));
        if (sessions.has_more || sessions.data.length > 1) throw invalid();
        const session = sessions.data[0];
        if (!session) return;
        if (session.livemode !== live || stripeObjectId(session.payment_intent) !== intent.id
            || stripeObjectId(session.customer) !== customer || session.mode !== 'payment') throw invalid();
        return session;
    }

    async function invoiceCoverage(intent: Stripe.PaymentIntent, customer: string): Promise<Partial<PaymentSnapshot>> {
        const payments = await stripeRequest(() => stripe.invoicePayments.list({
            payment: { type: 'payment_intent', payment_intent: intent.id }, status: 'paid', limit: 2,
        }));
        if (payments.has_more || payments.data.length !== 1) return {};
        const [payment] = payments.data;
        const invoiceId = stripeObjectId(payment.invoice);
        if (!invoiceId || payment.livemode !== live || payment.status !== 'paid' || payment.currency !== intent.currency
            || payment.payment.type !== 'payment_intent' || stripeObjectId(payment.payment.payment_intent) !== intent.id) throw invalid();
        const invoice = await stripeRequest(() => stripe.invoices.retrieve(invoiceId));
        assertObject(invoice, invoiceId);
        if (invoice.currency !== intent.currency || stripeObjectId(invoice.customer) !== customer) throw invalid();
        const result: Partial<PaymentSnapshot> = { invoiceReference: invoice.id };
        const subscriptionId = getInvoiceSubscriptionId(invoice);
        const line = invoice.lines.data[0], period = line?.period;
        const reason = invoice.billing_reason;
        if (!subscriptionId || !(reason === 'subscription_create' || reason === 'subscription_cycle')
            || invoice.status !== 'paid' || invoice.amount_remaining !== 0 || invoice.amount_paid !== intent.amount_received
            || payment.amount_paid !== invoice.amount_paid || invoice.total !== invoice.amount_paid
            || invoice.pre_payment_credit_notes_amount || invoice.post_payment_credit_notes_amount
            || invoice.lines.has_more || invoice.lines.data.length !== 1 || !period || period.start >= period.end
            || line.currency !== invoice.currency || line.quantity !== 1 || !validAmount(invoice.total_excluding_tax)
            || invoice.total_excluding_tax > invoice.total
            || line.parent?.subscription_item_details?.proration !== false
            || line.parent.subscription_item_details.subscription !== subscriptionId) return result;
        const priceId = invoiceLinePriceId(line);
        if (!priceId) return result;
        const price = await stripeRequest(() => stripe.prices.retrieve(priceId));
        assertObject(price, priceId);
        if (price.recurring?.usage_type !== 'licensed' || price.billing_scheme !== 'per_unit' || price.currency !== invoice.currency) return result;
        return {
            ...result, kind: reason === 'subscription_create' ? 'subscription_start' : 'renewal',
            taxMinor: invoice.total - invoice.total_excluding_tax, netMinor: invoice.total_excluding_tax,
            ...(reason === 'subscription_cycle' ? { products: [{ offer: externalReference(scope, 'offer', priceId), quantity: 1 }] } : {}),
            servicePeriods: [{ subscription: externalReference(scope, 'subscription', subscriptionId), startsAt: iso(period.start), endsAt: iso(period.end) }],
        };
    }

    async function reversals(intent: Stripe.PaymentIntent, charge: Stripe.Charge, taxMinor: number | undefined) {
        const [refunds, disputes] = await Promise.all([
            stripeRequest(() => stripe.refunds.list({ charge: charge.id, limit: 100 })),
            stripeRequest(() => stripe.disputes.list({ charge: charge.id, limit: 100 })),
        ]);
        const reversalDetails: PaymentReversal[] = [
            ...refunds.data.map(refund => {
                if (stripeObjectId(refund.charge) !== charge.id || stripeObjectId(refund.payment_intent) !== intent.id
                    || refund.currency !== intent.currency || !validAmount(refund.amount)) throw invalid();
                const full = refund.amount === intent.amount_received;
                const principal = taxMinor === 0 ? refund.amount : full && taxMinor !== undefined ? refund.amount - taxMinor : undefined;
                return { reference: externalReference(scope, 'refund', refund.id), status: refundStatus(refund.status),
                    ...(principal === undefined ? {} : { amount: { currency: refund.currency.toUpperCase(), amountMinor: principal } }),
                    ...(full ? { full: true as const } : {}) };
            }),
            ...disputes.data.map(dispute => {
                if (dispute.livemode !== live || stripeObjectId(dispute.charge) !== charge.id
                    || stripeObjectId(dispute.payment_intent) !== intent.id) throw invalid();
                return { reference: externalReference(scope, 'dispute', dispute.id), status: disputeStatus(dispute.status) };
            }),
        ];
        let state: PaymentSnapshot['reversals'] = 'none';
        const hasDispute = reversalDetails.some(row => row.reference.kind === 'dispute' && row.status !== 'cleared');
        const pendingRefund = reversalDetails.some(row => row.reference.kind === 'refund' && row.status === 'pending');
        if (refunds.has_more || disputes.has_more || reversalDetails.some(row => row.status === 'unknown')
            || (charge.disputed && !disputes.data.length)) state = 'unknown';
        else if (hasDispute) state = 'disputed';
        else if (charge.refunded) state = 'full';
        else if (charge.amount_refunded > 0) state = 'partial';
        else if (pendingRefund) state = 'pending';
        else if (reversalDetails.some(row => row.status === 'reversed')) state = 'unknown';
        return { reversals: state, reversalDetails };
    }

    async function verifyOneTimePrice(input: CheckoutRequest) {
        const priceId = id(input.offer, 'offer', 'price_');
        const price = await stripeRequest(() => stripe.prices.retrieve(priceId), 'before_write');
        if (price.id !== priceId || price.livemode !== live || !price.active || price.type !== 'one_time' || price.billing_scheme !== 'per_unit'
            || price.custom_unit_amount || price.transform_quantity || price.unit_amount !== input.price.amountMinor
            || price.currency !== input.price.currency.toLowerCase()) {
            throw new PaymentProviderError('invalid_request', 'The Stripe price does not match this saved purchase.');
        }
        return priceId;
    }

    return {
        scope,
        async startCheckout(input) {
            if (!config.allowNewCheckout || (input.purpose !== 'lifetime' && input.purpose !== 'wallet_topup')) {
                throw new PaymentProviderError('unsupported', 'This Stripe transport does not collect the requested purchase.');
            }
            if (!operationId.test(input.operationId) || input.price.currency.toUpperCase() !== 'USD'
                || !validAmount(input.price.amountMinor) || input.price.amountMinor === 0) {
                throw new PaymentProviderError('invalid_request', 'Invalid Stripe purchase.');
            }
            const success = redirect(input.returnUrl, appOrigin, 'invalid_request');
            const cancel = redirect(input.cancelUrl, appOrigin, 'invalid_request');
            const customer: Pick<Stripe.Checkout.SessionCreateParams, 'customer' | 'customer_email' | 'customer_creation'> =
                'id' in input.customer ? { customer: id(input.customer, 'customer', 'cus_') }
                    : { customer_email: input.customer.email, customer_creation: 'always' };
            const price = await verifyOneTimePrice(input);
            const metadata = { callery_operation_id: input.operationId, callery_purpose: input.purpose };
            const created = await stripeRequest(() => stripe.checkout.sessions.create({
                mode: 'payment', ...customer, line_items: [{ price, quantity: 1 }], allow_promotion_codes: false,
                adaptive_pricing: { enabled: false },
                allowed_payment_method_types: ['card'], client_reference_id: input.operationId, metadata, payment_intent_data: { metadata },
                success_url: success, cancel_url: cancel,
            }, { idempotencyKey: `callery-checkout-v1:${input.operationId}` }), 'write');
            const checkout = externalReference(scope, 'checkout', created.id);
            if (created.livemode !== live || !created.id.startsWith('cs_')) throw new PaymentProviderError('uncertain', 'Stripe returned a checkout for a different mode.');
            try { return { checkout, redirectUrl: redirect(created.url ?? '', 'https://checkout.stripe.com', 'uncertain') }; }
            catch { throw new PaymentProviderError('uncertain', 'The Stripe checkout redirect could not be verified.', checkout); }
        },
        async retrieveCheckout(ref) {
            const checkoutId = id(ref, 'checkout', 'cs_');
            const session = await stripeRequest(() => stripe.checkout.sessions.retrieve(checkoutId));
            assertObject(session, checkoutId);
            let payment = stripeObjectId(session.payment_intent);
            const invoice = stripeObjectId(session.invoice);
            if (!payment && session.mode === 'subscription' && invoice) {
                const results = await stripeRequest(() => stripe.invoicePayments.list({ invoice, limit: 2 }));
                const match = results.data[0];
                if (!results.has_more && results.data.length === 1 && match.livemode === live && stripeObjectId(match.invoice) === invoice
                    && match.payment.type === 'payment_intent') payment = stripeObjectId(match.payment.payment_intent);
            }
            return {
                checkout: ref, expiresAt: iso(session.expires_at),
                status: session.payment_status === 'paid' ? 'succeeded' : session.status === 'expired' ? 'canceled' : 'pending',
                ...(payment ? { payment: externalReference(scope, 'payment', payment) } : {}),
                ...(session.status === 'expired' && !payment && !invoice && !session.subscription ? { closedWithoutPayment: true } : {}),
            };
        },
        async retrievePayment(ref) {
            const paymentId = id(ref, 'payment', 'pi_');
            const intent = await stripeRequest(() => stripe.paymentIntents.retrieve(paymentId, { expand: ['latest_charge'] }));
            assertObject(intent, paymentId);
            const customer = stripeObjectId(intent.customer);
            if (!customer || !validAmount(intent.amount_received)) throw invalid();
            const snapshot: PaymentSnapshot = {
                payment: ref, customer: externalReference(scope, 'customer', customer),
                status: paymentStatus(intent.status), total: { currency: intent.currency.toUpperCase(), amountMinor: intent.amount_received },
                createdAt: iso(intent.created), kind: 'unknown', products: [], servicePeriods: [], reversals: 'unknown',
            };
            if (intent.status !== 'succeeded') return snapshot;
            const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
            if (!charge || charge.livemode !== live || stripeObjectId(charge.payment_intent) !== intent.id
                || stripeObjectId(charge.customer) !== customer || !charge.captured || !charge.paid
                || charge.currency !== intent.currency || charge.amount_captured !== intent.amount_received) throw invalid();
            const session = await directCheckout(intent, customer);
            if (session && session.status === 'complete' && session.payment_status === 'paid'
                && session.currency === intent.currency && session.amount_total === intent.amount_received && session.total_details
                && validAmount(session.total_details.amount_tax) && session.total_details.amount_tax <= intent.amount_received
                && session.total_details.amount_shipping === 0) {
                const items = await stripeRequest(() => stripe.checkout.sessions.listLineItems(session.id, { limit: 2 }));
                if (!items.has_more && items.data.length === 1 && items.data[0].quantity === 1 && items.data[0].price?.type === 'one_time') {
                    snapshot.kind = 'one_time';
                    snapshot.checkout = externalReference(scope, 'checkout', session.id);
                    snapshot.correlation = checkoutCorrelation(session, intent);
                    snapshot.products = [{ offer: externalReference(scope, 'offer', items.data[0].price.id), quantity: 1 }];
                    snapshot.taxMinor = session.total_details.amount_tax;
                    snapshot.netMinor = intent.amount_received - snapshot.taxMinor;
                    snapshot.invoiceReference = stripeObjectId(session.invoice) ?? undefined;
                }
            } else if (!session) {
                Object.assign(snapshot, await invoiceCoverage(intent, customer));
            }
            return { ...snapshot, ...await reversals(intent, charge, snapshot.taxMinor) };
        },
        async verifyWebhook({ body, headers }) {
            const signature = headers.get('stripe-signature');
            const denied = new PaymentProviderError('invalid_webhook', 'Stripe webhook verification failed.');
            if (!signature) throw denied;
            let event: Stripe.Event;
            try { event = stripe.webhooks.constructEvent(Buffer.from(body), signature, config.webhookSecret); }
            catch { throw denied; }
            if (!event.id || event.livemode !== live || (event.account && event.account !== scope.merchantAccount)
                || (event.context && event.context !== scope.merchantAccount)) throw denied;
            const normalized = { ...scope, eventId: event.id, occurredAt: iso(event.created) };
            const object = event.data.object;
            if (object.object === 'payment_intent') return { ...normalized, resource: externalReference(scope, 'payment', object.id) };
            if (object.object === 'subscription') return { ...normalized, resource: externalReference(scope, 'subscription', object.id) };
            if (object.object === 'checkout.session' || object.object === 'invoice_payment') {
                const payment = stripeObjectId(object.object === 'checkout.session' ? object.payment_intent : object.payment.payment_intent);
                return payment ? { ...normalized, resource: externalReference(scope, 'payment', payment) } : normalized;
            }
            if (object.object === 'refund' || object.object === 'dispute') {
                const payment = stripeObjectId(object.payment_intent);
                if (payment) return {
                    ...normalized, resource: externalReference(scope, object.object, object.id), relatedPayment: externalReference(scope, 'payment', payment),
                    reversalStatus: object.object === 'refund' ? refundStatus(object.status) : disputeStatus(object.status),
                };
            }
            return normalized;
        },
        recurring: {
            retrieve: ref => getSubscription(ref),
            async cancelAtPeriodEnd(ref) {
                const existing = await getSubscription(ref, 'before_write');
                if (existing.cancelAtPeriodEnd || existing.status === 'ended') return existing;
                const updated = await stripeRequest(() => stripe.subscriptions.update(ref.id, { cancel_at_period_end: true }), 'write');
                assertObject(updated, ref.id);
                const normalized = normalizeSubscription(updated);
                if (!normalized.cancelAtPeriodEnd || normalized.customer.id !== existing.customer.id || normalized.offer.id !== existing.offer.id) {
                    throw new PaymentProviderError('uncertain', 'Stripe has not confirmed the scheduled cancellation.');
                }
                return normalized;
            },
        },
    };
}
