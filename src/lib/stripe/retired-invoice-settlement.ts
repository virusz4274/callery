import 'server-only';
import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import type { FinancialSettlement } from './financial-settlement';
import { getInvoiceSubscriptionId, stripeObjectId } from './objects';
import { PREPAID_TOPUPS, type PrepaidTopup } from './prepaid-topup';
import { findRetiredStripeAccount, RETIRED_STRIPE_EVENTS, type SourceEnvironment } from './retired-source-events';

type StripeReads = Pick<Stripe, 'accounts' | 'customers' | 'subscriptions' | 'invoices' | 'invoicePayments' | 'paymentIntents'
    | 'charges' | 'refunds' | 'disputes' | 'creditNotes'>;

export interface RetiredInvoiceRequest {
    subject: string;
    authorizationId: string;
    merchantAccount: string;
    environment: SourceEnvironment;
    invoiceId: string;
}

const invoiceReasons = new Set(['subscription', 'subscription_create', 'subscription_cycle', 'subscription_update', 'subscription_threshold']);
const terminalDisputes = new Set(['won', 'warning_closed']);

export class RetiredInvoiceReviewError extends Error {}

function requireEvidence(value: unknown, message: string): asserts value {
    if (!value) throw new RetiredInvoiceReviewError(message);
}

const minor = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function complete<T extends { id: string }>(page: { data: T[]; has_more: boolean }, limit: number, kind: string) {
    requireEvidence(page.has_more === false && page.data.length <= limit && new Set(page.data.map(row => row.id)).size === page.data.length,
        `The ${kind} evidence exceeds the supported complete lookup.`);
    return [...page.data].sort((left, right) => left.id.localeCompare(right.id));
}

async function sourceOwner(db: Db, request: RetiredInvoiceRequest) {
    requireEvidence(/^[\w-]{1,200}$/.test(request.authorizationId) && request.subject.length > 0 && request.subject.length <= 256 && !/[\s@]/.test(request.subject)
        && /^acct_[A-Za-z0-9]+$/.test(request.merchantAccount) && /^in_[A-Za-z0-9]+$/.test(request.invoiceId)
        && ['test', 'live'].includes(request.environment), 'Specify the exact retired Stripe migration and invoice scope.');
    const profile = await db.collection<User>(Collections.USERS).findOne({ authSubject: request.subject })
        ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: request.subject });
    const migration = profile?.billingMigration;
    requireEvidence(migration?.state === 'applied' && (migration.sourceKind === undefined || migration.sourceKind === 'subscription')
        && migration.authorizationId === request.authorizationId
        && migration.sourceScope.provider === 'stripe' && migration.sourceScope.merchantAccount === request.merchantAccount
        && migration.sourceScope.environment === request.environment, 'The account does not own this retired recurring Stripe migration.');
    const customer = migration.retiredStripe.stripeCustomerId, subscription = migration.retiredStripe.stripeSubscriptionId;
    requireEvidence(customer && /^cus_[A-Za-z0-9]+$/.test(customer) && subscription && /^sub_[A-Za-z0-9]+$/.test(subscription),
        'The original retired Stripe customer and subscription are unavailable.');
    const owner = await findRetiredStripeAccount(db, customer, request.environment, request.merchantAccount);
    requireEvidence(owner?.subject === request.subject && owner.migration.authorizationId === request.authorizationId
        && owner.migration.retiredStripe.stripeSubscriptionId === subscription, 'The retired Stripe account ownership changed.');
    return { customer, subscription, live: request.environment === 'live' };
}

type SourceOwner = Awaited<ReturnType<typeof sourceOwner>>;

