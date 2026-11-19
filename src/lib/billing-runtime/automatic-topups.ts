import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db, Filter } from 'mongodb';
import {
    automaticTopupDefaults, automaticTopupSpend, automaticTopupStatus, canFundAutomaticTopupDemand, demandAuthorized, releaseAutomaticTopupCharge, validAutomaticTopupLimits,
    type AutomaticTopupCharge, type LocalAutomaticTopup,
} from '@/lib/billing/automatic-topup';
import { localServiceCovers, sameExternalReference } from '@/lib/billing/local-account';
import {
    assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot, type ProviderEvent,
} from '@/lib/billing/providers/contract';
import type { AutomaticTopUpPreferences, AutomaticTopUpStatus } from '@/lib/billing/public-types';
import { findActiveProviderPurchase, providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { BILLING_WALLET_ARCHIVE, getPrepaidState, ledgerKey, readArchivedWalletFunding } from './account-ledger';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { billingFence, withBillingLease } from './account-lock';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { automaticTopupDemandFence, checkAutomaticTopupDemand } from './automatic-topup-demand';
import { reopenLocalAccountCloseout } from './local-account-closeout';
import { queueAutomaticPaymentAlert, queueAutomaticTopupLimitAlert, queueLocalBillingAlert } from './customer-billing-alerts';

type ConfiguredAdapter = PaymentProviderAdapter & { automaticTopups: NonNullable<PaymentProviderAdapter['automaticTopups']> };
const Collection = (db: Db, erased = false) => db.collection<User>(erased ? Collections.BILLING_DELETED_ACCOUNTS : Collections.USERS);

function usableAdapter(adapter: PaymentProviderAdapter): adapter is ConfiguredAdapter {
    return Boolean(adapter.automaticTopups);
}

function compare(user: User): Filter<User> {
    return {
        _id: user._id, 'localAutomaticTopup.revision': user.localAutomaticTopup?.revision ?? { $exists: false },
    };
}

function canCharge(user: User, now: Date) {
    return Boolean(user.localBilling && localServiceCovers(user.localBilling, now)
        && user.billingSettings.allowOverage && !user.disabled && !user.softDelete?.isDeleted
        && !user.teamInvitationPending && !user.billingRecovery?.purgingAt
        && !user.billingAccount?.walletRefund
        && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount));
}

async function save(db: Db, user: User, state: LocalAutomaticTopup, existing: Filter<User> = {}, erased = false) {
    return Boolean((await Collection(db, erased).updateOne({ ...compare(user), ...existing }, {
        $set: { localAutomaticTopup: { ...state, revision: (user.localAutomaticTopup?.revision ?? 0) + 1 } },
    })).matchedCount);
}

const busy = () => new PaymentProviderError('uncertain', 'Automatic top-up settings changed. Refresh billing and try again.');

