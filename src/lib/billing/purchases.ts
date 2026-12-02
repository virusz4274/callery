import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import { utcMonthBoundary } from './calendar';
import { confirmManualWalletPurchase } from './confirmed-wallet-payment';
import type { LocalBillingOffer, ReplacementSubscriptionCheckout } from './local-account';
import {
    assertProviderReference, PaymentProviderError, type CheckoutRequest, type ExternalReference, type Money,
    type PaymentProviderAdapter, type PaymentSnapshot, type ProviderScope,
} from './providers/contract';

type Purpose = 'wallet_topup' | 'subscription' | 'lifetime';
type Slot = 'base' | 'wallet' | 'lifetime_conversion';
type State = 'awaiting_provider' | 'checkout_ready' | 'pending' | 'action_required' | 'paid' | 'failed' | 'canceled' | 'needs_review';

export interface ProviderPurchaseStatus {
    operationId: string;
    status: State;
    url?: string;
}

interface Purchase {
    _id: string;
    subject: string;
    scope: ProviderScope;
    requestKey: string;
    purpose: Purpose;
    offerVersion: string;
    offer: ExternalReference<'offer'>;
    price: Money;
    terms?: LocalBillingOffer;
    customer?: ExternalReference<'customer'>;
    activeSlot?: string;
    status: State;
    createdAt: Date;
    updatedAt: Date;
    checkedAt?: Date;
    postpaidHistoryPage?: number;
    checkout?: ExternalReference<'checkout'>;
    checkoutKey?: string;
    url?: string;
    customerActionUrl?: string;
    payment?: ExternalReference<'payment'>;
    paymentObserved?: true;
    confirmedPaymentKey?: string;
}

interface PaymentClaim {
    _id: string;
    purchaseId: string;
    lease?: { token: string; until: Date };
    fulfilledAt?: Date;
}

interface PurchaseProof {
    receiptId: string;
    subject: string;
    operationId: string;
    scope: ProviderScope;
    offerVersion: string;
    customer: ExternalReference<'customer'>;
    offer: ExternalReference<'offer'>;
    payment: ExternalReference<'payment'>;
    price: Money;
}

export type VerifiedProviderPurchase = PurchaseProof & (
    | { purpose: 'wallet_topup'; amountMicros: number; automaticTopup?: true }
    | { purpose: 'lifetime'; terms: LocalBillingOffer }
    | ({ purpose: 'subscription'; terms: LocalBillingOffer; periodStart: Date; periodEnd: Date; cancelAtPeriodEnd: boolean } & (
        { subscription: ExternalReference<'subscription'>; authorization?: never }
        | { authorization: ExternalReference<'authorization'>; subscription?: never }
    ))
);

interface Dependencies {
    db: Db;
    adapter: PaymentProviderAdapter;
    now?: () => Date;
    beforeCheckout?: () => Promise<void>;
}

interface ReconciliationDependencies extends Dependencies {
    /** Apply each receipt ID idempotently. A crash can replay this callback after its writes commit. */
    fulfill: (proof: VerifiedProviderPurchase) => Promise<void>;
}

const PURCHASES = 'billing_provider_purchases';
const CLAIMS = 'billing_provider_payment_claims';
const COMPLETED = { $ne: 'paid' } as const;
const CLAIM_WINDOW_MS = 60_000;
const indexes = new WeakMap<Db, Promise<string[]>>();
const purchases = (db: Db) => db.collection<Purchase>(PURCHASES);
const claims = (db: Db) => db.collection<PaymentClaim>(CLAIMS);
const clock = (deps: Dependencies) => deps.now?.() ?? new Date();
const key = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const slotFor = (purpose: Purpose, terms?: LocalBillingOffer): Slot =>
    terms?.conversion ? 'lifetime_conversion' : purpose === 'wallet_topup' ? 'wallet' : 'base';

const replacementSlot = (subject: string, sourceContractId: string) => key([subject, 'subscription_replacement', sourceContractId]);