async function verifyCapturedCharge(stripe: StripeReads, charge: Stripe.Charge, intentId: string, amount: number, owner: SourceOwner) {
    const chargeId = charge.id;
    requireEvidence(charge.status === 'succeeded' && charge.paid && charge.captured && charge.amount_captured === amount
        && minor(charge.amount_refunded), 'An original charge does not prove the exact captured recurring invoice payment.');
    const [refundList, disputeList] = await Promise.all([
        stripe.refunds.list({ charge: chargeId, limit: 30 }), stripe.disputes.list({ charge: chargeId, limit: 30 }),
    ]);
    const refunds = complete(refundList, 30, 'refund').map(refund => {
        requireEvidence(/^re_[A-Za-z0-9]+$/.test(refund.id) && stripeObjectId(refund.charge) === chargeId
            && stripeObjectId(refund.payment_intent) === intentId && refund.currency === 'usd' && minor(refund.amount) && refund.amount > 0
            && (refund.status === 'succeeded' || refund.status === 'failed' || refund.status === 'canceled'),
        'An original charge has a pending or unverified refund.');
        return { id: refund.id, status: refund.status, amountMinor: refund.amount };
    });
    const disputes = complete(disputeList, 30, 'dispute').map(dispute => {
        requireEvidence(/^dp_[A-Za-z0-9]+$/.test(dispute.id) && dispute.livemode === owner.live && stripeObjectId(dispute.charge) === chargeId
            && stripeObjectId(dispute.payment_intent) === intentId && dispute.currency === 'usd' && minor(dispute.amount)
            && dispute.amount > 0 && dispute.amount <= amount && terminalDisputes.has(dispute.status),
        'An original invoice charge has a dispute that needs separate settlement.');
        return { id: dispute.id, status: dispute.status, amountMinor: dispute.amount };
    });
    const returned = refunds.reduce((sum, refund) => sum + (refund.status === 'succeeded' ? refund.amountMinor : 0), 0);
    requireEvidence(returned === charge.amount_refunded && returned <= amount && charge.refunded === (returned === amount)
        && (!charge.disputed || disputes.length > 0), 'The original charge and its refund or dispute history do not agree.');
    return { id: chargeId, returned, refunds, disputes };
}

async function verifyAllocation(stripe: StripeReads, allocation: Stripe.InvoicePayment, invoice: Stripe.Invoice, owner: SourceOwner) {
    const intentId = stripeObjectId(allocation.payment.payment_intent);
    requireEvidence(stripeObjectId(allocation.invoice) === invoice.id && allocation.livemode === owner.live && allocation.currency === 'usd'
        && allocation.payment.type === 'payment_intent' && intentId && /^pi_[A-Za-z0-9]+$/.test(intentId)
        && (allocation.status === 'paid' || allocation.status === 'canceled'), 'The invoice has an open or unsupported payment allocation.');
    const intent = await stripe.paymentIntents.retrieve(intentId);
    requireEvidence(intent.id === intentId && stripeObjectId(intent.customer) === owner.customer && intent.livemode === owner.live
        && intent.currency === 'usd' && intent.metadata?.purpose !== 'usage_topup', 'The invoice payment does not belong to the retired recurring contract.');
    const charges = complete(await stripe.charges.list({ payment_intent: intentId, limit: 30 }), 30, 'charge');
    const latestId = stripeObjectId(intent.latest_charge);
    const latest = charges.find(charge => charge.id === latestId);
    requireEvidence(charges.every(charge => /^ch_[A-Za-z0-9]+$/.test(charge.id) && stripeObjectId(charge.customer) === owner.customer
        && stripeObjectId(charge.payment_intent) === intentId && charge.livemode === owner.live && charge.currency === 'usd')
        && (latest !== undefined || (!latestId && charges.length === 0)), 'The complete charge history does not belong to the original invoice payment.');
    const attempts = charges.filter(charge => allocation.status === 'canceled' || charge.id !== latest?.id);
    requireEvidence(attempts.every(charge => charge.status === 'failed' && !charge.paid && charge.amount_captured === 0
        && charge.amount_refunded === 0 && !charge.refunded && !charge.disputed), 'An earlier charge attempt has unverified payment or reversal activity.');
    const failedChargeIds = attempts.map(charge => charge.id);
    if (allocation.status === 'canceled') {
        requireEvidence(intent.status === 'canceled' && intent.amount_received === 0 && (allocation.amount_paid == null || allocation.amount_paid === 0),
            'The original canceled invoice payment can still have money outstanding.');
        return { id: allocation.id, intentId, status: 'canceled' as const, amountMinor: 0, failedChargeIds };
    }
    const captured = allocation.amount_paid;
    requireEvidence(intent.status === 'succeeded' && minor(captured) && captured > 0 && intent.amount_received === captured && latest,
        'The original invoice does not have an exact, exclusive captured payment.');
    return { id: allocation.id, intentId, status: 'paid' as const, amountMinor: captured, failedChargeIds,
        charge: await verifyCapturedCharge(stripe, latest, intentId, captured, owner) };
}

