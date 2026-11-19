import type Stripe from 'stripe';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { getInvoiceSubscriptionId, invoiceLinePriceId } from '@/lib/stripe/objects';
import type { BillingChangeOperation } from '@/lib/stripe/plan-change';
import { assertHostedPlanInvoice, HostedPlanInvoiceMismatchError } from '@/lib/stripe/plan-change-payment';
import { migrationEvidenceKey, type MigrationSourceAccount } from './migration-baseline';

const objectId = (value: string | { id: string } | null | undefined) => typeof value === 'string' ? value : value?.id;
const endedUsageReasons = new Set(['usage_subscription_canceled', 'subscription_payment_required']);

export function hasEndedLifetimeUsageSetup(user: Pick<User, 'lifetimePurchase' | 'lifetimeUsageSetup' | 'stripeSubscriptionId' | 'stripeSubscriptionStatus'>) {
    const { lifetimePurchase: purchase, lifetimeUsageSetup: usage } = user;
    return !!purchase && !!usage && usage.checkoutSessionId === purchase.checkoutSessionId && Boolean(usage.subscriptionId)
        && usage.subscriptionId === user.stripeSubscriptionId && user.stripeSubscriptionStatus === 'canceled'
        && (usage.state === 'ready' || usage.state === 'needs_action' && endedUsageReasons.has(usage.lastErrorCode ?? ''));
}

interface LifetimeSource {
    ownershipReceipt: string;
    purchasedAt: number;
    lifetimePriceId: string;
    catalogVersion: string;
    subject: string;
    customer: string;
    usageGeneration: number;
    usagePrices: { storage: string; transcription: string };
}
export type StripeLifetimeSource = LifetimeSource & ({ proof: 'checkout'; paymentIntentId: string }
    | { proof: 'invoice'; invoiceId: string; operation: BillingChangeOperation; paymentIntentId?: string });

export async function readReviewedLifetimeOwnership(db: Db, user: User, subject: string, customer: string,
    ownership: MigrationSourceAccount['lifetimeOwnership']): Promise<StripeLifetimeSource | undefined> {
    const purchase = user.lifetimePurchase, usage = user.lifetimeUsageSetup, catalogVersion = user.billingCatalogVersion;
    const purchasedAt = purchase?.purchasedAt instanceof Date ? purchase.purchasedAt.getTime() : NaN;
    const generation = usage?.generation ?? 0;
    if (!purchase || !catalogVersion || !usage || !hasEndedLifetimeUsageSetup(user) || user.billingEntitlement?.source !== 'lifetime'
        || !Number.isSafeInteger(purchasedAt) || purchasedAt <= 0 || ownership?.proof !== purchase.proof
        || ownership?.purchasedAt !== purchase.purchasedAt.toISOString() || ownership.catalogVersion !== catalogVersion
        || ownership.receipt !== migrationEvidenceKey('stripe-lifetime', purchase.checkoutSessionId)
        || ownership.sourceOffer !== migrationEvidenceKey('stripe-price', purchase.priceId)
        || !Number.isSafeInteger(generation) || generation < 0 || ownership.usage?.generation !== generation
        || !usage.priceIds.storage || !usage.priceIds.transcription || usage.priceIds.storage === usage.priceIds.transcription
        || ownership.usage.storagePrice !== migrationEvidenceKey('stripe-price', usage.priceIds.storage)
        || ownership.usage.transcriptionPrice !== migrationEvidenceKey('stripe-price', usage.priceIds.transcription)) return;
    const catalog = await db.collection<{ _id: string }>('billing_catalog_versions').findOne({ _id: catalogVersion,
        'plan.key': purchase.planKey, 'plan.interval': 'lifetime', 'plan.stripePriceId': purchase.priceId });
    if (!catalog) return;
    const source = { ownershipReceipt: purchase.checkoutSessionId, purchasedAt: Math.floor(purchasedAt / 1_000),
        catalogVersion, lifetimePriceId: purchase.priceId, subject, customer, usageGeneration: generation, usagePrices: usage.priceIds };
    const entitlement = user.billingEntitlement.reference;
    if (!entitlement || ownership.entitlementReceipt !== migrationEvidenceKey('stripe-lifetime-entitlement', entitlement)
        || ownership.payment !== (purchase.paymentIntentId && migrationEvidenceKey('stripe-lifetime-payment', purchase.paymentIntentId))) return;
    if (purchase.proof === 'checkout') {
        if (purchase.paymentIntentId && entitlement === purchase.checkoutSessionId && purchasedAt % 1_000 === 0) {
            return { ...source, proof: 'checkout', paymentIntentId: purchase.paymentIntentId };
        }
        return;
    }
    if (purchase.proof !== 'invoice' || !purchase.invoiceId || !purchase.operationId || entitlement !== purchase.invoiceId
        || purchase.checkoutSessionId !== `invoice:${purchase.invoiceId}`
        || ownership.conversionInvoice !== migrationEvidenceKey('stripe-invoice', purchase.invoiceId)
        || ownership.conversionOperation !== migrationEvidenceKey('stripe-lifetime-conversion', purchase.operationId)) return;
    const operation = await db.collection<BillingChangeOperation>('billing_operations').findOne({ _id: purchase.operationId,
        authSubject: subject, customerId: customer, subscriptionId: usage.subscriptionId, state: 'applied', kind: 'lifetime_conversion', invoiceId: purchase.invoiceId,
        'target.key': purchase.planKey, 'target.interval': 'lifetime', 'target.stripePriceId': purchase.priceId,
        'target.billingCatalogVersion': catalogVersion });
    if (!operation || !(operation.appliedAt instanceof Date) || !Number.isFinite(+operation.appliedAt) || +operation.appliedAt < purchasedAt
        || !(operation.createdAt instanceof Date) || !Number.isFinite(+operation.createdAt) || +operation.createdAt > purchasedAt
        || operation.preview?.currency !== 'usd' || operation.preview.targetPlanKey !== purchase.planKey) return;
    return { ...source, proof: 'invoice', invoiceId: purchase.invoiceId, operation,
        ...(purchase.paymentIntentId ? { paymentIntentId: purchase.paymentIntentId } : {}) };
}