function conflict(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

async function ensureIndexes(db: Db) {
    const index = indexes.get(db) ?? purchases(db).createIndexes([
        { key: { activeSlot: 1 }, unique: true, partialFilterExpression: { activeSlot: { $type: 'string' } } },
        { key: { checkoutKey: 1 }, unique: true, partialFilterExpression: { checkoutKey: { $type: 'string' } } },
        { key: { subject: 1, createdAt: -1 } },
        { key: { 'scope.provider': 1, 'scope.merchantAccount': 1, 'scope.environment': 1, checkedAt: 1 } },
    ]);
    indexes.set(db, index);
    try { await index; }
    catch (error) { indexes.delete(db); throw error; }
}

function scopedKey(ref: ExternalReference): string {
    return key([ref.provider, ref.merchantAccount, ref.environment, ref.id]);
}

export function providerPurchaseReceiptId(ref: ExternalReference<'payment'>, purpose: Purpose): string {
    return `${purpose === 'wallet_topup' ? 'wallet-payment' : 'provider-purchase'}:${scopedKey(ref)}`;
}

function isSameScope(left: ProviderScope, right: ProviderScope) {
    return left.provider === right.provider && left.merchantAccount === right.merchantAccount && left.environment === right.environment;
}

function isSameReference(left: ExternalReference, right: ExternalReference | undefined) {
    return !!right && left.kind === right.kind && left.id === right.id && isSameScope(left, right);
}

function priceMatches(left: Money, right: Money) {
    return left.currency.toUpperCase() === right.currency.toUpperCase() && left.amountMinor === right.amountMinor;
}

function invalidPurchase(message: string): PaymentProviderError {
    return new PaymentProviderError('invalid_request', message);
}

function canContinuePayment(status: State | PaymentSnapshot['status']) {
    return status === 'action_required' || status === 'failed' || status === 'canceled';
}

function purchaseStatus(purchase: Purchase, includeUrl = true): ProviderPurchaseStatus {
    const url = purchase.confirmedPaymentKey ? undefined : purchase.status === 'checkout_ready' ? purchase.url
        : canContinuePayment(purchase.status) ? purchase.customerActionUrl : undefined;
    return {
        operationId: purchase._id,
        status: purchase.status,
        ...(includeUrl && url ? { url } : {}),
    };
}

function actionUrlFor(purchase: Purchase, payment: PaymentSnapshot) {
    if (!payment.customerActionUrl || !canContinuePayment(payment.status) || payment.reversals !== 'none'
        || (payment.authorization && !isPostpaidInitial(purchase))
        || payment.total.currency.toUpperCase() !== purchase.price.currency.toUpperCase()
        || (payment.netMinor !== undefined && payment.netMinor > 0 && payment.netMinor !== purchase.price.amountMinor)
        || (payment.products.length > 0 && (payment.products.length !== 1 || payment.products[0].quantity !== 1
            || !isSameReference(purchase.offer, payment.products[0].offer)))) return;
    try {
        const url = new URL(payment.customerActionUrl);
        const original = purchase.url && new URL(purchase.url);
        if (url.protocol === 'https:' && !url.username && !url.password
            && (!original || original.origin !== url.origin || original.pathname !== url.pathname)) return url.href;
    } catch { /* Wait for verified provider evidence instead of reusing the original session. */ }
}

function isPostpaidInitial(purchase: Purchase) {
    return purchase.purpose === 'subscription' && purchase.terms?.postpaid === true;
}

function matchesPurchaseOperation(purchase: Purchase, payment: PaymentSnapshot) {
    return isPostpaidInitial(purchase)
        ? payment.postpaidCorrelation?.purpose === 'setup' && payment.postpaidCorrelation.operationId === purchase._id
        : !payment.postpaidCorrelation && payment.correlation?.operationId === purchase._id && payment.correlation.purpose === purchase.purpose;
}

function verifyTerms(request: CheckoutRequest, terms: LocalBillingOffer | undefined, offerVersion: string) {
    if (request.purpose === 'wallet_topup') return;
    if (!terms || terms.catalogVersion !== offerVersion || !isSameReference(request.offer, terms.offer)
        || !priceMatches(request.price, terms.price)
        || !isDeepStrictEqual(request.usageMeters, request.purpose === 'subscription' ? terms.usageMeters : undefined)
        || (request.purpose === 'lifetime' ? terms.interval !== 'lifetime' : !request.interval || terms.interval !== request.interval)) {
        throw invalidPurchase('This purchase requires matching published offer terms.');
    }
}

export async function startProviderPurchase(
    { subject, offerVersion, request, terms }: { subject: string; offerVersion: string; request: CheckoutRequest; terms?: LocalBillingOffer },
    deps: Dependencies,
): Promise<ProviderPurchaseStatus> {
    const { db, adapter } = deps;
    const purpose = request.purpose;
    if (!subject || !offerVersion || !/^[\w-]{1,200}$/.test(request.operationId)
        || !Number.isSafeInteger(request.price.amountMinor) || request.price.amountMinor <= 0) {
        throw invalidPurchase('Invalid billing purchase.');
    }
    if (purpose !== 'wallet_topup' && purpose !== 'subscription' && purpose !== 'lifetime') {
        throw invalidPurchase('Funding authorizations are separate from purchases.');
    }
    assertProviderReference(adapter.scope, 'offer', request.offer);
    const customer = 'kind' in request.customer ? request.customer : undefined;
    if (customer) assertProviderReference(adapter.scope, 'customer', customer);
    verifyTerms(request, terms, offerVersion);
    if (terms?.conversion && (purpose !== 'lifetime' || !customer
        || !isSameScope(terms.conversion.sourceSubscription, adapter.scope)
        || !isSameScope(terms.conversion.sourceOffer, adapter.scope))) throw invalidPurchase('Invalid Lifetime conversion source.');
    const replacement = terms?.replacement;
    if (terms?.postpaid && (terms.conversion || replacement || (purpose === 'subscription' && (request.interval !== 'month' || !adapter.postpaid)))) {
        throw invalidPurchase('Postpaid checkout requires a published monthly or Lifetime offer and an on-demand payment connection.');
    }
    if (replacement) {
        if (purpose !== 'subscription' || terms.conversion || !customer || !replacement.sourceContractId) {
            throw invalidPurchase('Invalid replacement subscription source.');
        }
        assertProviderReference(adapter.scope, 'subscription', replacement.sourceSubscription);
        assertProviderReference(adapter.scope, 'offer', replacement.sourceOffer);
        assertProviderReference(adapter.scope, 'payment', replacement.sourceInitialPayment);
        assertProviderReference(adapter.scope, 'payment', replacement.sourceCoverage.payment);
    }
    const requestKey = key([request, offerVersion, terms ?? null]);
    const activeSlot = replacement ? replacementSlot(subject, replacement.sourceContractId) : key([subject, slotFor(purpose, terms)]);
    await ensureIndexes(db);
    const purchase: Purchase = {
        _id: request.operationId, subject, scope: adapter.scope, requestKey, purpose, offerVersion, offer: request.offer, price: request.price,
        ...(customer ? { customer } : {}), ...(terms ? { terms } : {}),
        activeSlot, status: 'awaiting_provider', createdAt: clock(deps), updatedAt: clock(deps),
    };
    try {
        // This durable insert is the one-time claim. Every error after it is handled
        // by evidence or review. An abandoned request is never submitted again.
        await purchases(db).insertOne(purchase);
    } catch (error) {
        if (!conflict(error)) throw error;
        const same = await purchases(db).findOne({ _id: request.operationId });
        if (same) {
            if (same.subject !== subject || same.requestKey !== requestKey || !isSameScope(same.scope, adapter.scope)) {
                throw invalidPurchase('The billing operation already belongs to a different request.');
            }
            return purchaseStatus(same);
        }
        const other = await purchases(db).findOne({ activeSlot });
        if (other) return purchaseStatus(other, isSameScope(other.scope, adapter.scope) && other.purpose === purpose
            && other.offerVersion === offerVersion && isSameReference(other.offer, request.offer) && priceMatches(other.price, request.price)
            && other.terms?.conversion?.sourceContractId === terms?.conversion?.sourceContractId
            && other.terms?.replacement?.sourceCoverage.endsAt === replacement?.sourceCoverage.endsAt
            && other.terms?.replacement?.sourceCoverage.payment.id === replacement?.sourceCoverage.payment.id);
        throw new PaymentProviderError('uncertain', 'A concurrent purchase changed. Check billing before trying again.');
    }

    let knownCheckout: ExternalReference<'checkout'> | undefined;
    let knownUrl: string | undefined;
    try {
        await deps.beforeCheckout?.();
        const result = isPostpaidInitial(purchase)
            ? await adapter.postpaid!.startCheckout({ operationId: request.operationId, offer: request.offer, price: request.price,
                interval: 'month', customer: request.customer, returnUrl: request.returnUrl, cancelUrl: request.cancelUrl, mandateOnly: false })
            : await adapter.startCheckout(request);
        assertProviderReference(adapter.scope, 'checkout', result.checkout);
        knownCheckout = result.checkout;
        const url = new URL(result.redirectUrl);
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Unexpected checkout URL');
        knownUrl = url.href;
        const updated = { checkout: result.checkout, checkoutKey: scopedKey(result.checkout), url: url.href, status: 'checkout_ready' as const, updatedAt: clock(deps) };
        const saved = await purchases(db).updateOne({ _id: purchase._id, status: 'awaiting_provider' }, { $set: updated });
        return saved.matchedCount ? purchaseStatus({ ...purchase, ...updated }) : (await getProviderPurchaseStatus(subject, purchase._id, db))!;
    } catch (error) {
        const preflightRejected = !knownCheckout && error instanceof PaymentProviderError
            && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code);
        const checkout = knownCheckout ?? (error instanceof PaymentProviderError && error.reference?.kind === 'checkout'
            && isSameScope(error.reference, adapter.scope) ? { ...error.reference, kind: 'checkout' as const } : undefined);
        const status = knownUrl ? 'checkout_ready' : preflightRejected ? 'failed' : 'needs_review';
        await purchases(db).updateOne({ _id: purchase._id, status: 'awaiting_provider' }, {
            $set: { status, updatedAt: clock(deps), ...(checkout ? { checkout, checkoutKey: scopedKey(checkout) } : {}), ...(knownUrl ? { url: knownUrl } : {}) },
            ...(preflightRejected ? { $unset: { activeSlot: '' } } : {}),
        });
        return (await getProviderPurchaseStatus(subject, purchase._id, db))!;
    }
}