function verifyCreditNotes(notes: Stripe.CreditNote[], invoice: Stripe.Invoice, owner: SourceOwner,
    allocations: Awaited<ReturnType<typeof verifyAllocation>>[]) {
    const stored = new Map(allocations.flatMap(row => row.charge?.refunds.map(refund => [refund.id, refund] as const) ?? []));
    const usedRefunds = new Set<string>();
    let before = 0, after = 0;
    const findings = notes.map(note => {
        requireEvidence(/^cn_[A-Za-z0-9]+$/.test(note.id) && stripeObjectId(note.customer) === owner.customer
            && stripeObjectId(note.invoice) === invoice.id && note.livemode === owner.live && note.currency === 'usd'
            && minor(note.pre_payment_amount) && minor(note.post_payment_amount) && minor(note.amount) && note.amount > 0
            && note.pre_payment_amount + note.post_payment_amount === note.amount
            && !note.customer_balance_transaction && (note.out_of_band_amount ?? 0) === 0 && Array.isArray(note.refunds)
            && (note.status === 'void' || note.status === 'issued'),
        'A credit note requires review of customer-balance, off-platform or inconsistent evidence.');
        if (note.status === 'void') {
            requireEvidence(note.post_payment_amount === 0 && note.refunds.length === 0, 'A void credit note still references a refund.');
            return { id: note.id, status: 'void' as const, amountMinor: note.amount, before: 0, after: 0, refundIds: [] as string[] };
        }
        const refundIds: string[] = [];
        let returned = 0;
        for (const linked of note.refunds) {
            const id = stripeObjectId(linked.refund), observed = id ? stored.get(id) : undefined;
            requireEvidence(id && observed?.status === 'succeeded' && !linked.payment_record_refund && !usedRefunds.has(id)
                && linked.amount_refunded === observed.amountMinor, 'The credit note does not prove its exact original payment refund.');
            usedRefunds.add(id);
            returned += observed.amountMinor;
            refundIds.push(id);
        }
        requireEvidence(returned === note.post_payment_amount, 'The post-payment credit note does not balance with verified cash refunds.');
        before += note.pre_payment_amount;
        after += note.post_payment_amount;
        return { id: note.id, status: 'issued' as const, amountMinor: note.amount,
            before: note.pre_payment_amount, after: note.post_payment_amount, refundIds: refundIds.sort() };
    });
    requireEvidence(Number.isSafeInteger(before) && Number.isSafeInteger(after) && before === invoice.pre_payment_credit_notes_amount
        && after === invoice.post_payment_credit_notes_amount, 'The invoice and its complete authoritative credit-note history do not balance.');
    return findings;
}

