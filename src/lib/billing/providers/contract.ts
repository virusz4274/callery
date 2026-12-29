export interface ProviderScope {
    provider: string;
    merchantAccount: string;
    environment: 'test' | 'live';
}

type ResourceKind = 'checkout' | 'payment' | 'invoice' | 'customer' | 'offer' | 'subscription' | 'authorization' | 'refund' | 'dispute';

export interface ExternalReference<K extends ResourceKind = ResourceKind> extends ProviderScope {
    kind: K;
    id: string;
}

export interface Money {
    currency: string;
    amountMinor: number;
}

export type CheckoutPurpose = 'subscription' | 'lifetime';
export interface OperationCorrelation {
    operationId: string;
    purpose: CheckoutPurpose;
}

export type PaymentStatus = 'pending' | 'action_required' | 'succeeded' | 'failed' | 'canceled' | 'uncertain';

export interface CheckoutRequest extends OperationCorrelation {
    offer: ExternalReference<'offer'>;
    customer: ExternalReference<'customer'> | { email: string; name?: string };
    /** The app server selects the offer and amount before creating the saved operation. */
    price: Money;
    /** Billing interval for a recurring base plan. */
    interval?: 'month';
    returnUrl: string;
    cancelUrl: string;
}

export interface PostpaidCheckoutRequest extends Omit<CheckoutRequest, keyof OperationCorrelation | 'interval'> {
    /** New-customer mandate correlation, independent of payment receipts. */
    founderSetupId?: string;
    operationId: string;
    interval: 'month';
    /** Lifetime usage setup authorizes collection without an initial charge. */
    mandateOnly: boolean;
    /** The approved base price remains separate from the prepaid first-period pack. */
    initialStorageAddon?: { version: string; amountMinor: number };
}

export type PostpaidOffer = Pick<PostpaidCheckoutRequest, 'offer' | 'price' | 'interval' | 'mandateOnly'>;

export interface PostpaidAuthorizationSnapshot {
    founderSetupId?: string;
    authorization: ExternalReference<'authorization'>;
    customer: ExternalReference<'customer'>;
    offer: ExternalReference<'offer'>;
    status: 'ready' | 'unavailable';
    /** The provider confirms the mandate cannot be activated again. */
    terminal?: true;
    operationId?: string;
    createdAt?: string;
    hasPaymentMethod: boolean;
}

export interface CheckoutRedirect {
    checkout: ExternalReference<'checkout'>;
    redirectUrl: string;
}

export interface CheckoutSnapshot {
    checkout: ExternalReference<'checkout'>;
    payment?: ExternalReference<'payment'>;
    status: PaymentStatus;
    expiresAt?: string;
    /** The provider session can no longer collect and never opened a payment. */
    closedWithoutPayment?: true;
}

export interface PaymentReversal {
    reference: ExternalReference<'refund' | 'dispute'>;
    status: 'pending' | 'reversed' | 'cleared' | 'unknown';
    /** Principal information exists only when this provider proves it in the charged currency. */
    amount?: Money;
    full?: true;
}

export type ReversalKind = 'refund' | 'dispute';

export interface ReversalCandidate {
    reference: ExternalReference<ReversalKind>;
    payment: ExternalReference<'payment'>;
    createdAt: string;
}

/** Provider evidence. Fulfillment also checks the app's saved intent, pricing, and ownership. */
export interface PaymentSnapshot {
    payment: ExternalReference<'payment'>;
    customer: ExternalReference<'customer'>;
    checkout?: ExternalReference<'checkout'>;
    authorization?: ExternalReference<'authorization'>;
    status: PaymentStatus;
    /** Provider-hosted continuation for this exact payment. Expose only to the verified checkout owner. */
    customerActionUrl?: string;
    total: Money;
    createdAt?: string;
    invoiceReference?: string;
    taxMinor?: number;
    /** Amount before tax in the charged currency, when the provider establishes it. */
    netMinor?: number;
    correlation?: OperationCorrelation;
    postpaidCorrelation?: { operationId: string; purpose: 'setup' | 'charge'; storageAddonVersion?: string };
    /** This failed $0 setup has no payment action link beyond its original checkout. */
    postpaidSetupNoContinuation?: true;
    /** The terminal on-demand payment has no provider action link. */
    postpaidChargeNoContinuation?: true;
    /** A terminal on-demand decline that permits a separately approved retry. */
    postpaidRetryable?: true;
    kind: 'one_time' | 'on_demand' | 'authorization' | 'unknown';
    products: { offer: ExternalReference<'offer'>; quantity: number }[];
    servicePeriods: { subscription: ExternalReference<'subscription'>; startsAt: string; endsAt: string; prorationFactor?: string }[];
    reversals: 'none' | 'pending' | 'partial' | 'full' | 'disputed' | 'unknown';
    reversalDetails?: PaymentReversal[];
}