export async function getProviderPurchaseStatus(subject: string, operationId: string, db: Db): Promise<ProviderPurchaseStatus | null> {
    const purchase = await purchases(db).findOne({ _id: operationId, subject });
    return purchase ? purchaseStatus(purchase) : null;
}

/** Replacement links require a fresh terminal source check on authenticated requests. */
export async function getProviderPurchaseForOwner(subject: string, operationId: string, db: Db) {
    const row = await purchases(db).findOne({ _id: operationId, subject });
    return row ? { status: purchaseStatus(row, !row.terms?.replacement), replacement: row.terms?.replacement } : null;
}

export async function findActiveReplacementPurchase(subject: string, sourceContractId: string, db: Db) {
    const row = await purchases(db).findOne({ subject, activeSlot: replacementSlot(subject, sourceContractId), purpose: 'subscription' });
    return row?.terms?.replacement ? {
        status: purchaseStatus(row), source: row.terms.replacement, checkout: row.checkout, payment: row.payment, createdAt: row.createdAt,
    } : null;
}

export async function findActiveProviderPurchase(subject: string, slot: Slot, db: Db): Promise<ProviderPurchaseStatus | null> {
    const purchase = await purchases(db).findOne({ activeSlot: key([subject, slot]) });
    return purchase ? purchaseStatus(purchase) : null;
}