export async function updateLocalAutomaticTopup(
    db: Db, user: User, prefs: AutomaticTopUpPreferences,
    enrollment?: { adapter: PaymentProviderAdapter; offer: ExternalReference<'offer'>; returnUrl: string; cancelUrl: string },
): Promise<{ autoTopup: AutomaticTopUpStatus; operationId?: string; url?: string }> {
    if (!prefs.enabled) {
        return withBillingLease(db, user.authSubject, async (latest, owner) => {
            const stopped = { ...(latest.localAutomaticTopup ?? { ...automaticTopupDefaults, revision: 0 }), enabled: false, coverRequestedUsage: false, coverStorageUploads: false };
            delete stopped.demand;
            if (!await save(db, latest, stopped, { ...billingFence(latest, owner), disabled: { $ne: true } })) throw busy();
            return { autoTopup: automaticTopupStatus(stopped) };
        });
    }
    const prior = user.localAutomaticTopup ?? { ...automaticTopupDefaults, revision: 0 };
    const next = { ...prior, ...prefs, coverRequestedUsage: prefs.coverRequestedUsage === true, coverStorageUploads: prefs.coverStorageUploads === true };
    if (next.demand && !demandAuthorized(next, next.demand)) delete next.demand;
    if (!validAutomaticTopupLimits(prefs)) {
        throw new PaymentProviderError('invalid_request', 'Set a threshold below the top-up amount and spending caps that cover each top-up.');
    }
    if (!user.localBilling || !enrollment || !usableAdapter(enrollment.adapter) || !canCharge(user, new Date())) {
        throw new PaymentProviderError('unsupported', 'Enable prepaid overage on a paid account to set up automatic top-ups.');
    }
    const { adapter, offer, returnUrl, cancelUrl } = enrollment;
    const customer = user.localBilling.customer;
    if (user.billingProviderSelection && user.billingProviderSelection !== customer.provider) throw busy();
    assertProviderReference(adapter.scope, 'customer', customer);
    assertProviderReference(adapter.scope, 'offer', offer);
    const liveUser: Filter<User> = {
        localBilling: user.localBilling, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        billingProviderSelection: user.billingProviderSelection ?? { $exists: false },
        'billingSettings.allowOverage': true, billingReview: user.billingReview ?? { $exists: false },
    };
    if (prior.enrollment) {
        if (!prior.enabled || prior.issue) throw busy();
        if (!await save(db, user, next, liveUser)) throw busy();
        return { autoTopup: automaticTopupStatus(next), operationId: prior.enrollment.operationId, url: prior.enrollment.url };
    }
    if (prior.authorization || prior.charge) {
        if (!prior.enabled) throw busy();
        if (prior.issue) throw new PaymentProviderError('invalid_request', 'Disable automatic top-ups and confirm your payment method again.');
        if (!await save(db, user, next, liveUser)) throw busy();
        return { autoTopup: automaticTopupStatus(next) };
    }
    const operationId = randomUUID();
    const state: LocalAutomaticTopup = {
        ...next, enrollment: { operationId, offer, startedAt: new Date() },
    };
    delete state.issue;
    if (!await save(db, user, state, liveUser)) throw busy();
    let checkout;
    try {
        checkout = await adapter.startCheckout({
            purpose: 'funding_authorization', operationId, customer, offer, price: { currency: 'USD', amountMinor: 0 },
            returnUrl, cancelUrl,
        });
    } catch (error) {
        const preflight = error instanceof PaymentProviderError && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code);
        const remote = error instanceof PaymentProviderError && error.reference?.kind === 'checkout' ? error.reference : undefined;
        await Collection(db).updateOne({ _id: user._id, 'localAutomaticTopup.enrollment.operationId': operationId }, {
            $inc: { 'localAutomaticTopup.revision': 1 },
            ...(preflight ? { $unset: { 'localAutomaticTopup.enrollment': '' }, $set: { 'localAutomaticTopup.enabled': false } }
                : { $set: { 'localAutomaticTopup.issue': 'enrollment_unverified',
                    ...(remote ? { 'localAutomaticTopup.enrollment.checkout': remote } : {}) } }),
        });
        throw error;
    }
    const url = new URL(checkout.redirectUrl);
    assertProviderReference(adapter.scope, 'checkout', checkout.checkout);
    if (url.protocol !== 'https:' || url.username || url.password) throw busy();
    await Collection(db).updateOne({ _id: user._id, 'localAutomaticTopup.enrollment.operationId': operationId }, {
        $inc: { 'localAutomaticTopup.revision': 1 },
        $set: { 'localAutomaticTopup.enrollment.checkout': checkout.checkout, 'localAutomaticTopup.enrollment.url': url.href },
    });
    return { autoTopup: automaticTopupStatus(state), operationId, url: url.href };
}

