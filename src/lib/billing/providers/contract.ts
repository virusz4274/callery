import type { UpgradeInvoiceCapability } from '../upgrade-invoice';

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

export type CheckoutPurpose = 'subscription' | 'lifetime' | 'wallet_topup' | 'funding_authorization';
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
    interval?: 'month' | 'year';
    returnUrl: string;
    cancelUrl: string;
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
    /** A single identified recurring subscription, including unsuccessful attempts. */
    subscription?: ExternalReference<'subscription'>;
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
    planChangeOperationId?: string;
    kind: 'one_time' | 'subscription_start' | 'renewal' | 'plan_change' | 'on_demand' | 'authorization' | 'unknown';
    products: { offer: ExternalReference<'offer'>; quantity: number }[];
    servicePeriods: { subscription: ExternalReference<'subscription'>; startsAt: string; endsAt: string; prorationFactor?: string }[];
    reversals: 'none' | 'pending' | 'partial' | 'full' | 'disputed' | 'unknown';
    reversalDetails?: PaymentReversal[];
}

export interface SubscriptionSnapshot {
    subscription: ExternalReference<'subscription'>;
    customer: ExternalReference<'customer'>;
    offer: ExternalReference<'offer'>;
    status: 'pending' | 'active' | 'payment_due' | 'paused' | 'ended' | 'unknown';
    cancelAtPeriodEnd: boolean;
    /** The provider confirms the standard recurring contract cannot resume. Outstanding payments are verified separately. */
    terminalForReplacement?: true;
    /** Start of the contract's current service period, when the provider exposes it. */
    currentPeriodStartsAt?: string;
    nextBillingAt: string;
    interval?: 'month' | 'year';
    scheduledChange?: { id: string; offer: ExternalReference<'offer'>; effectiveAt: string };
}

export interface ImmediatePlanChangePreviewRequest {
    subscription: ExternalReference<'subscription'>;
    customer: ExternalReference<'customer'>;
    targetOffer: ExternalReference<'offer'>;
    targetPrice: Money;
    interval: 'month' | 'year';
    paidPeriod: { startsAt: string; endsAt: string };
}