/** A paid base purchase may retain its slot for idempotency. Only unresolved purchases block closeout. */
export async function hasUnresolvedProviderPurchase(db: Db, subject: string): Promise<boolean> {
    return Boolean(await purchases(db).findOne({ subject, activeSlot: { $exists: true }, status: COMPLETED }, { projection: { _id: 1 } }));
}

async function verifyPurchase(
    purchase: Purchase, checkout: ExternalReference<'checkout'>, payment: PaymentSnapshot, adapter: PaymentProviderAdapter,
): Promise<VerifiedProviderPurchase> {
    const purpose = purchase.purpose;
    assertProviderReference(purchase.scope, 'payment', payment.payment);
    assertProviderReference(purchase.scope, 'customer', payment.customer);
    if (!isSameReference(checkout, payment.checkout) || (purchase.customer && !isSameReference(purchase.customer, payment.customer))
        || !matchesPurchaseOperation(purchase, payment) || payment.status !== 'succeeded'
        || payment.reversals !== 'none' || (payment.authorization && !isPostpaidInitial(purchase))) {
        throw invalidPurchase('The payment does not match the saved purchase.');
    }
    const common: PurchaseProof = {
        receiptId: providerPurchaseReceiptId(payment.payment, purpose), subject: purchase.subject, operationId: purchase._id,
        scope: purchase.scope, offerVersion: purchase.offerVersion, offer: purchase.offer, customer: payment.customer,
        payment: payment.payment, price: purchase.price,
    };
    if (purpose === 'wallet_topup') {
        const lot = confirmManualWalletPurchase({
            checkout, operationId: purchase._id, offer: purchase.offer, customer: purchase.customer ?? payment.customer, credit: purchase.price,
        }, payment);
        return { ...common, receiptId: lot.id, purpose, amountMicros: lot.amountMicros };
    }
    const terms = purchase.terms;
    if (!terms || payment.total.currency.toUpperCase() !== purchase.price.currency.toUpperCase()
        || payment.netMinor !== purchase.price.amountMinor || !Number.isSafeInteger(payment.total.amountMinor)
        || payment.total.amountMinor < purchase.price.amountMinor) throw invalidPurchase('The confirmed payment does not cover the published offer.');
    if (purpose === 'lifetime') {
        if (payment.kind !== 'one_time' || payment.servicePeriods.length || payment.products.length !== 1
            || payment.products[0].quantity !== 1 || !isSameReference(purchase.offer, payment.products[0].offer)) {
            throw invalidPurchase('The payment does not prove this Lifetime purchase.');
        }
        return { ...common, purpose, terms };
    }
    if (isPostpaidInitial(purchase)) {
        const authorization = payment.authorization;
        const periodStart = new Date(payment.createdAt ?? '');
        if (!authorization || payment.kind !== 'on_demand' || !adapter.postpaid || terms.interval !== 'month' || !Number.isFinite(+periodStart)
            || +periodStart < +purchase.createdAt - 60_000 || +periodStart > Date.now() + 60_000
            || (payment.products.length && (payment.products.length !== 1 || payment.products[0].quantity !== 1
                || !isSameReference(purchase.offer, payment.products[0].offer)))) {
            throw invalidPurchase('The initial payment does not prove this postpaid contract.');
        }
        assertProviderReference(purchase.scope, 'authorization', authorization);
        const remote = await adapter.postpaid.retrieveAuthorization(authorization);
        if (!isSameReference(authorization, remote.authorization) || !isSameReference(payment.customer, remote.customer)
            || !isSameReference(purchase.offer, remote.offer) || remote.operationId !== purchase._id
            || remote.status !== 'ready' || !remote.hasPaymentMethod) {
            throw invalidPurchase('The verified payment method does not match this postpaid checkout.');
        }
        return { ...common, purpose, terms, authorization, periodStart, periodEnd: utcMonthBoundary(periodStart, 1), cancelAtPeriodEnd: false };
    }
    if (payment.kind !== 'subscription_start' || payment.products.length || payment.servicePeriods.length !== 1 || !adapter.recurring) {
        throw invalidPurchase('The payment does not prove this subscription purchase.');
    }
    const coverage = payment.servicePeriods[0];
    assertProviderReference(purchase.scope, 'subscription', coverage.subscription);
    const periodStart = new Date(coverage.startsAt), periodEnd = new Date(coverage.endsAt);
    if (!Number.isFinite(periodStart.getTime()) || !Number.isFinite(periodEnd.getTime()) || periodStart >= periodEnd) {
        throw invalidPurchase('The payment has no valid service period.');
    }
    const interval = terms.interval;
    if (interval === 'lifetime' || +periodEnd !== +utcMonthBoundary(periodStart, interval === 'year' ? 12 : 1)
        || (coverage.prorationFactor !== undefined && !/^1(?:\.0+)?$/.test(coverage.prorationFactor))
        || (payment.subscription && !isSameReference(payment.subscription, coverage.subscription))) {
        throw invalidPurchase('The payment does not cover the full published billing interval.');
    }
    const subscription = await adapter.recurring.retrieve(coverage.subscription);
    if (!isSameReference(coverage.subscription, subscription.subscription) || !isSameReference(payment.customer, subscription.customer)
        || !isSameReference(purchase.offer, subscription.offer) || (subscription.interval !== undefined && subscription.interval !== interval)) {
        throw invalidPurchase('The subscription does not match the paid offer.');
    }
    const nextBill = Date.parse(subscription.nextBillingAt);
    const currentStart = subscription.currentPeriodStartsAt === undefined ? undefined : Date.parse(subscription.currentPeriodStartsAt);
    // A delayed checkout may be reconciled after the provider has advanced.
    // An overlapping current term must still agree with the original paid dates.
    if (!Number.isFinite(nextBill) || nextBill < +periodEnd || (currentStart !== undefined && (!Number.isFinite(currentStart)
        || currentStart >= nextBill || (currentStart < +periodEnd && (currentStart !== +periodStart || nextBill !== +periodEnd))))) {
        throw invalidPurchase('The provider billing dates do not match this paid service period.');
    }
    if (terms.replacement) verifyReplacementCoverage(terms.replacement, payment, coverage.subscription, periodStart);
    return { ...common, purpose, terms, subscription: coverage.subscription, periodStart, periodEnd, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd };
}