async function observeInvoice(stripe: StripeReads, request: RetiredInvoiceRequest, owner: SourceOwner) {
    const account = await stripe.accounts.retrieve(null);
    requireEvidence(account.id === request.merchantAccount, 'The Stripe read connection belongs to a different merchant.');
    const [customer, subscription, invoice] = await Promise.all([
        stripe.customers.retrieve(owner.customer), stripe.subscriptions.retrieve(owner.subscription), stripe.invoices.retrieve(request.invoiceId),
    ]);
    requireEvidence(customer.id === owner.customer && !customer.deleted && customer.livemode === owner.live
        && subscription.id === owner.subscription && stripeObjectId(subscription.customer) === owner.customer && subscription.livemode === owner.live
        && subscription.status === 'canceled' && invoice.id === request.invoiceId && stripeObjectId(invoice.customer) === owner.customer
        && getInvoiceSubscriptionId(invoice) === owner.subscription && invoice.livemode === owner.live && invoice.currency === 'usd'
        && invoiceReasons.has(invoice.billing_reason ?? ''), 'The invoice, customer and canceled subscription do not match the retired Stripe source.');
    requireEvidence((invoice.status === 'paid' || invoice.status === 'void') && invoice.amount_remaining === 0 && invoice.next_payment_attempt === null
        && minor(invoice.amount_due) && minor(invoice.amount_paid) && minor(invoice.total) && invoice.amount_overpaid === 0
        && invoice.starting_balance === 0 && (invoice.ending_balance === null || invoice.ending_balance === 0),
    'The original invoice has unresolved debt, collection or customer-balance activity.');
    const [payments, notes] = await Promise.all([
        stripe.invoicePayments.list({ invoice: invoice.id, limit: 20 }), stripe.creditNotes.list({ invoice: invoice.id, limit: 30 }),
    ]);
    const allocations = [];
    for (const payment of complete(payments, 20, 'invoice payment')) allocations.push(await verifyAllocation(stripe, payment, invoice, owner));
    requireEvidence(new Set(allocations.map(row => row.intentId)).size === allocations.length,
        'A Stripe payment is allocated to this invoice more than once.');
    const settledMinor = allocations.reduce((sum, payment) => sum + payment.amountMinor, 0);
    const refundMinor = allocations.reduce((sum, payment) => sum + (payment.charge?.returned ?? 0), 0);
    requireEvidence(Number.isSafeInteger(settledMinor) && Number.isSafeInteger(refundMinor) && settledMinor === invoice.amount_paid,
        'The original invoice payment allocations do not balance with the captured cash.');
    const creditNotes = verifyCreditNotes(complete(notes, 30, 'credit note'), invoice, owner, allocations);
    const before = invoice.pre_payment_credit_notes_amount, after = invoice.post_payment_credit_notes_amount;
    requireEvidence(invoice.status === 'void' ? invoice.amount_due === 0 && settledMinor === 0 && !before && !after
        : invoice.amount_due === settledMinor && invoice.total === invoice.amount_due + before,
    'The retired invoice balance does not prove a closed cash or credit outcome.');
    const disposition: 'void' | 'credited' | 'paid_with_refund' | 'paid' = invoice.status === 'void' ? 'void'
        : before || after ? 'credited' : refundMinor ? 'paid_with_refund' : 'paid';
    return { disposition, currency: 'USD' as const, invoiceId: invoice.id, retiredSubscriptionId: owner.subscription,
        dueMinor: invoice.amount_due, settledMinor, refundMinor, prePaymentCreditMinor: before, postPaymentCreditMinor: after, allocations, creditNotes };
}

type InvoiceEvidence = Awaited<ReturnType<typeof observeInvoice>>;
interface JournalDelivery {
    _id: string;
    subject: string;
    authorizationId: string;
    sourceCustomerId: string;
    sourceSubscriptionId: string;
    eventType: string;
    resourceId: string;
    relatedInvoiceId?: string;
    relatedChargeId?: string;
    reviewState: 'observed' | 'needs_review' | 'reconciled';
    walletDisposition?: string;
    lifetimeDisposition?: string;
    invoiceSettlement?: { version: 1; proof: string; evidence: InvoiceEvidence; reconciledAt: Date };
}

function linkedDelivery(row: JournalDelivery, proof: InvoiceEvidence) {
    if (row.relatedInvoiceId && row.relatedInvoiceId !== proof.invoiceId) return false;
    if (row.eventType.startsWith('invoice.')) return row.resourceId === proof.invoiceId;
    if (row.eventType.startsWith('credit_note.')) return proof.creditNotes.some(note => note.id === row.resourceId);
    if (row.eventType.startsWith('payment_intent.')) return proof.allocations.some(payment => payment.intentId === row.resourceId
        && (row.eventType !== 'payment_intent.succeeded' || payment.status === 'paid'));
    // Wallet and Lifetime reversals retain ownership of their own proven funding lanes.
    if (row.walletDisposition && row.walletDisposition !== 'unrelated' || row.lifetimeDisposition && row.lifetimeDisposition !== 'unrelated') return false;
    if (row.eventType === 'charge.failed') return proof.allocations.some(payment => payment.failedChargeIds.includes(row.resourceId)
        && (row.relatedChargeId === undefined || row.relatedChargeId === row.resourceId));
    return proof.allocations.some(({ charge }) => charge && (row.relatedChargeId === undefined || row.relatedChargeId === charge.id)
        && (row.eventType.startsWith('refund.') ? charge.refunds.some(refund => refund.id === row.resourceId)
            : row.eventType.startsWith('charge.dispute.') ? charge.disputes.some(dispute => dispute.id === row.resourceId)
                : row.eventType.startsWith('charge.') && row.resourceId === charge.id));
}