async function acceptAuthorization(db: Db, adapter: ConfiguredAdapter, authorization: ExternalReference<'authorization'>, owner?: User, erased = false) {
    const proof = await adapter.automaticTopups.retrieve(authorization);
    const enrollmentId = proof.correlation?.operationId;
    if (!enrollmentId || proof.correlation?.purpose !== 'funding_authorization'
        || !sameExternalReference(proof.authorization, authorization)) return false;
    const filter = { 'localAutomaticTopup.enrollment.operationId': enrollmentId };
    const active = owner ?? await Collection(db).findOne(filter);
    const user = active ?? await Collection(db, true).findOne(filter);
    const state = user?.localAutomaticTopup;
    if (!user || !state?.enrollment || !sameExternalReference(user.localBilling?.customer, proof.customer)
        || state.enrollment.operationId !== enrollmentId || !sameExternalReference(state.enrollment.offer, proof.offer)
        || proof.status !== 'ready') return false;
    const next = { ...state, authorization, authorizedEnrollmentId: enrollmentId };
    delete next.enrollment;
    delete next.issue;
    return save(db, user, next, {}, erased || !active);
}

function matchesCharge(charge: AutomaticTopupCharge, payment: PaymentSnapshot) {
    return charge.submission !== 'reserved' && payment.kind === 'on_demand' && payment.correlation?.purpose === 'wallet_topup'
        && charge.operationId === payment.correlation.operationId && sameExternalReference(charge.customer, payment.customer)
        && sameExternalReference(charge.authorization, payment.authorization)
        && (!charge.payment || sameExternalReference(charge.payment, payment.payment));
}

function confirmedChargeRefund(adapter: ConfiguredAdapter, charge: AutomaticTopupCharge, payment: PaymentSnapshot) {
    if (!matchesCharge(charge, payment) || payment.reversals !== 'full' || payment.status !== 'succeeded'
        || payment.total.currency !== 'USD' || payment.netMinor !== charge.amountMinor || payment.servicePeriods.length
        || !Number.isSafeInteger(payment.total.amountMinor) || payment.total.amountMinor < charge.amountMinor) return;
    const reversals = payment.reversalDetails ?? [];
    const [refund] = reversals;
    if (reversals.length !== 1 || refund.reference.kind !== 'refund' || refund.status !== 'reversed' || refund.full !== true
        || refund.amount?.currency !== 'USD' || refund.amount.amountMinor !== charge.amountMinor) return;
    const reference = { ...refund.reference, kind: 'refund' as const };
    assertProviderReference(adapter.scope, 'refund', reference);
    return reference;
}

interface AutomaticTopupRefundReceipt {
    _id: string;
    kind: 'automatic_refund';
    authSubject: string;
    operationId: string;
    payment: ExternalReference<'payment'>;
    refund: ExternalReference<'refund'>;
    customer: ExternalReference<'customer'>;
    authorization: ExternalReference<'authorization'>;
    principalMinor: number;
    grossMinor: number;
    at: Date;
}

async function retainAutomaticTopupRefund(db: Db, user: User, charge: AutomaticTopupCharge, payment: PaymentSnapshot,
    refund: ExternalReference<'refund'>, key: string) {
    const _id = `automatic_refund:${key}`;
    const receipts = db.collection<AutomaticTopupRefundReceipt>(BILLING_WALLET_ARCHIVE);
    // This append-only row records the provider return. The account CAS below
    // determines whether local wallet settlement and slot release can finish.
    await receipts.updateOne({ _id }, { $setOnInsert: { kind: 'automatic_refund', authSubject: user.authSubject,
        operationId: charge.operationId, payment: payment.payment, refund, customer: charge.customer,
        authorization: charge.authorization, principalMinor: charge.amountMinor, grossMinor: payment.total.amountMinor, at: new Date(),
    } }, { upsert: true });
    const saved = await receipts.findOne({ _id });
    if (!saved || saved.kind !== 'automatic_refund' || saved.authSubject !== user.authSubject || saved.operationId !== charge.operationId
        || saved.principalMinor !== charge.amountMinor || saved.grossMinor !== payment.total.amountMinor
        || !sameExternalReference(saved.customer, charge.customer) || !sameExternalReference(saved.authorization, charge.authorization)
        || !sameExternalReference(saved.payment, payment.payment) || !sameExternalReference(saved.refund, refund)) {
        throw new Error('The returned automatic payment conflicts with its retained receipt.');
    }
}