export interface VerifyWebhookRequest {
    body: Uint8Array;
    headers: Headers;
}

/** A signed notification to reconcile a resource. The notification itself does not fulfill purchases. */
export interface ProviderEvent extends ProviderScope {
    eventId: string;
    occurredAt: string;
    providerEventType?: string;
    resource?: ExternalReference<'payment' | 'subscription' | 'authorization' | 'refund' | 'dispute'>;
    relatedPayment?: ExternalReference<'payment'>;
    reversalStatus?: PaymentReversal['status'];
}

export interface PaymentProviderAdapter {
    readonly scope: ProviderScope;
    startCheckout(input: CheckoutRequest): Promise<CheckoutRedirect>;
    retrieveCheckout(ref: ExternalReference<'checkout'>): Promise<CheckoutSnapshot>;
    retrievePayment(ref: ExternalReference<'payment'>): Promise<PaymentSnapshot>;
    verifyWebhook(input: VerifyWebhookRequest): Promise<ProviderEvent>;
    catalog?: {
        verifyOffer(input: Pick<CheckoutRequest, 'offer' | 'price' | 'purpose' | 'interval'>): Promise<void>;
    };
    postpaid?: {
        verifyOffer(input: PostpaidOffer): Promise<void>;
        startCheckout(input: PostpaidCheckoutRequest): Promise<CheckoutRedirect>;
        retrieveAuthorization(ref: ExternalReference<'authorization'>): Promise<PostpaidAuthorizationSnapshot>;
        listAuthorizations(customer: ExternalReference<'customer'>, since?: Date, limit?: number, page?: number): Promise<{
            authorizations: ExternalReference<'authorization'>[];
            nextPage?: number;
        }>;
        listFounderSetups?(operationId: string, since: Date, limit: number, page: number): Promise<{
            authorizations: ExternalReference<'authorization'>[];
            nextPage?: number;
        }>;
        listPayments(input: {
            customer?: ExternalReference<'customer'>;
            authorization?: ExternalReference<'authorization'>;
            operationId: string;
            since?: Date;
            limit?: number;
            page?: number;
        }): Promise<{ payments: ExternalReference<'payment'>[]; nextPage?: number }>;
        charge(input: {
            /** The caller persists the exact amount and operation before submission. */
            operationId: string;
            authorization: ExternalReference<'authorization'>;
            customer: ExternalReference<'customer'>;
            offer: ExternalReference<'offer'>;
            amount: Money;
            purchaseOperationId: string;
        }): Promise<ExternalReference<'payment'>>;
        revokeAuthorization(ref: ExternalReference<'authorization'>): Promise<void>;
    };
    paymentHistory?: {
        list(input: {
            customer?: ExternalReference<'customer'>;
            since?: Date;
            status?: 'succeeded';
            /** Candidate filter only. Match authoritative payment evidence before applying. */
            operationId?: string;
            limit?: number;
            page?: number;
        }): Promise<{ payments: ExternalReference<'payment'>[]; nextPage?: number }>;
    };
    reversalHistory?: {
        /** Stable provider partition for separately authorized reconciliation, such as the brand. */
        readonly partition: string;
        list(input: { kind: ReversalKind; from: Date; to: Date; limit: number; page: number }): Promise<{
            candidates: ReversalCandidate[];
            nextPage?: number;
        }>;
        /** Null means the authoritative lookup places this candidate outside the partition. */
        retrieve(candidate: ReversalCandidate): Promise<{
            customer: ExternalReference<'customer'>;
            status: PaymentReversal['status'];
        } | null>;
    };
    customerPortal?: {
        create(ref: ExternalReference<'customer'>, returnUrl: string): Promise<string>;
    };
}

export class PaymentProviderError extends Error {
    constructor(
        public readonly code: 'invalid_request' | 'invalid_response' | 'invalid_webhook' | 'preflight_failed' | 'unavailable' | 'uncertain' | 'unsupported',
        message: string,
        public readonly reference?: ExternalReference,
    ) {
        super(message);
        this.name = 'PaymentProviderError';
    }
}

export function externalReference<K extends ResourceKind>(scope: ProviderScope, kind: K, id: string): ExternalReference<K> {
    return { ...scope, kind, id };
}

export function assertProviderReference<K extends ResourceKind>(scope: ProviderScope, kind: K, ref: ExternalReference<K>): void {
    if (ref.provider !== scope.provider || ref.merchantAccount !== scope.merchantAccount
        || ref.environment !== scope.environment || ref.kind !== kind || !ref.id.trim()) {
        throw new PaymentProviderError('invalid_request', 'The payment reference does not match the selected provider account.');
    }
}