export interface ImmediatePlanChangePreview {
    due: Money;
    taxMinor: number;
    effectiveAt: string;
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

export interface RenewalRecoveryTarget {
    customer: ExternalReference<'customer'>;
    subscription: ExternalReference<'subscription'>;
    offer: ExternalReference<'offer'>;
    startsAt: string;
    endsAt: string;
    interval: 'month' | 'year';
    principal: Money;
}

/** Read-only evidence for review. Invoice data alone does not identify the kind of recurring charge. */
export type ZeroCashRenewalInspection = { state: 'evidence_verified'; invoice: ExternalReference<'invoice'>; finalizedAt: string;
    subscription: ExternalReference<'subscription'>; offer: ExternalReference<'offer'>; period: { startsAt: string; endsAt: string };
    principal: Money; preCreditTotal: Money; cash: Money; coverage: { kind: 'provider_credit'; amount: Money }
        | { kind: 'discount'; discountId: string; amount: Money }; reviewReason: 'invoice_origin_unverified' }
    | { state: 'needs_review'; reason: 'invoice_contract_mismatch' | 'invoice_not_finalized_paid' | 'invoice_charge_or_reversal'
        | 'subscription_mismatch' | 'coverage_unverified' };

export interface RenewalRetryQuote {
    invoice: ExternalReference<'invoice'>;
    failedPayment: ExternalReference<'payment'>;
    due: Money;
    sendsUsed: number;
}

export type RenewalRetryAvailability = { state: 'ready'; quote: RenewalRetryQuote }
    | { state: 'automatic' | 'cooldown'; at: string }
    | { state: 'unavailable' };

export interface FullRefundRequest {
    payment: ExternalReference<'payment'>;
    customer: ExternalReference<'customer'>;
    operationId: string;
}

export interface PartialRefundTarget extends Omit<FullRefundRequest, 'operationId'> {
    amount: Money;
    capturedMinor: number;
    alreadyRefundedMinor: number;
}

export interface PaymentProviderAdapter {
    readonly scope: ProviderScope;
    startCheckout(input: CheckoutRequest): Promise<CheckoutRedirect>;
    retrieveCheckout(ref: ExternalReference<'checkout'>): Promise<CheckoutSnapshot>;
    retrievePayment(ref: ExternalReference<'payment'>): Promise<PaymentSnapshot>;
    verifyWebhook(input: VerifyWebhookRequest): Promise<ProviderEvent>;
    immediateUpgradeInvoices?: UpgradeInvoiceCapability;
    catalog?: {
        verifyOffer(input: Pick<CheckoutRequest, 'offer' | 'price' | 'purpose' | 'interval'>): Promise<void>;
    };
    migrationCustomer?: {
        verifyLifetimeOwner(customer: ExternalReference<'customer'>, accountKey: string): Promise<void>;
    };
    paymentHistory?: {
        list(input: {
            customer?: ExternalReference<'customer'>;
            subscription?: ExternalReference<'subscription' | 'authorization'>;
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
    recurring?: {
        retrieve(ref: ExternalReference<'subscription'>): Promise<SubscriptionSnapshot>;
        cancelAtPeriodEnd(ref: ExternalReference<'subscription'>): Promise<SubscriptionSnapshot>;
        /** Verifies a settled discount on one standard period of the saved base offer. */
        verifyDiscountedRenewal?(target: RenewalRecoveryTarget, payment: PaymentSnapshot): Promise<boolean>;
        /** Inspects an explicitly selected invoice without authorizing an entitlement change. */
        inspectZeroCashRenewal?(target: RenewalRecoveryTarget, invoice: ExternalReference<'invoice'>): Promise<ZeroCashRenewalInspection>;
        /** Verifies that an unsuccessful renewal attempt belongs to an owned, void invoice with no collection. */
        verifyVoidedRenewal?(payment: PaymentSnapshot, subscription: ExternalReference<'subscription'>): Promise<boolean>;
    };
    renewalRecovery?: {
        quote(target: RenewalRecoveryTarget): Promise<RenewalRetryAvailability>;
        retry(target: RenewalRecoveryTarget, quote: RenewalRetryQuote): Promise<ExternalReference<'payment'>>;
        inspect(target: RenewalRecoveryTarget, invoice: ExternalReference<'invoice'>): Promise<{
            paid: boolean;
            payments: { ref: ExternalReference<'payment'>; status: PaymentStatus }[];
        }>;
    };
    refunds?: {
        createFull?(input: FullRefundRequest): Promise<ExternalReference<'refund'>>;
        quotePartial?(target: PartialRefundTarget): Promise<{ lineItemId: string }>;
        createPartial?(target: PartialRefundTarget & Pick<FullRefundRequest, 'operationId'> & { lineItemId: string }): Promise<ExternalReference<'refund'>>;
        listForPayment?(input: { payment: ExternalReference<'payment'>; customer: ExternalReference<'customer'>; since: Date }): Promise<ExternalReference<'refund'>[]>;
        retrieve(ref: ExternalReference<'refund'>): Promise<{
            refund: ExternalReference<'refund'>;
            payment: ExternalReference<'payment'>;
            customer: ExternalReference<'customer'>;
            operationId?: string;
            lineItemId?: string;
            full: boolean;
            amount?: Money;
            status: PaymentReversal['status'];
        }>;
    };
    scheduledPlanChanges?: {
        schedule(input: {
            subscription: ExternalReference<'subscription'>;
            offer: ExternalReference<'offer'>;
            operationId: string;
            /** A full-price replacement of the next renewal, requiring sandbox verification. */
            fullRenewal?: {
                from: 'month' | 'year';
                to: 'month' | 'year';
                effectiveAt: string;
                sourceOffer: ExternalReference<'offer'>;
                customer: ExternalReference<'customer'>;
                targetPrice: Money;
            };
        }): Promise<SubscriptionSnapshot>;
        cancel(ref: ExternalReference<'subscription'>, expectedChangeId?: string): Promise<SubscriptionSnapshot>;
    };
    /** A side-effect-free price preview. It does not authorize a plan change or payment. */
    previewImmediatePlanChange?(input: ImmediatePlanChangePreviewRequest): Promise<ImmediatePlanChangePreview>;
    automaticTopups?: {
        listAuthorizations?(
            customer: ExternalReference<'customer'>,
            since?: Date,
            limit?: number,
            page?: number,
        ): Promise<{ authorizations: ExternalReference<'authorization'>[]; nextPage?: number }>;
        retrieve(ref: ExternalReference<'authorization'>): Promise<{
            authorization: ExternalReference<'authorization'>;
            customer: ExternalReference<'customer'>;
            offer: ExternalReference<'offer'>;
            status: 'ready' | 'unavailable';
            correlation?: OperationCorrelation;
        }>;
        charge(input: {
            /** The coordinator must durably claim this consented operation before submission. */
            operationId: string;
            authorization: ExternalReference<'authorization'>;
            customer: ExternalReference<'customer'>;
            amount: Money;
        }): Promise<ExternalReference<'payment'>>;
        revoke(ref: ExternalReference<'authorization'>): Promise<void>;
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
