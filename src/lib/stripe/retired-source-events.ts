import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { reopenLocalAccountCloseout } from '@/lib/billing-runtime/local-account-closeout';
import { stripeObjectId } from './objects';
import { reconcileRetiredLifetimeReversal, type StripeLifetimeReversalReads } from './retired-lifetime-reversal';
import { reconcileRetiredWalletReversal } from './retired-wallet-reversal';

export type SourceEnvironment = 'test' | 'live';
type EventRecord = { id: string; object: string; customer?: string | { id: string } | null; charge?: string | { id: string } | null;
    invoice?: string | { id: string } | null; status?: string };
type LookupStripe = Pick<Stripe, 'accounts'> & StripeLifetimeReversalReads;
export const RETIRED_STRIPE_EVENTS = 'billing_retired_stripe_events';
const financialEvent = /^(charge\.|refund\.|credit_note\.|invoice\.|payment_intent\.|billing\.credit_grant\.)/;
const RECHECK_MS = 15 * 60_000;
const deferredReversalReasons = new Set(['pending_refund', 'reserved_wallet_value', 'disputed', 'credited']);
const reversalLanes = ['wallet', 'lifetime'] as const;
type ReversalLane = typeof reversalLanes[number];

interface ReversalJournalEntry {
    _id: string;
    subject: string;
    authorizationId: string;
    sourceCustomerId: string;
    relatedChargeId: string;
    eventType: string;
    resourceId?: string;
}

async function recheckJournalEntry(db: Db, stripe: LookupStripe, entry: ReversalJournalEntry, lane: ReversalLane, now: Date) {
    const journal = db.collection<ReversalJournalEntry>(RETIRED_STRIPE_EVENTS);
    const reconcile = lane === 'wallet' ? reconcileRetiredWalletReversal : reconcileRetiredLifetimeReversal;
    const outcome = await reconcile(db, stripe, { subject: entry.subject, authorizationId: entry.authorizationId,
        customer: entry.sourceCustomerId, chargeId: entry.relatedChargeId, eventId: entry._id, isDispute: entry.eventType.startsWith('charge.dispute.'),
        ...(entry.eventType.startsWith('credit_note.') && entry.resourceId ? { creditNoteId: entry.resourceId } : {}) });
    const retry = outcome.status === 'review' && deferredReversalReasons.has(outcome.reason);
    const nextCheck = `${lane}NextCheckAt`;
    await journal.updateOne({ _id: entry._id }, {
        $set: { [`${lane}Disposition`]: outcome.status, [`${lane}CheckedAt`]: now,
            ...(retry ? { [nextCheck]: new Date(now.getTime() + RECHECK_MS) } : {}),
            ...(outcome.status !== 'unrelated' ? { reviewState: outcome.status === 'review' ? 'needs_review' : 'reconciled' } : {}) },
        ...(!retry ? { $unset: { [nextCheck]: '' } } : {}),
    });
}

/** Retry holds after charge state changes or accepted work settles, even when another webhook never arrives. */
export async function recheckRetiredStripeReversalEvents(db: Db, stripe: LookupStripe, environment: SourceEnvironment, now = new Date()) {
    const result = { checked: 0, failed: 0 };
    const journal = db.collection<ReversalJournalEntry>(RETIRED_STRIPE_EVENTS);
    let merchant: string | undefined;
    for (const lane of reversalLanes) {
        const nextCheck = `${lane}NextCheckAt`;
        const due = { 'sourceScope.provider': 'stripe', 'sourceScope.environment': environment, [nextCheck]: { $lte: now } };
        if (!await journal.findOne(due, { projection: { _id: 1 } })) continue;
        merchant ??= (await stripe.accounts.retrieve(null)).id;
        const scoped = { ...due, 'sourceScope.merchantAccount': merchant };
        for (const entry of await journal.find(scoped).sort({ [nextCheck]: 1 }).limit(20).toArray()) {
            const claimed = await journal.updateOne({ _id: entry._id, ...scoped }, { $set: { [nextCheck]: new Date(now.getTime() + RECHECK_MS) } });
            if (!claimed.matchedCount) continue;
            result.checked++;
            try { await recheckJournalEntry(db, stripe, entry, lane, now); }
            catch { result.failed++; }
        }
    }
    return result;
}

export async function findRetiredStripeAccount(db: Db, customerId: string, environment: SourceEnvironment, merchantAccount?: string) {
    const where = {
        'billingMigration.state': 'applied',
        'billingMigration.retiredStripe.stripeCustomerId': customerId,
        'billingMigration.sourceScope.provider': 'stripe',
        'billingMigration.sourceScope.environment': environment,
        ...(merchantAccount ? { 'billingMigration.sourceScope.merchantAccount': merchantAccount } : {}),
    };
    const [active, erased] = await Promise.all([
        db.collection<User>(Collections.USERS).find(where).limit(2).toArray(),
        db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).find(where).limit(2).toArray(),
    ]);
    const matches = new Set([...active, ...erased].map(user => user.authSubject));
    if (matches.size > 1) throw new Error('The retired Stripe customer has conflicting account owners.');
    const user = active[0] ?? erased[0];
    return user?.billingMigration?.state === 'applied' ? { subject: user.authSubject, migration: user.billingMigration } : undefined;
}