function verifyReplacementCoverage(source: ReplacementSubscriptionCheckout, payment: PaymentSnapshot,
    subscription: ExternalReference<'subscription'>, periodStart: Date) {
    const sourceEnd = Date.parse(source.sourceCoverage.endsAt);
    const [coverage] = payment.servicePeriods;
    if (isSameReference(subscription, source.sourceSubscription) || isSameReference(payment.payment, source.sourceInitialPayment)
        || isSameReference(payment.payment, source.sourceCoverage.payment) || !Number.isFinite(sourceEnd) || +periodStart < sourceEnd
        || !/^1(?:\.0+)?$/.test(coverage.prorationFactor ?? '')) {
        throw invalidPurchase('The payment does not prove a fresh, non-overlapping replacement subscription.');
    }
}

async function fulfillPayment(purchase: Purchase, proof: VerifiedProviderPurchase, deps: ReconciliationDependencies) {
    const db = deps.db, now = clock(deps), paymentKey = scopedKey(proof.payment), token = randomUUID();
    const lease = { token, until: new Date(now.getTime() + CLAIM_WINDOW_MS) };
    try { await claims(db).insertOne({ _id: paymentKey, purchaseId: purchase._id, lease }); }
    catch (error) {
        if (!conflict(error)) throw error;
        const existing = await claims(db).findOne({ _id: paymentKey });
        if (!existing || existing.purchaseId !== purchase._id) throw invalidPurchase('The provider payment is already tied to another purchase.');
        if (existing.fulfilledAt) return true;
        const claimed = await claims(db).updateOne({
            _id: paymentKey, purchaseId: purchase._id, fulfilledAt: { $exists: false },
            $or: [{ lease: { $exists: false } }, { 'lease.until': { $lte: now } }],
        }, { $set: { lease } });
        if (!claimed.matchedCount) return false;
    }
    const fence = { _id: paymentKey, purchaseId: purchase._id, 'lease.token': token };
    try {
        await deps.fulfill(proof);
        const marked = await claims(db).updateOne(fence, { $set: { fulfilledAt: clock(deps) }, $unset: { lease: '' } });
        return marked.matchedCount === 1;
    } catch (error) {
        await claims(db).updateOne(fence, { $unset: { lease: '' } });
        throw error;
    }
}