async function settleRefundedCharge(db: Db, adapter: ConfiguredAdapter, user: User, charge: AutomaticTopupCharge,
    payment: PaymentSnapshot, refund: ExternalReference<'refund'>) {
    const receiptId = providerPurchaseReceiptId(payment.payment, 'wallet_topup');
    const key = ledgerKey(receiptId);
    const findFunding = async (owner: User) => owner.billingAccount?.fundingLots[key]
        ?? (await readArchivedWalletFunding(db, key, owner.authSubject))?.data;
    const lot = await findFunding(user);
    if (lot && (lot.kind !== 'prepaid' || lot.id !== receiptId || lot.reference !== payment.payment.id
        || lot.source !== adapter.scope.provider || lot.amountMicros !== charge.amountMinor * 10_000)) {
        throw new Error('The returned automatic payment does not match the recorded deposit.');
    }
    if (lot && !lot.reversalReceipts?.includes(refund.id)) {
        // A success worker can have posted credit before the refund arrived.
        // Use the existing reversal handling for spent, held and returned principal.
        await applyLocalPaymentChange(db, adapter, payment, receiptId);
        const latest = await Collection(db).findOne({ _id: user._id });
        if (!latest || !(await findFunding(latest))?.reversalReceipts?.includes(refund.id)) return true;
        user = latest;
    }
    const state = user.localAutomaticTopup;
    if (!state?.charge || !matchesCharge(state.charge, payment)) return true;
    await retainAutomaticTopupRefund(db, user, charge, payment, refund, key);
    const next = { ...state };
    delete next.charge;
    if (state.enabled) next.issue = 'payment_refunded';
    else delete next.issue;
    // The purchase was collected and counts in its original UTC limits.
    // Don’t restart automatic funding after an unexpected return.
    if (!await save(db, user, next, { 'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        'softDelete.isDeleted': { $ne: true },
    })) throw busy();
    return true;
}