/** A verified source delivery remains a financial event after its checkout ownership moves. */
export async function retainRetiredStripeDelivery(db: Db, stripe: LookupStripe, event: Stripe.Event): Promise<boolean> {
    const object = event.data.object as unknown as EventRecord;
    const environment = event.livemode ? 'live' : 'test';
    let customer = object.object === 'customer' ? object.id : stripeObjectId(object.customer);
    let chargeId = object.object === 'charge' ? object.id : stripeObjectId(object.charge);
    if (!customer && chargeId && (object.object === 'refund' || object.object === 'dispute')) {
        const charge = await stripe.charges.retrieve(chargeId);
        if (charge.id !== chargeId || charge.livemode !== event.livemode) throw new Error('The Stripe event charge does not match the delivery.');
        customer = stripeObjectId(charge.customer);
    }
    if (!customer) return false;
    const retired = await findRetiredStripeAccount(db, customer, environment, event.account);
    if (!retired) return false;
    const { sourceScope, retiredStripe, authorizationId } = retired.migration;
    // Non-Connect events omit the account ID. Verify the webhook's configured Stripe connection.
    const merchant = event.account ?? (await stripe.accounts.retrieve(null)).id;
    if (merchant !== sourceScope.merchantAccount) throw new Error('The Stripe event belongs to a different migration source.');
    if (!object.id || !Number.isFinite(event.created) || !event.id) throw new Error('The Stripe migration event has incomplete evidence.');
    const lifetimePayment = retired.migration.sourceKind === 'lifetime' ? retired.migration.sourceLifetimePayment : undefined;
    const sourceReceipt = lifetimePayment?.invoice?.id ?? retiredStripe.billingPaidBasePeriod?.invoiceId;
    const alreadyClearedInvoice = object.id === sourceReceipt && (event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded' || event.type === 'invoice.finalized');
    const needsReview = (!alreadyClearedInvoice && financialEvent.test(event.type))
        || (event.type.startsWith('customer.subscription.') && object.status !== undefined && object.status !== 'canceled');
    const id = createHash('sha256').update(JSON.stringify([sourceScope, event.id])).digest('hex');
    const relatedInvoiceId = object.object === 'invoice' ? object.id : object.object === 'credit_note' ? stripeObjectId(object.invoice) : null;
    let lane: ReversalLane | undefined;
    if (object.object === 'credit_note' && event.type.startsWith('credit_note.') && lifetimePayment?.invoice?.id === relatedInvoiceId) {
        lane = 'lifetime';
        chargeId = lifetimePayment.chargeId;
    } else if (chargeId && (object.object === 'refund' || object.object === 'dispute' || event.type === 'charge.refunded')) {
        if (lifetimePayment?.chargeId === chargeId) lane = 'lifetime';
        else if (retired.migration.walletRetirementReviewId) lane = 'wallet';
    }
    const now = new Date();
    const journal = db.collection<{ _id: string }>(RETIRED_STRIPE_EVENTS);
    await journal.updateOne({ _id: id }, { $setOnInsert: {
        subject: retired.subject, authorizationId, sourceScope, sourceCustomerId: customer,
        sourceSubscriptionId: retiredStripe.stripeSubscriptionId, providerEventId: event.id, eventType: event.type,
        resourceId: object.id, ...(chargeId ? { relatedChargeId: chargeId } : {}), ...(relatedInvoiceId ? { relatedInvoiceId } : {}),
        occurredAt: new Date(event.created * 1000), observedAt: now,
        reviewState: needsReview ? 'needs_review' : 'observed',
        ...(lane ? { [`${lane}NextCheckAt`]: new Date(now.getTime() + RECHECK_MS) } : {}),
    } }, { upsert: true });
    if (lane && chargeId) {
        await recheckJournalEntry(db, stripe, { _id: id, subject: retired.subject, authorizationId,
            sourceCustomerId: customer, relatedChargeId: chargeId, eventType: event.type, resourceId: object.id }, lane, now);
    }
    if (needsReview && await journal.findOne({ _id: id, reviewState: 'needs_review' })
        && !await db.collection<User>(Collections.USERS).findOne({ authSubject: retired.subject }, { projection: { _id: 1 } })) {
        await reopenLocalAccountCloseout(db, retired.subject, now);
    }
    return true;
}