async function reconcile(
    purchase: Purchase, deps: ReconciliationDependencies, hintedPayment?: PaymentSnapshot,
): Promise<ProviderPurchaseStatus> {
    if (!isSameScope(purchase.scope, deps.adapter.scope)) throw invalidPurchase('The adapter does not own this billing operation.');
    if (purchase.status === 'paid' || !purchase.checkout) return purchaseStatus(purchase);
    const checkout = await deps.adapter.retrieveCheckout(purchase.checkout);
    if (!isSameReference(purchase.checkout, checkout.checkout)) throw invalidPurchase('The checkout does not match the saved purchase.');
    if (checkout.closedWithoutPayment && !checkout.payment && !hintedPayment) {
        // A prior payment or a concurrent fulfillment keeps this slot fenced,
        // even if a later checkout read unexpectedly omits the payment.
        await purchases(deps.db).updateOne({
            _id: purchase._id, checkoutKey: purchase.checkoutKey, payment: { $exists: false }, paymentObserved: { $ne: true }, status: COMPLETED,
        }, { $set: { status: 'canceled', updatedAt: clock(deps) }, $unset: { activeSlot: '', url: '', customerActionUrl: '' } });
        return (await getProviderPurchaseStatus(purchase.subject, purchase._id, deps.db))!;
    }
    if (!checkout.payment) return purchaseStatus(purchase);
    assertProviderReference(purchase.scope, 'payment', checkout.payment);
    if (!purchase.paymentObserved) {
        // Keep this evidence even if fetching or validating the payment fails.
        await purchases(deps.db).updateOne({ _id: purchase._id }, { $set: { paymentObserved: true } });
    }
    if (hintedPayment && !isSameReference(checkout.payment, hintedPayment.payment)) return purchaseStatus(purchase);
    const payment = hintedPayment ?? await deps.adapter.retrievePayment(checkout.payment);
    assertProviderReference(purchase.scope, 'customer', payment.customer);
    if (!isSameReference(checkout.payment, payment.payment) || !isSameReference(purchase.checkout, payment.checkout)
        || !matchesPurchaseOperation(purchase, payment)
        || (purchase.customer && !isSameReference(purchase.customer, payment.customer))) {
        await purchases(deps.db).updateOne({ _id: purchase._id, status: COMPLETED }, {
            $set: { status: 'needs_review', updatedAt: clock(deps) },
        });
        throw invalidPurchase('The current payment does not match this checkout.');
    }
    const paymentKey = scopedKey(payment.payment);
    const save = async (status: State, confirmed = false) => {
        const customerActionUrl = canContinuePayment(status) ? actionUrlFor(purchase, payment) : undefined;
        const unset: { customerActionUrl?: ''; activeSlot?: ''; url?: '' } = { ...(!customerActionUrl ? { customerActionUrl: '' } : {}),
            ...(status === 'paid' ? { ...(purchase.purpose === 'wallet_topup' ? { activeSlot: '' } : {}), url: '' } : {}) };
        await purchases(deps.db).updateOne({
            _id: purchase._id, status: COMPLETED,
            confirmedPaymentKey: confirmed ? paymentKey : { $exists: false },
            // A delayed failed payment read must not replace a newer payment link.
            ...(!confirmed ? { updatedAt: purchase.updatedAt, payment: purchase.payment ?? { $exists: false } } : {}),
        }, {
            $set: { status, payment: payment.payment, updatedAt: clock(deps), ...(customerActionUrl ? { customerActionUrl } : {}) },
            ...(Object.keys(unset).length ? { $unset: unset } : {}),
        });
        return (await getProviderPurchaseStatus(purchase.subject, purchase._id, deps.db))!;
    };
    if (payment.status !== 'succeeded') {
        if (purchase.confirmedPaymentKey) return purchaseStatus(purchase);
        return save(payment.status === 'uncertain' ? 'needs_review' : payment.status);
    }
    let proof: VerifiedProviderPurchase;
    try { proof = await verifyPurchase(purchase, purchase.checkout, payment, deps.adapter); }
    catch (error) {
        await save('needs_review', purchase.purpose === 'subscription' && purchase.confirmedPaymentKey === paymentKey);
        throw error;
    }
    if (purchase.confirmedPaymentKey !== paymentKey) {
        const pinned = await purchases(deps.db).updateOne({
            _id: purchase._id, activeSlot: purchase.activeSlot, status: COMPLETED,
            $or: [{ confirmedPaymentKey: { $exists: false } }, { confirmedPaymentKey: paymentKey }],
        }, { $set: { confirmedPaymentKey: paymentKey, payment: proof.payment } });
        if (!pinned.matchedCount) throw invalidPurchase('A different payment is already confirmed for this purchase.');
    }
    try {
        if (!await fulfillPayment(purchase, proof, deps)) return save('pending', true);
    } catch (error) {
        if (purchase.terms?.replacement) await save('needs_review', true);
        throw error;
    }
    return save('paid', true);
}