async function readSettlement(db: Db, stripe: StripeReads, request: RetiredInvoiceRequest) {
    const owner = await sourceOwner(db, request);
    const evidence = await observeInvoice(stripe, request, owner);
    requireEvidence(!evidence.allocations.length || !await db.collection<PrepaidTopup>(PREPAID_TOPUPS).findOne({
        authSubject: request.subject, customerId: owner.customer, paymentIntentId: { $in: evidence.allocations.map(row => row.intentId) },
    }, { projection: { _id: 1 } }), 'An original payment already belongs to the separate Stripe wallet lane.');
    const scope = { subject: request.subject, authorizationId: request.authorizationId,
        'sourceScope.provider': 'stripe', 'sourceScope.merchantAccount': request.merchantAccount, 'sourceScope.environment': request.environment,
        sourceCustomerId: owner.customer, sourceSubscriptionId: owner.subscription };
    const rows = db.collection<JournalDelivery>(RETIRED_STRIPE_EVENTS);
    const resources = [evidence.invoiceId, ...evidence.creditNotes.map(note => note.id), ...evidence.allocations.flatMap(({ intentId, failedChargeIds, charge }) =>
        [intentId, ...failedChargeIds, ...(charge ? [charge.id, ...charge.refunds.map(refund => refund.id), ...charge.disputes.map(dispute => dispute.id)] : [])])];
    const candidates = await rows.find({ ...scope, resourceId: { $in: resources },
        $or: [{ reviewState: 'needs_review' }, { 'invoiceSettlement.proof': { $exists: true } }] })
        .sort({ _id: 1 }).limit(201).toArray();
    requireEvidence(candidates.length <= 200, 'The retired invoice has too many deliveries for this bounded review.');
    const linked = candidates.filter(row => linkedDelivery(row, evidence));
    requireEvidence(linked.length > 0, 'No verified journal deliveries match this retired invoice.');
    const events = linked.map(({ _id, eventType, resourceId, relatedChargeId, relatedInvoiceId }) => ({ _id, eventType, resourceId, relatedChargeId, relatedInvoiceId }));
    return { scope, evidence, rows, linked, proof: digest({ version: 1, scope, evidence, events }) };
}

export async function previewRetiredInvoiceSettlement(db: Db, stripe: StripeReads, request: RetiredInvoiceRequest) {
    const { proof, evidence, linked } = await readSettlement(db, stripe, request);
    return { proof, evidence, pending: linked.filter(row => row.reviewState === 'needs_review').length };
}

/** Clear exactly the locally reviewed deliveries. Stripe is read-only. */
export async function applyRetiredInvoiceSettlement(db: Db, stripe: StripeReads, request: RetiredInvoiceRequest, expectedProof: string, now = new Date()) {
    const { proof, evidence, scope, rows, linked } = await readSettlement(db, stripe, request);
    requireEvidence(expectedProof === proof, 'The retired invoice evidence changed. Preview a new settlement.');
    await sourceOwner(db, request);
    const records = linked.filter(row => row.reviewState === 'needs_review');
    let reconciled = 0;
    for (const row of records) {
        const saved = await rows.updateOne({ ...scope, _id: row._id, reviewState: 'needs_review', eventType: row.eventType, resourceId: row.resourceId,
            relatedChargeId: row.relatedChargeId ?? { $exists: false }, relatedInvoiceId: row.relatedInvoiceId ?? { $exists: false },
            walletDisposition: row.walletDisposition ?? { $exists: false }, lifetimeDisposition: row.lifetimeDisposition ?? { $exists: false } }, {
            $set: { reviewState: 'reconciled', invoiceSettlement: { version: 1, proof, evidence, reconciledAt: now } },
        });
        requireEvidence(saved.matchedCount || await rows.findOne({ ...scope, _id: row._id, reviewState: 'reconciled', 'invoiceSettlement.proof': proof }, { projection: { _id: 1 } }),
            'A retired journal disposition changed during review. Check the latest settlement.');
        reconciled += saved.matchedCount;
    }
    await db.collection<FinancialSettlement>('billing_settlements').updateOne({ _id: request.subject, billingEngine: 'local', state: 'review',
        lastError: 'retired_provider_payment_review', nextCheckAt: { $gt: now } }, { $set: { nextCheckAt: now } });
    return { proof, evidence, reconciled };
}