function provesEndedUsageContract(subscription: Stripe.Subscription, source: StripeLifetimeSource, boundarySeconds: number) {
    const { items, metadata } = subscription;
    const ownedUsage = source.proof === 'checkout'
        ? metadata?.authSubject === source.subject && metadata.lifetimeCheckoutSessionId === source.ownershipReceipt
            && Number(metadata.billingGeneration || 0) === source.usageGeneration
        : metadata?.billingOperationId === source.operation._id && metadata.selectedPriceId === source.lifetimePriceId
            && metadata.selectedPlanKey === source.operation.target.key && metadata.billingCatalogVersion === source.catalogVersion
            && source.usageGeneration === 0;
    if (subscription.status !== 'canceled' || !subscription.ended_at || subscription.ended_at > boundarySeconds
        || !ownedUsage || items?.has_more || items?.data?.length !== 2) return false;
    const prices = new Set(items.data.flatMap(({ price }) => price.currency === 'usd' && price.recurring?.usage_type === 'metered'
        && price.recurring.interval === 'month' && price.recurring.interval_count === 1 && price.recurring.meter ? [price.id] : []));
    return prices.size === 2 && prices.has(source.usagePrices.storage) && prices.has(source.usagePrices.transcription);
}

interface LifetimeRemote {
    subscription: Stripe.Subscription;
    invoices: Stripe.Invoice[];
    intents: Stripe.PaymentIntent[];
    charges: Stripe.Charge[];
    live: boolean;
    boundarySeconds: number;
}
type CheckoutSource = Extract<StripeLifetimeSource, { proof: 'checkout' }>;
type InvoiceSource = Extract<StripeLifetimeSource, { proof: 'invoice' }>;