async function settleCharge(db: Db, adapter: ConfiguredAdapter, user: User, payment: PaymentSnapshot, erased = false): Promise<boolean> {
    const state = user.localAutomaticTopup;
    const charge = state?.charge;
    if (!state || !charge || !user.localBilling || !matchesCharge(charge, payment)) return false;
    assertProviderReference(adapter.scope, 'payment', payment.payment);
    if (!charge.payment) {
        if (!await save(db, user, { ...state, charge: { ...charge, payment: payment.payment } }, {}, erased)) throw busy();
        const pinned = await Collection(db, erased).findOne({ _id: user._id });
        return pinned ? settleCharge(db, adapter, pinned, payment, erased) : false;
    }
    if (payment.status === 'failed' || payment.status === 'canceled') {
        if (!erased && !await queueAutomaticPaymentAlert(db, user, charge.operationId, { kind: 'automatic_payment_failed' })) return true;
        const next = { ...releaseAutomaticTopupCharge(state, charge), issue: 'payment_failed' } as const;
        if (!await save(db, user, next, {}, erased)) throw busy();
        return true;
    }
    if (payment.status === 'action_required' && !erased) {
        await queueAutomaticPaymentAlert(db, user, charge.operationId, { kind: 'automatic_action_required', operationId: charge.operationId });
    }
    if (payment.status !== 'succeeded') return true;
    const confirmedRefund = confirmedChargeRefund(adapter, charge, payment);
    if (erased || user.softDelete?.isDeleted) {
        await reopenLocalAccountCloseout(db, user.authSubject, new Date(), confirmedRefund ? undefined : 'automatic_payment_after_closure');
        const next: LocalAutomaticTopup = { ...state, closedAccountCharge: { ...charge, ...(confirmedRefund ? { confirmedRefund } : {}) } };
        delete next.charge;
        if (!await save(db, user, next, {}, erased)) throw busy();
        return true;
    }
    if (confirmedRefund) return settleRefundedCharge(db, adapter, user, charge, payment, confirmedRefund);
    if (payment.reversals !== 'none' || payment.total.currency !== 'USD' || payment.netMinor !== charge.amountMinor
        || payment.total.amountMinor < charge.amountMinor || payment.servicePeriods.length) {
        if (state.issue !== 'payment_unverified' && !await save(db, user, { ...state, issue: 'payment_unverified' })) throw busy();
        return true;
    }
    await applyPurchasedBilling({
        purpose: 'wallet_topup', scope: adapter.scope, subject: user.authSubject, operationId: charge.operationId,
        receiptId: providerPurchaseReceiptId(payment.payment, 'wallet_topup'), offerVersion: 'automatic-topup-v1',
        customer: charge.customer, offer: user.localBilling.offer, payment: payment.payment,
        price: { currency: 'USD', amountMinor: charge.amountMinor }, amountMicros: charge.amountMinor * 10_000, automaticTopup: true,
    }, db);
    // Keep the original attempt attached until its verified outcome is durable.
    // A replay settles the same wallet receipt and does not resubmit a charge.
    if (!await queueAutomaticPaymentAlert(db, user, charge.operationId, { kind: 'automatic_credit_added', principalMinor: charge.amountMinor })) return true;
    const latest = await Collection(db).findOne({ _id: user._id });
    if (latest?.localAutomaticTopup?.charge?.operationId !== charge.operationId) return true;
    const next = { ...latest.localAutomaticTopup };
    delete next.charge;
    delete next.issue;
    if (next.demand && next.demand.kind !== 'storage_upload' && !next.demand.dispatch
        && getPrepaidState(latest).fundedMicros >= next.demand.fundedThroughMicros) delete next.demand;
    if (!await save(db, latest, next, { 'billingAccount.revision': latest.billingAccount?.revision ?? { $exists: false } })) throw busy();
    return true;
}

/** Notifications supply the candidate identifier, and fresh owner-scoped provider reads prove authorization or payment. */
export async function reconcileAutomaticTopupEvent(db: Db, adapter: PaymentProviderAdapter, event: ProviderEvent, payment?: PaymentSnapshot) {
    if (!usableAdapter(adapter)) return;
    if (event.resource?.kind === 'authorization') {
        await acceptAuthorization(db, adapter, { ...event.resource, kind: 'authorization' });
    } else if (payment?.kind === 'authorization' && payment.authorization) {
        await acceptAuthorization(db, adapter, payment.authorization);
    } else if (payment?.kind === 'on_demand' && payment.correlation?.purpose === 'wallet_topup') {
        const filter = { 'localAutomaticTopup.charge.operationId': payment.correlation.operationId };
        const active = await Collection(db).findOne(filter);
        const user = active ?? await Collection(db, true).findOne(filter);
        if (user) { await settleCharge(db, adapter, user, payment, !active); return; }
        if (payment.reversals !== 'full') return;
        const account = await Collection(db, true).findOne({ 'localAutomaticTopup.closedAccountCharge.operationId': payment.correlation.operationId });
        const state = account?.localAutomaticTopup;
        const charge = state?.closedAccountCharge;
        if (!account || !state || !charge || charge.confirmedRefund || !sameExternalReference(account.localBilling?.customer, payment.customer)) return;
        const confirmedRefund = confirmedChargeRefund(adapter, charge, payment);
        if (!confirmedRefund) return;
        assertProviderReference(adapter.scope, 'payment', payment.payment);
        await reopenLocalAccountCloseout(db, account.authSubject);
        if (!await save(db, account, { ...state, closedAccountCharge: { ...charge, confirmedRefund } }, {}, true)) throw busy();
    }
}

