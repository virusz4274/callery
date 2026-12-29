import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { sameExternalReference, type LocalBillingAccount, type ReplacementSubscriptionCheckout } from '@/lib/billing/local-account';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { samePostpaidCycle, type PostpaidReceipt, type PostpaidUsage } from '@/lib/billing/postpaid-usage';
import { findActiveReplacementPurchase, hasUnresolvedProviderPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { ledgerKey } from './account-ledger';
import { billingFence, withBillingLease } from './account-lock';
import { assertArchiveFits } from './storage-addon';
import type { ConfiguredDodoRuntime } from './dodo-config';

const unavailable = (message: string) => new PaymentProviderError('unsupported', message);
const hostedSessionMs = 24 * 60 * 60_000;

/** Shared proof of a closed subscription. A purge retry has its own additional checks. */
export function closedSubscription(user: User, now: Date) {
    const account = user.localBilling;
    const coverage = account?.paidThrough;
    const usage = user.billingAccount?.postpaidUsage;
    if (user.billingEntitlement?.source !== 'subscription' || account?.source !== 'subscription'
        || !account.terms.postpaid || account.state !== 'ended' || !coverage || coverage.end > now
        || !usage?.closedAt || usage.closedAt > now || usage.closedAt < coverage.end
        || usage.contractId !== account.contractId || !samePostpaidCycle(usage.cycle, coverage)
        || !sameExternalReference(usage.customer, account.customer) || !sameExternalReference(usage.offer, account.offer)
        || usage.pending || usage.issue || usage.paymentConflict || usage.revokeRequested || usage.reservedMicros || usage.outstandingMicros
        || Object.keys(account.reversalReviews ?? {}).length || hasBlockingBillingReview(user.billingReview)
        || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending) return;
    return { account, coverage, usage };
}

function eligibleSubscription(user: User, now: Date) {
    if (!user.billingRecovery?.purgingAt) return closedSubscription(user, now);
}

type ClosedSubscription = NonNullable<ReturnType<typeof eligibleSubscription>>;

function snapshotSource({ account, coverage, usage }: ClosedSubscription): ReplacementSubscriptionCheckout {
    return {
        sourceContractId: account.contractId, sourceAuthorization: usage.authorization, sourceOffer: account.offer,
        sourceInitialPayment: account.initialPayment, sourceCoverage: {
            startsAt: coverage.start.toISOString(), endsAt: coverage.end.toISOString(), payment: coverage.payment,
        },
    };
}

export function matchesReplacementSource(user: User, source: ReplacementSubscriptionCheckout, customer: ExternalReference<'customer'>, now = new Date()) {
    const local = eligibleSubscription(user, now);
    return local && local.account.contractId === source.sourceContractId && sameExternalReference(local.account.customer, customer)
        && sameExternalReference(local.usage.authorization, source.sourceAuthorization) && sameExternalReference(local.account.offer, source.sourceOffer)
        && sameExternalReference(local.account.initialPayment, source.sourceInitialPayment)
        && sameExternalReference(local.coverage.payment, source.sourceCoverage.payment)
        && +local.coverage.start === Date.parse(source.sourceCoverage.startsAt) && +local.coverage.end === Date.parse(source.sourceCoverage.endsAt)
        ? local : undefined;
}

export async function verifyReplacementSource(adapter: PaymentProviderAdapter, { account, usage }: ClosedSubscription) {
    const authorization = await adapter.postpaid?.retrieveAuthorization(usage.authorization);
    return Boolean(authorization?.terminal && sameExternalReference(authorization.authorization, usage.authorization)
        && sameExternalReference(authorization.customer, account.customer) && sameExternalReference(authorization.offer, account.offer)
        && authorization.operationId === usage.purchaseOperationId);
}

async function resumableReplacement(runtime: ConfiguredDodoRuntime, user: User, pending: NonNullable<Awaited<ReturnType<typeof findActiveReplacementPurchase>>>, now: Date) {
    const account = user.localBilling!;
    if (!account.customer) return;
    const { status, checkout } = pending;
    const local = matchesReplacementSource(user, pending.source, account.customer, now);
    if (!status.url || !checkout || +pending.createdAt + hostedSessionMs <= +now || !local) return;
    const current = await runtime.adapter.retrieveCheckout(checkout);
    if (!sameExternalReference(current.checkout, checkout) || current.closedWithoutPayment || current.status === 'succeeded'
        || current.expiresAt && !(Date.parse(current.expiresAt) > +now)) return;
    if (status.status === 'checkout_ready') {
        if (current.status !== 'pending' || current.payment) return;
    } else {
        if (!current.payment || !sameExternalReference(current.payment, pending.payment)) return;
        const payment = await runtime.adapter.retrievePayment(current.payment);
        if (!sameExternalReference(payment.payment, current.payment) || !sameExternalReference(payment.customer, account.customer)
            || !sameExternalReference(payment.checkout, checkout) || payment.customerActionUrl !== status.url
            || !['action_required', 'failed', 'canceled'].includes(payment.status) || payment.reversals !== 'none') return;
    }
    if (await verifyReplacementSource(runtime.adapter, local)) return status.url;
}

export async function readReplacementSubscription(db: Db, user: User, runtime: ConfiguredDodoRuntime | null, now = new Date()):
Promise<{ available: boolean; purchase?: ProviderPurchaseStatus } | undefined> {
    const local = eligibleSubscription(user, now);
    if (!local) return;
    const pending = await findActiveReplacementPurchase(user.authSubject, local.account.contractId, db);
    if (pending) {
        const { url: _url, ...status } = pending.status;
        const url = runtime && await resumableReplacement(runtime, user, pending, now).catch(() => undefined);
        return { available: false, purchase: { ...status, ...(url ? { url } : {}) } };
    }
    const available = Boolean(runtime?.collectionStatus === 'ready' && runtime.publication?.offers.some(offer => offer.interval === 'month')
        && !(await hasUnresolvedProviderPurchase(db, user.authSubject)) && await verifyReplacementSource(runtime.adapter, local).catch(() => false));
    return { available };
}

export async function startDodoReplacementCheckout(db: Db, runtime: ConfiguredDodoRuntime | null, subject: string,
    planKey: string, catalogVersion: string, urls: { success: string; cancel: string }, now = new Date()) {
    return withBillingLease(db, subject, async (user, owner) => {
        const local = eligibleSubscription(user, now);
        if (!runtime || !local) throw unavailable('The previous subscription must end and any outstanding payment must be resolved first.');
        const pending = await findActiveReplacementPurchase(subject, local.account.contractId, db);
        if (pending) {
            const { url: _url, ...status } = pending.status;
            const url = await resumableReplacement(runtime, user, pending, now);
            return { ...status, ...(url ? { url } : {}) };
        }
        if (runtime.collectionStatus !== 'ready' || !runtime.publication || await hasUnresolvedProviderPurchase(db, subject)
            || !await verifyReplacementSource(runtime.adapter, local)) {
            throw unavailable('The previous subscription and any outstanding payment must be resolved before you can pay again.');
        }
        const target = findPublishedOffer(runtime.publication, planKey, catalogVersion);
        if (target.interval !== 'month') throw unavailable('Choose a recurring subscription.');
        assertArchiveFits(user, target.allowance.storageBytes, 'plan');
        const source = snapshotSource(local), operationId = randomUUID();
        const redirect = (url: string) => {
            const target = new URL(url);
            target.searchParams.delete('success');
            target.searchParams.delete('canceled');
            target.searchParams.set('paymentOperation', operationId);
            return target.href;
        };
        return startProviderPurchase({ subject, offerVersion: target.catalogVersion, terms: { ...target, replacement: source }, request: {
            purpose: 'subscription', operationId, offer: target.offer, customer: local.account.customer, price: target.price, interval: 'month',
            returnUrl: redirect(urls.success), cancelUrl: redirect(urls.cancel),
        } }, { db, adapter: runtime.adapter, beforeCheckout: async () => {
            const current = await db.collection<User>(Collections.USERS).findOne({ ...billingFence(user, owner), localBilling: local.account });
            if (!current || !matchesReplacementSource(current, source, local.account.customer)) {
                throw new PaymentProviderError('preflight_failed', 'The previous subscription changed before checkout.');
            }
            assertArchiveFits(current, target.allowance.storageBytes, 'plan');
        } });
    });
}

interface RetiredContract {
    _id: string;
    subject: string;
    source: LocalBillingAccount;
    usage: PostpaidUsage;
    replacementContractId: string;
    archivedAt: Date;
}

function scopedKey(ref: ExternalReference) {
    return ledgerKey(JSON.stringify([ref.provider, ref.merchantAccount, ref.environment, ref.id]));
}

const retiredContracts = (db: Db) => db.collection<RetiredContract>('billing_retired_postpaid_contracts');

/** Write the receipt snapshot before swapping the active contract under its ledger revision. */
export async function retainReplacedSubscription(db: Db, subject: string, { account: source, usage }: ClosedSubscription, replacementContractId: string) {
    const _id = scopedKey(usage.authorization);
    await retiredContracts(db).updateOne({ _id, subject, 'source.contractId': source.contractId, replacementContractId }, {
        $set: { source, usage }, $setOnInsert: { subject, replacementContractId, archivedAt: new Date() },
    }, { upsert: true });
}

interface RetiredPaymentObservation {
    _id: string;
    subject: string;
    sourceContractId: string;
    reversals: PaymentSnapshot['reversals'];
    payment: ExternalReference<'payment'>;
    total: PaymentSnapshot['total'];
    status: PaymentSnapshot['status'];
    reversalDetails: NonNullable<PaymentSnapshot['reversalDetails']>;
    unexpectedPayment: boolean;
    firstObservedAt: Date;
    lastObservedAt: Date;
}

const retiredPayments = (db: Db) => db.collection<RetiredPaymentObservation>('billing_retired_postpaid_payments');

export async function readRetiredPostpaidReceipts(db: Db, subject: string): Promise<PostpaidReceipt[]> {
    const contracts = await retiredContracts(db).find({ subject }).sort({ archivedAt: -1 }).limit(16).toArray();
    const receipts = contracts.flatMap(contract => Object.values(contract.usage.receipts ?? {}));
    if (!receipts.length) return [];
    const observed = await retiredPayments(db).find({ subject, _id: { $in: receipts.map(receipt => scopedKey(receipt.payment)) } }).toArray();
    const reversals = new Map(observed.map(row => [row._id, row.reversals]));
    return receipts.map(receipt => {
        const reversal = reversals.get(scopedKey(receipt.payment));
        return reversal === undefined ? receipt : { ...receipt, reversal: reversal === 'none' ? undefined : reversal };
    });
}

/** Record late evidence on a retired contract without applying it to its replacement. */
export async function recordReplacedSubscriptionPayment(db: Db, payment: PaymentSnapshot) {
    if (!payment.authorization || !payment.postpaidCorrelation) return false;
    const archived = await retiredContracts(db).findOne({ _id: scopedKey(payment.authorization) });
    if (!archived || !sameExternalReference(archived.usage.authorization, payment.authorization)
        || !sameExternalReference(archived.source.customer, payment.customer)) return false;
    const match = { authSubject: archived.subject };
    const account = await db.collection<User>(Collections.USERS).findOne(match) ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(match);
    if (account?.localBilling?.contractId === archived.source.contractId) return false;
    const operation = payment.postpaidCorrelation.operationId;
    const key = ledgerKey(operation);
    const recorded = payment.postpaidCorrelation.purpose === 'setup' && operation === archived.usage.purchaseOperationId
        ? archived.source.initialPayment : archived.usage.receipts?.[key]?.payment ?? archived.usage.failedAttempts?.[key]?.payment;
    if (!sameExternalReference(recorded, payment.payment) || payment.reversals !== 'none' || payment.reversalDetails?.length) {
        const now = new Date();
        await retiredPayments(db).updateOne({ _id: scopedKey(payment.payment) }, {
            $setOnInsert: { subject: archived.subject, sourceContractId: archived.source.contractId, payment: payment.payment, firstObservedAt: now },
            $set: { total: payment.total, status: payment.status, reversals: payment.reversals, reversalDetails: payment.reversalDetails ?? [],
                unexpectedPayment: !sameExternalReference(recorded, payment.payment), lastObservedAt: now },
        }, { upsert: true });
    }
    return true;
}