/** Prove a recorded one-time Checkout purchase and its separately ended meter subscription. */
async function proveStripeLifetimeCheckout(stripe: Stripe, source: CheckoutSource, remote: LifetimeRemote) {
    const session = await stripe.checkout.sessions.retrieve(source.ownershipReceipt);
    const amount = session.amount_total;
    if (session.id !== source.ownershipReceipt || session.mode !== 'payment' || session.status !== 'complete' || session.payment_status !== 'paid'
        || session.currency !== 'usd' || amount == null || !Number.isSafeInteger(amount) || amount <= 0
        || session.livemode !== remote.live || objectId(session.customer) !== source.customer || objectId(session.payment_intent) !== source.paymentIntentId
        || (session.client_reference_id || session.metadata?.authSubject) !== source.subject
        || session.metadata?.billingCatalogVersion !== source.catalogVersion
        || session.created !== source.purchasedAt || session.created > remote.boundarySeconds) return;
    const lines = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100 });
    const [line] = lines.data;
    if (lines.has_more || lines.data.length !== 1 || line.quantity !== 1 || line.amount_total !== amount || line.currency !== 'usd'
        || line.price?.id !== source.lifetimePriceId) return;
    const price = await stripe.prices.retrieve(source.lifetimePriceId);
    if (price.id !== source.lifetimePriceId || price.type !== 'one_time' || price.livemode !== remote.live || price.currency !== 'usd') return;
    const intent = remote.intents.find(row => row.id === source.paymentIntentId);
    const charge = remote.charges.find(row => row.id === objectId(intent?.latest_charge));
    if (intent?.status !== 'succeeded' || intent.currency !== 'usd' || intent.amount_received !== amount || intent.amount !== amount
        || intent.created > remote.boundarySeconds || !charge || charge.status !== 'succeeded' || !charge.paid || !charge.captured
        || charge.currency !== 'usd' || charge.amount !== amount || charge.amount_captured !== amount || charge.created > remote.boundarySeconds
        || objectId(charge.payment_intent) !== intent.id || charge.refunded || charge.amount_refunded || charge.disputed) return;
    return { paymentIntentId: intent.id, chargeId: charge.id, preview: { proof: 'checkout' as const, amountMinor: amount, currency: 'usd' as const,
        paymentEvidence: migrationEvidenceKey('stripe-lifetime-payment', intent.id), purchaseEvidence: migrationEvidenceKey('stripe-lifetime', session.id) } };
}

async function confirmsConversionLines(stripe: Stripe, source: InvoiceSource, invoice: Stripe.Invoice) {
    const { operation, lifetimePriceId } = source;
    if (operation.paymentMode === 'hosted_invoice') {
        const frozen = operation.hostedInvoice?.lines;
        const purchases = frozen?.filter(line => line.role === 'lifetime');
        if (getInvoiceSubscriptionId(invoice) || !invoice.lines || invoice.lines.has_more || !frozen
            || purchases?.length !== 1 || purchases[0].originalPriceId !== lifetimePriceId
            || purchases[0].netAmountMinor <= 0 || frozen.some(line => line.role !== 'lifetime' && (line.role !== 'credit' || line.netAmountMinor > 0))) return false;
        try { await assertHostedPlanInvoice(operation, invoice, stripe); }
        catch (error) {
            if (error instanceof HostedPlanInvoiceMismatchError) return false;
            throw error;
        }
        return true;
    }
    if (operation.paymentMode !== undefined || getInvoiceSubscriptionId(invoice) !== operation.subscriptionId
        || !['subscription_update', 'manual'].includes(invoice.billing_reason ?? '')
        || (invoice.metadata?.billingOperationId || invoice.parent?.subscription_details?.metadata?.billingOperationId) !== operation._id) return false;
    const lines: Stripe.InvoiceLineItem[] = [];
    for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 50 })) {
        if (lines.length >= 50) return false;
        lines.push(line);
    }
    if (new Set(lines.map(line => line.id)).size !== lines.length || lines.some(line => line.livemode !== invoice.livemode || line.currency !== 'usd')) return false;
    const purchase = lines.filter(line => invoiceLinePriceId(line) === lifetimePriceId && line.parent?.type === 'invoice_item_details'
        && line.quantity === 1 && line.amount > 0 && line.metadata?.billingOperationId === operation._id && line.metadata.purpose === 'lifetime_purchase'
        && (line.discount_amounts ?? []).every(discount => discount.amount === 0));
    return purchase.length === 1 && lines.every(line => line === purchase[0] || line.amount <= 0
        && invoiceLinePriceId(line) === operation.sourceBasePriceId && line.parent?.type === 'subscription_item_details'
        && line.parent.subscription_item_details?.subscription === operation.subscriptionId && line.parent.subscription_item_details.proration === true);
}