async function pollEnrollment(db: Db, adapter: ConfiguredAdapter, user: User, state: LocalAutomaticTopup, erased: boolean) {
    const pending = state.enrollment!;
    const customer = user.localBilling!.customer;
    const checkout = pending.checkout && await adapter.retrieveCheckout(pending.checkout);
    if (checkout?.payment) {
        const payment = await adapter.retrievePayment(checkout.payment);
        if (payment.authorization && await acceptAuthorization(db, adapter, payment.authorization, user, erased)) return;
    }
    const found = await adapter.automaticTopups.listAuthorizations?.(customer, pending.startedAt, 10);
    for (const ref of found?.authorizations ?? []) {
        if (await acceptAuthorization(db, adapter, ref, user, erased)) return;
    }
    if (checkout?.closedWithoutPayment) {
        const next = { ...state, enabled: false };
        delete next.enrollment;
        delete next.issue;
        await save(db, user, next, {}, erased);
    }
}

async function pollCharge(db: Db, adapter: ConfiguredAdapter, user: User, charge: AutomaticTopupCharge, now: Date, erased: boolean) {
    if (charge.submission === 'reserved') {
        // A worker must mark the POST as started before making it. A stale reservation never reached transport.
        if (now.valueOf() - charge.startedAt.valueOf() >= 60_000) {
            await save(db, user, releaseAutomaticTopupCharge(user.localAutomaticTopup!, charge), {
                'localAutomaticTopup.charge.operationId': charge.operationId, 'localAutomaticTopup.charge.submission': 'reserved',
            }, erased);
        }
        return;
    }
    if (charge.payment) {
        await settleCharge(db, adapter, user, await adapter.retrievePayment(charge.payment), erased);
        return;
    }
    // The provider does not promise an idempotent charge POST. Discover its outcome without ever resubmitting it.
    const listing = await adapter.paymentHistory?.list({
        customer: charge.customer, subscription: charge.authorization, since: charge.startedAt, operationId: charge.operationId, limit: 10,
    });
    for (const reference of listing?.payments ?? []) {
        if (await settleCharge(db, adapter, user, await adapter.retrievePayment(reference), erased)) return;
    }
}

async function remainingAutomaticDemand(db: Db, user: User, state: LocalAutomaticTopup, now: Date) {
    if (!state.demand) return;
    const demand = await checkAutomaticTopupDemand(db, user, state.demand, now);
    if (demand) return demand.shortage;
    const next = { ...state };
    delete next.demand;
    await save(db, user, next, automaticTopupDemandFence(user));
    return 0;
}

async function claimCharge(db: Db, user: User, owner: string, state: LocalAutomaticTopup, now: Date): Promise<AutomaticTopupCharge | undefined> {
    if (!canCharge(user, now) || !state.authorization) return;
    const shortage = await remainingAutomaticDemand(db, user, state, now);
    const limits = automaticTopupSpend(state, getPrepaidState(user).availableMicros, now, shortage);
    if (!limits) return;
    const customer = user.localBilling!.customer;
    const charge: AutomaticTopupCharge = {
        operationId: randomUUID(), authorization: state.authorization, customer, amountMinor: state.amountMinor, startedAt: now, submission: 'reserved',
        ...(state.demand ? { demandOperationId: state.demand.operationId } : {}),
    };
    const claimed = await save(db, user, { ...state, ...limits, charge }, {
        ...billingFence(user, owner), disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, localBilling: user.localBilling,
        teamInvitationPending: { $ne: true }, 'billingRecovery.purgingAt': { $exists: false },
        'billingSettings.allowOverage': true, billingReview: user.billingReview ?? { $exists: false },
        'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        ...(state.demand ? automaticTopupDemandFence(user) : {}),
    });
    return claimed ? charge : undefined;
}