export async function reconcileProviderPurchase(subject: string, operationId: string, deps: ReconciliationDependencies): Promise<ProviderPurchaseStatus | null> {
    const purchase = await purchases(deps.db).findOne({ _id: operationId, subject });
    return purchase ? reconcile(purchase, deps) : null;
}

export async function reconcileProviderPayment(ref: ExternalReference<'payment'>, deps: ReconciliationDependencies): Promise<ProviderPurchaseStatus | null> {
    assertProviderReference(deps.adapter.scope, 'payment', ref);
    const payment = await deps.adapter.retrievePayment(ref);
    if (!isSameReference(ref, payment.payment)) throw invalidPurchase('The adapter returned a different payment.');
    return reconcileProviderPaymentSnapshot(payment, deps);
}

export async function reconcileProviderPaymentSnapshot(payment: PaymentSnapshot, deps: ReconciliationDependencies): Promise<ProviderPurchaseStatus | null> {
    const setup = payment.postpaidCorrelation?.purpose === 'setup' ? payment.postpaidCorrelation : undefined;
    const operation = setup ?? payment.correlation;
    if (!payment.checkout || !operation || (!setup && ['renewal', 'authorization', 'on_demand'].includes(payment.kind))) return null;
    const checkout = payment.checkout;
    assertProviderReference(deps.adapter.scope, 'payment', payment.payment);
    assertProviderReference(deps.adapter.scope, 'checkout', checkout);
    const rows = purchases(deps.db);
    const purchase = await rows.findOne({ _id: operation.operationId });
    if (!purchase || purchase.status === 'paid' || !purchase.activeSlot || !isSameScope(purchase.scope, deps.adapter.scope)
        || !matchesPurchaseOperation(purchase, payment)) return null;
    if (purchase.checkout) return isSameReference(purchase.checkout, checkout) ? reconcile(purchase, deps, payment) : null;
    // A lost POST response can be recovered through mutual links on a paid
    // payment and checkout. Account and offer proof is required before binding.
    if (payment.status !== 'succeeded' || payment.reversals !== 'none'
        || !['awaiting_provider', 'needs_review'].includes(purchase.status)) return null;
    const remote = await deps.adapter.retrieveCheckout(checkout);
    if (!isSameReference(checkout, remote.checkout) || !isSameReference(payment.payment, remote.payment)) return null;
    await verifyPurchase(purchase, checkout, payment, deps.adapter);
    await rows.updateOne({ _id: purchase._id, activeSlot: purchase.activeSlot, status: COMPLETED,
        checkoutKey: { $exists: false } }, {
        $set: { checkout, checkoutKey: scopedKey(checkout), paymentObserved: true, updatedAt: clock(deps) },
    });
    const current = await rows.findOne({ _id: purchase._id });
    return current?.checkout && isSameReference(current.checkout, checkout) ? reconcile(current, deps, payment) : null;
}