async function proveStripeLifetimeInvoice(stripe: Stripe, source: InvoiceSource, remote: LifetimeRemote) {
    const { operation } = source;
    const invoice = remote.invoices.find(row => row.id === source.invoiceId);
    if (!invoice || invoice.livemode !== remote.live || objectId(invoice.customer) !== source.customer || invoice.status !== 'paid'
        || invoice.currency !== 'usd' || invoice.amount_remaining !== 0 || invoice.amount_overpaid !== 0
        || invoice.next_payment_attempt !== null
        || invoice.pre_payment_credit_notes_amount !== 0 || invoice.post_payment_credit_notes_amount !== 0
        || invoice.starting_balance !== 0 || invoice.ending_balance !== 0 && invoice.ending_balance !== null
        || !Number.isSafeInteger(invoice.created) || invoice.created <= 0
        || !invoice.status_transitions?.paid_at || !Number.isSafeInteger(invoice.status_transitions.paid_at) || invoice.status_transitions.paid_at > source.purchasedAt
        || invoice.created > invoice.status_transitions.paid_at || invoice.created < Math.floor(+operation.createdAt / 1_000)
        || source.purchasedAt > remote.boundarySeconds || invoice.amount_due !== operation.preview.amountDueMinor
        || !await confirmsConversionLines(stripe, source, invoice)) return;
    const amount = invoice.amount_paid;
    if (amount === 0 && invoice.amount_due === 0) return { blocker: 'source_lifetime_conversion_no_immutable_concession' as const };
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount !== invoice.amount_due || amount !== invoice.total
        || (invoice.amount_paid_off_stripe ?? 0) !== 0) return;
    const payments: Stripe.InvoicePayment[] = [];
    for await (const payment of stripe.invoicePayments.list({ invoice: invoice.id, limit: 2 })) {
        if (payments.length) return;
        payments.push(payment);
    }
    const [allocation] = payments;
    const intentId = objectId(allocation?.payment.payment_intent);
    if (!allocation || allocation.payment.type !== 'payment_intent' || !intentId || allocation.livemode !== remote.live
        || objectId(allocation.invoice) !== source.invoiceId || allocation.status !== 'paid' || allocation.currency !== 'usd'
        || allocation.amount_paid !== amount || source.paymentIntentId && source.paymentIntentId !== intentId) return;
    const intent = remote.intents.find(row => row.id === intentId);
    const charge = remote.charges.find(row => row.id === objectId(intent?.latest_charge));
    if (!intent || intent.status !== 'succeeded' || intent.currency !== 'usd' || intent.amount_received !== amount || intent.amount !== amount
        || intent.metadata?.purpose === 'usage_topup' || intent.created > source.purchasedAt || !charge || charge.status !== 'succeeded' || !charge.paid
        || !charge.captured || charge.currency !== 'usd' || charge.amount_captured !== amount || charge.amount !== amount
        || charge.created > source.purchasedAt || objectId(charge.payment_intent) !== intent.id || charge.refunded || charge.amount_refunded !== 0 || charge.disputed) return;
    return { paymentIntentId: intent.id, chargeId: charge.id, invoiceId: invoice.id, conversionOperationId: operation._id,
        preview: { proof: 'invoice' as const, amountMinor: amount, currency: 'usd' as const,
            paymentEvidence: migrationEvidenceKey('stripe-lifetime-payment', intent.id),
            purchaseEvidence: migrationEvidenceKey('stripe-lifetime', source.ownershipReceipt) } };
}

export function proveStripeLifetimeOwnership(stripe: Stripe, source: StripeLifetimeSource, remote: LifetimeRemote) {
    if (!provesEndedUsageContract(remote.subscription, source, remote.boundarySeconds)) return;
    return source.proof === 'checkout' ? proveStripeLifetimeCheckout(stripe, source, remote) : proveStripeLifetimeInvoice(stripe, source, remote);
}