async function submitClaimedCharge(db: Db, adapter: ConfiguredAdapter, userId: User['_id'], charge: AutomaticTopupCharge) {
    const filter: Filter<User> = { _id: userId, 'localAutomaticTopup.charge.operationId': charge.operationId,
        'localAutomaticTopup.charge.payment': { $exists: false } };
    const reserved: Filter<User> = { ...filter, 'localAutomaticTopup.charge.submission': 'reserved' };
    const ready = await Collection(db).findOne(reserved);
    const state = ready?.localAutomaticTopup;
    if (!ready || !state) return;
    const available = getPrepaidState(ready).availableMicros;
    const demand = state.demand;
    const paidEnd = ready.localBilling?.source === 'subscription' ? ready.localBilling.paidThrough?.end : undefined;
    const deadline = demand && (!paidEnd || demand.expiresAt < paidEnd) ? demand.expiresAt : paidEnd;
    const shortage = charge.demandOperationId && demand?.operationId === charge.demandOperationId
        ? (await checkAutomaticTopupDemand(db, ready, demand, new Date()))?.shortage ?? 0 : 0;
    const now = new Date();
    const stillNeeded = charge.demandOperationId ? shortage > 0 && canFundAutomaticTopupDemand(state, available, available + shortage, now)
        : !demand && available <= state.thresholdMinor * 10_000;
    if (!stillNeeded || (deadline && deadline <= now) || !state.enabled || state.amountMinor !== charge.amountMinor || state.issue || !canCharge(ready, now)
        || (state.daily?.amountMinor ?? 0) > state.dailyCapMinor || (state.monthly?.amountMinor ?? 0) > state.monthlyCapMinor
        || !sameExternalReference(state.authorization, charge.authorization) || !sameExternalReference(ready.localBilling?.customer, charge.customer)) {
        await save(db, ready, releaseAutomaticTopupCharge(state, charge), reserved);
        return;
    }
    // The paid window can end without a document change while this write waits.
    const started = await Collection(db).updateOne({ ...automaticTopupDemandFence(ready), ...reserved,
        ...(deadline ? { $expr: { $gt: [deadline, '$$NOW'] } } : {}),
    }, {
        $set: { 'localAutomaticTopup.charge.submission': 'started' }, $inc: { 'localAutomaticTopup.revision': 1 },
    });
    if (!started.matchedCount) {
        await save(db, ready, releaseAutomaticTopupCharge(state, charge), reserved);
        return;
    }
    try {
        const payment = await adapter.automaticTopups.charge({
            operationId: charge.operationId, authorization: charge.authorization, customer: charge.customer,
            amount: { currency: 'USD', amountMinor: charge.amountMinor },
        });
        assertProviderReference(adapter.scope, 'payment', payment);
        await Collection(db).updateOne(filter, {
            $inc: { 'localAutomaticTopup.revision': 1 }, $set: { 'localAutomaticTopup.charge.payment': payment },
        });
    } catch (error) {
        const preflight = error instanceof PaymentProviderError && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code);
        if (preflight) {
            const fresh = await Collection(db).findOne(filter);
            if (fresh?.localAutomaticTopup?.charge?.operationId === charge.operationId) {
                await save(db, fresh, { ...releaseAutomaticTopupCharge(fresh.localAutomaticTopup, charge), issue: 'payment_method' });
            }
            return;
        }
        await Collection(db).updateOne(filter, {
            $inc: { 'localAutomaticTopup.revision': 1 },
            $set: { 'localAutomaticTopup.issue': 'payment_unverified' },
        });
    }
}