async function recoverUnlinkedCheckout(purchase: Purchase, deps: ReconciliationDependencies) {
    const postpaid = isPostpaidInitial(purchase);
    let page: number | undefined = postpaid ? purchase.postpaidHistoryPage ?? 0 : 0;
    for (let searched = 0; searched < 2 && page !== undefined; searched++) {
        const query: { customer?: ExternalReference<'customer'>; since: Date; operationId: string; page: number; limit: number } = {
            customer: purchase.customer, since: purchase.createdAt, operationId: purchase._id, page, limit: 30,
        };
        const found: { payments: ExternalReference<'payment'>[]; nextPage?: number } | undefined = postpaid
            ? await deps.adapter.postpaid?.listPayments(query)
            : await deps.adapter.paymentHistory?.list({ ...query, status: 'succeeded' });
        if (!found) return null;
        for (const ref of found.payments) {
            const result = await reconcileProviderPayment(ref, deps);
            if (result?.operationId === purchase._id) return result;
        }
        page = found.nextPage;
    }
    if (postpaid && (page ?? 0) !== (purchase.postpaidHistoryPage ?? 0)) {
        await purchases(deps.db).updateOne({ _id: purchase._id, checkout: { $exists: false }, status: COMPLETED },
            { $set: { postpaidHistoryPage: page ?? 0 } });
    }
    return null;
}

/** Recover known checkouts when a webhook is delayed or never arrives. */
export async function reconcilePendingProviderPurchases(deps: ReconciliationDependencies, limit = 10) {
    const result = { checked: 0, paid: 0, failed: 0 };
    const max = Math.min(Math.max(Math.trunc(limit) || 0, 0), 20);
    if (!max) return result;
    const { provider, merchantAccount, environment } = deps.adapter.scope;
    const now = clock(deps);
    const rows = await purchases(deps.db).find({
        'scope.provider': provider, 'scope.merchantAccount': merchantAccount, 'scope.environment': environment,
        status: COMPLETED, activeSlot: { $exists: true },
        $or: [{ checkedAt: { $exists: false } }, { checkedAt: { $lte: new Date(now.getTime() - 60_000) } }],
    }).sort({ checkedAt: 1, _id: 1 }).limit(max).toArray();
    for (const row of rows) {
        const at = clock(deps);
        if (at.getTime() - now.getTime() > 45_000) break;
        await purchases(deps.db).updateOne({ _id: row._id }, { $set: { checkedAt: at } });
        result.checked++;
        try {
            const status = row.checkout ? await reconcile(row, deps) : await recoverUnlinkedCheckout(row, deps);
            if (status?.status === 'paid') result.paid++;
        } catch {
            result.failed++;
        }
    }
    return result;
}