async function sendNextCharge(db: Db, adapter: ConfiguredAdapter, checked: User, state: LocalAutomaticTopup, now: Date) {
    if (!state.authorization || !canCharge(checked, now)) return;
    const shortage = await remainingAutomaticDemand(db, checked, state, now);
    if (!automaticTopupSpend(state, getPrepaidState(checked).availableMicros, now, shortage)) {
        await queueAutomaticTopupLimitAlert(db, checked, now, shortage);
        return;
    }
    const authorization = await adapter.automaticTopups.retrieve(state.authorization);
    const ownedAuthorization = sameExternalReference(authorization.authorization, state.authorization)
        && sameExternalReference(authorization.customer, checked.localBilling?.customer);
    if (authorization.status !== 'ready' || !ownedAuthorization) {
        if (ownedAuthorization) await queueLocalBillingAlert(db, checked, JSON.stringify(
            [state.authorization.provider, state.authorization.merchantAccount, state.authorization.environment, state.authorization.id, state.authorizedEnrollmentId],
        ), { kind: 'automatic_payment_method', enrollmentId: state.authorizedEnrollmentId }, now);
        await save(db, checked, { ...state, issue: 'payment_method' });
        return;
    }
    const charge = await withBillingLease(db, checked.authSubject, async (latest, owner) => {
        if (latest.localAutomaticTopup?.revision !== state.revision || !sameExternalReference(authorization.customer, latest.localBilling?.customer)) return;
        if (await findActiveProviderPurchase(checked.authSubject, 'wallet', db)) return;
        return claimCharge(db, latest, owner, state, now);
    });
    // The persisted charge is the submission fence. Reconciliation never resends an uncertain POST.
    if (charge) await submitClaimedCharge(db, adapter, checked._id, charge);
}

export async function sweepAutomaticTopups(db: Db, adapter: PaymentProviderAdapter, allowNewCharges: boolean, now = new Date(), erased = false) {
    const result = { checked: 0, failed: 0 };
    if (!usableAdapter(adapter)) return result;
    const users = await Collection(db, erased).find({
        'localBilling.customer.provider': adapter.scope.provider,
        'localBilling.customer.merchantAccount': adapter.scope.merchantAccount,
        'localBilling.customer.environment': adapter.scope.environment,
        $or: [{ 'localAutomaticTopup.enrollment': { $exists: true } }, { 'localAutomaticTopup.charge': { $exists: true } },
            { 'localAutomaticTopup.authorization': { $exists: true } }],
        $and: [{ $or: [{ 'localAutomaticTopup.checkedAt': { $exists: false } },
            { 'localAutomaticTopup.checkedAt': { $lte: new Date(now.valueOf() - 60_000) } }] }],
    }).sort({ 'localAutomaticTopup.checkedAt': 1, _id: 1 }).limit(10).toArray();
    for (const user of users) {
        if (!user.localAutomaticTopup || !user.localBilling) continue;
        let state = { ...user.localAutomaticTopup, checkedAt: now };
        const ineligible = !user.billingAccount?.walletRefund && !canCharge(user, now);
        if (state.demand && (state.demand.expiresAt <= now || !state.enabled || ineligible || erased)) delete state.demand;
        if (!await save(db, user, state, {}, erased)) continue;
        if (erased && await Collection(db).findOne({ _id: user._id })) continue;
        state.revision++;
        let checked = { ...user, localAutomaticTopup: state };
        result.checked++;
        const closing = erased || !state.enabled || user.disabled || user.softDelete?.isDeleted;
        if (state.authorization && closing) {
            try {
                await adapter.automaticTopups.revoke(state.authorization);
                const next = { ...state, enabled: false };
                delete next.authorization;
                delete next.authorizedEnrollmentId;
                if (!next.charge) delete next.issue;
                if (!await save(db, checked, next, {}, erased)) continue;
                state = { ...next, revision: state.revision + 1 };
                checked = { ...user, localAutomaticTopup: state };
            } catch { result.failed++; }
        }
        try {
            if (state.charge) await pollCharge(db, adapter, checked, state.charge, now, erased);
            else if (state.enrollment) await pollEnrollment(db, adapter, checked, state, erased);
            else if (allowNewCharges && !closing) await sendNextCharge(db, adapter, checked, state, now);
        } catch { result.failed++; }
    }
    return result;
}
