import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db, Filter } from 'mongodb';
import { committedStorageBytes } from '@/lib/billing/storage-preview';
import { quoteUsageQuantity } from '@/lib/billing/usage-tariff';
import { usageEnabled } from '@/lib/billing/usage-preferences';
import { MICROS_PER_CENT, storageMilliGiB } from '@/lib/billing/catalog';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { sameExternalReference } from '@/lib/billing/local-account';
import { nextPostpaidCollection } from '@/lib/billing/postpaid-collection';
import { matchesPostpaidAuthorization, matchesPostpaidOwner, samePostpaidCycle, validUsagePlan, type PostpaidCharge, type PostpaidCycle, type PostpaidReceipt,
    type PostpaidUsage } from '@/lib/billing/postpaid-usage';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter,
    type PaymentSnapshot, type ProviderScope } from '@/lib/billing/providers/contract';
import { assertBillingQuantity } from '@/lib/billing/amounts';
import { storageAddonForRenewal, storageAllowance } from '@/lib/billing/storage-addon';
import type { Recording, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { ledgerKey, mutateBillingAccount } from './account-ledger';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { reopenLocalAccountCloseout } from './local-account-closeout';
import { recordReplacedSubscriptionPayment } from './replacement-subscription';
import { erasedUsageDeliveries } from './transcription-receipt';

const RECHECK_MS = 60_000;
const CLOCK_TOLERANCE_MS = 5 * RECHECK_MS;
const ledgerPath = 'billingAccount.postpaidUsage';
const users = (db: Db, erased = false) => db.collection<User>(erased ? Collections.BILLING_DELETED_ACCOUNTS : Collections.USERS);

function scopeFilter(scope: ProviderScope): Filter<User> {
    return { [`${ledgerPath}.customer.provider`]: scope.provider, [`${ledgerPath}.customer.merchantAccount`]: scope.merchantAccount,
        [`${ledgerPath}.customer.environment`]: scope.environment };
}

function accountOwns(user: User, state: PostpaidUsage) {
    const account = user.localBilling;
    return account?.terms.postpaid === true && validUsagePlan(state) && state.usagePlan === account.terms.planKey
        && account.contractId === state.contractId && sameExternalReference(account.customer, state.customer)
        && sameExternalReference(account.source === 'lifetime' ? account.lifetimeUsageOffer : account.offer, state.offer)
        && (account.source === 'lifetime' ? state.usagePlan === 'lifetime' : state.usagePlan !== 'lifetime' && account.terms.price.amountMinor === state.baseMinor
            && account.terms.price.currency === 'USD' && Boolean(account.paidThrough && samePostpaidCycle(account.paidThrough, state.cycle)));
}

function matchesPaymentOperation(charge: PostpaidCharge, payment: PaymentSnapshot) {
    return payment.kind === 'on_demand' && payment.postpaidCorrelation?.purpose === 'charge'
        && payment.postpaidCorrelation.operationId === charge.operationId && sameExternalReference(payment.customer, charge.customer)
        && sameExternalReference(payment.authorization, charge.authorization)
        && !payment.checkout && payment.servicePeriods.length === 0
        && (!payment.products.length || (payment.products.length === 1 && payment.products[0].quantity === 1
            && sameExternalReference(payment.products[0].offer, charge.offer)));
}

function matchesPayment(charge: PostpaidCharge, payment: PaymentSnapshot) {
    return matchesPaymentOperation(charge, payment) && (!charge.payment || sameExternalReference(charge.payment, payment.payment));
}

function rememberPaymentConflict(state: PostpaidUsage, operationId: string, payment: ExternalReference<'payment'>, now: Date) {
    state.paymentConflict ??= { operationId, payment, observedAt: now };
    state.issue = 'payment_unverified';
}

function outstandingPaymentReview(state: PostpaidUsage) {
    if (state.paymentConflict || Object.values(state.failedAttempts ?? {}).some(attempt => attempt.conflictingEvidence)) return 'payment_unverified';
    if (state.pending?.reversalEvidence || Object.values(state.receipts ?? {}).some(receipt => receipt.reversal)) return 'payment_reversed';
}

function matchesPrincipal(charge: PostpaidCharge, payment: PaymentSnapshot) {
    return payment.total.currency === 'USD' && payment.netMinor === charge.amountMinor
        && Number.isSafeInteger(payment.taxMinor) && payment.taxMinor! >= 0 && Number.isSafeInteger(payment.total.amountMinor)
        && payment.total.amountMinor === charge.amountMinor + payment.taxMinor!;
}

function verifiedFullRefund(charge: PostpaidCharge, payment: PaymentSnapshot) {
    const details = payment.reversalDetails?.filter(detail => detail.status !== 'cleared') ?? [];
    const [refund] = details;
    return payment.reversals === 'full' && details.length === 1 && refund.status === 'reversed' && refund.full === true
        && refund.reference.kind === 'refund' && refund.reference.provider === charge.customer.provider
        && refund.reference.environment === charge.customer.environment && refund.reference.merchantAccount === charge.customer.merchantAccount
        && refund.amount?.currency === 'USD' && refund.amount.amountMinor === charge.amountMinor;
}

function keepAdverseEvidence(charge: PostpaidCharge, payment: PaymentSnapshot) {
    const references = charge.reversalEvidence ??= [];
    for (const detail of payment.reversalDetails ?? []) {
        if (detail.status !== 'cleared' && !references.some(reference => sameExternalReference(reference, detail.reference))) {
            references.push(detail.reference);
        }
    }
}

function explicitlyCleared(charge: PostpaidCharge, payment: PaymentSnapshot) {
    return Boolean(charge.reversalEvidence?.length && charge.reversalEvidence.every(reference => payment.reversalDetails?.some(detail =>
        detail.status === 'cleared' && sameExternalReference(detail.reference, reference))));
}

function applyReversal(state: PostpaidUsage, user: User, receipt: PostpaidReceipt, payment: PaymentSnapshot, wasApplied: boolean) {
    const reversal = payment.reversals;
    if (reversal === 'none') throw new Error('No postpaid reversal was supplied.');
    keepAdverseEvidence(receipt, payment);
    if (verifiedFullRefund(receipt, payment) && !receipt.restored) {
        if (wasApplied) state.outstandingMicros = assertBillingQuantity(state.outstandingMicros + receipt.usageMinor * MICROS_PER_CENT);
        receipt.restored = true;
    }
    if (!receipt.reversal || !['full', 'partial'].includes(receipt.reversal)) receipt.reversal = reversal;
    state.issue = outstandingPaymentReview(state) ?? 'payment_reversed';
    if (receipt.kind === 'renewal' && user.localBilling?.source === 'subscription' && user.localBilling.state === 'active'
        && accountOwns(user, state) && sameExternalReference(user.localBilling.paidThrough?.payment, receipt.payment)) {
        user.localBilling.state = 'review';
        state.pausedService = true;
    }
}

function applyCycle(user: User, state: PostpaidUsage, cycle: PostpaidCycle, settlement?: PostpaidReceipt) {
    const account = user.localBilling;
    if (!account || !accountOwns(user, state) || +state.cycle.end !== +cycle.start) throw new Error('The postpaid billing window changed.');
    if (account.source === 'subscription') {
        if (!settlement) throw new Error('A recurring renewal requires a verified payment.');
        const { payment, storageAddon, storageAddonChangeId } = settlement;
        const previousPack = account.paidThrough?.storageAddon;
        account.paidThrough = { ...cycle, payment, ...(storageAddon ? { storageAddon } : {}) };
        if (storageAddonChangeId && account.scheduledStorageAddon?.id === storageAddonChangeId) delete account.scheduledStorageAddon;
        if (storageAddon || previousPack) user.storageAllocation = storageAllowance(account);
    }
    state.cycle = cycle;
    state.nextCheckAt = cycle.end;
}

/** Signed events only wake this path. An authoritative scoped provider payment supplies the outcome. */
export async function reconcilePostpaidPayment(db: Db, adapter: PaymentProviderAdapter, payment: PaymentSnapshot, now = new Date()) {
    if (adapter.scope.provider !== 'dodo' || payment.postpaidCorrelation?.purpose !== 'charge') return false;
    assertProviderReference(adapter.scope, 'payment', payment.payment);
    assertProviderReference(adapter.scope, 'customer', payment.customer);
    const { operationId } = payment.postpaidCorrelation;
    const key = ledgerKey(operationId);
    const filter: Filter<User> = { ...scopeFilter(adapter.scope), $or: [{ [`${ledgerPath}.pending.operationId`]: operationId },
        { [`${ledgerPath}.receipts.${key}.operationId`]: operationId }, { [`${ledgerPath}.failedAttempts.${key}.operationId`]: operationId }] };
    const active = await users(db).findOne(filter);
    const owner = active ?? await users(db, true).findOne(filter);
    if (!owner) {
        await recordReplacedSubscriptionPayment(db, payment);
        return true;
    }
    const erased = !active || Boolean(owner.softDelete?.isDeleted);
    const changed = await mutateBillingAccount(owner.authSubject, async (ledger, user) => {
        const state = ledger.postpaidUsage;
        const existing = state?.receipts?.[key];
        const failed = state?.failedAttempts?.[key];
        const charge = existing ?? failed ?? state?.pending;
        if (!state || !charge || charge.operationId !== operationId || !matchesPaymentOperation(charge, payment)) {
            throw new Error('The postpaid payment does not match its saved operation.');
        }
        const stillLive = async () => !erased && !user.softDelete?.isDeleted && Boolean(await users(db).findOne(
            { _id: user._id, authSubject: user.authSubject }, { projection: { _id: 1 } }));
        const prior = !existing && !failed && (sameExternalReference(user.localBilling?.initialPayment, payment.payment)
            || Object.values(state.receipts ?? {}).some(receipt => sameExternalReference(receipt.payment, payment.payment))
            || Object.values(state.failedAttempts ?? {}).some(attempt => sameExternalReference(attempt.payment, payment.payment)));
        if (prior || charge.payment && !sameExternalReference(charge.payment, payment.payment)) {
            rememberPaymentConflict(state, operationId, payment.payment, now);
            return true;
        }
        if (existing) {
            if (!matchesPrincipal(existing, payment) || existing.grossMinor !== payment.total.amountMinor || payment.status !== 'succeeded') {
                throw new Error('A settled postpaid payment has conflicting provider evidence.');
            }
            if (payment.reversals === 'none') {
                if (!existing.reversal || existing.restored || existing.reversal === 'partial' || !explicitlyCleared(existing, payment)) return false;
                delete existing.reversal;
                delete existing.reversalEvidence;
                if (state.issue === 'payment_reversed' && !Object.values(state.receipts ?? {}).some(receipt => receipt.reversal)) {
                    const remainingReview = outstandingPaymentReview(state);
                    if (remainingReview) state.issue = remainingReview;
                    else delete state.issue;
                    if (state.pausedService && user.localBilling?.state === 'review' && !user.billingReview && await stillLive()) {
                        user.localBilling.state = 'active';
                        delete state.pausedService;
                    }
                }
            } else applyReversal(state, user, existing, payment, true);
            state.nextCheckAt = now;
            return true;
        }

        if (failed) {
            if (payment.status !== 'succeeded' && payment.reversals === 'none') return false;
            failed.conflictingEvidence = true;
            state.issue = 'payment_unverified';
            return true;
        }

        if (state.paymentConflict?.operationId === operationId) return false;
        charge.payment = payment.payment;
        if (payment.status === 'failed' || payment.status === 'canceled' || payment.status === 'action_required') {
            if (payment.reversals !== 'none') keepAdverseEvidence(charge, payment);
            else if (charge.reversalEvidence && explicitlyCleared(charge, payment)) delete charge.reversalEvidence;
            const remainingReview = outstandingPaymentReview(state);
            if (!remainingReview && payment.status === 'failed' && payment.postpaidRetryable && payment.postpaidChargeNoContinuation && !payment.customerActionUrl
                && !charge.retryOf && matchesPrincipal(charge, payment)) charge.retryable = true;
            else delete charge.retryable;
            state.issue = remainingReview ?? 'payment_failed';
            state.nextCheckAt = new Date(+now + 5 * RECHECK_MS);
            return true;
        }
        if (payment.status !== 'succeeded') return false;
        if (!matchesPrincipal(charge, payment) || !matchesPostpaidOwner(state, charge) || !samePostpaidCycle(state.cycle, charge.cycle)) {
            state.issue = 'payment_unverified';
            return true;
        }
        if (payment.reversals !== 'none' && !verifiedFullRefund(charge, payment)) {
            keepAdverseEvidence(charge, payment);
            state.issue = 'payment_reversed';
            return true;
        }
        if (payment.reversals === 'none' && charge.reversalEvidence) {
            if (!explicitlyCleared(charge, payment)) return false;
            delete charge.reversalEvidence;
        }

        const capturedAt = Date.parse(payment.createdAt ?? '');
        const receipt: PostpaidReceipt = { ...charge, payment: payment.payment,
            paidAt: Number.isFinite(capturedAt) ? new Date(capturedAt) : now, grossMinor: payment.total.amountMinor };
        delete receipt.retryable;
        if (payment.reversals === 'none') {
            state.outstandingMicros = assertBillingQuantity(state.outstandingMicros - charge.usageMinor * MICROS_PER_CENT);
            const remainingReview = outstandingPaymentReview(state);
            if (remainingReview) state.issue = remainingReview;
            else delete state.issue;
            if (charge.nextCycle) {
                if (!await stillLive()) state.issue = 'payment_unverified';
                else applyCycle(user, state, charge.nextCycle, receipt);
            }
        } else applyReversal(state, user, receipt, payment, false);
        (state.receipts ??= {})[key] = receipt;
        delete state.pending;
        state.nextCheckAt = now;
        return true;
    }, db);
    if (changed && (erased || !await users(db).findOne({ _id: owner._id }, { projection: { _id: 1 } }))) {
        await reopenLocalAccountCloseout(db, owner.authSubject, now);
    }
    return true;
}

async function pollCharge(db: Db, adapter: PaymentProviderAdapter, subject: string, charge: PostpaidCharge, now: Date) {
    const postpaid = adapter.postpaid!;
    if (charge.payment) {
        const payment = await adapter.retrievePayment(charge.payment);
        if (!sameExternalReference(charge.payment, payment.payment)) throw new Error('Dodo returned a different postpaid payment.');
        await reconcilePostpaidPayment(db, adapter, payment, now);
        return;
    }
    const matches = new Map<string, PaymentSnapshot>();
    let page: number | undefined = 0;
    for (let attempts = 0; page !== undefined && attempts < 3; attempts++) {
        const result: Awaited<ReturnType<typeof postpaid.listPayments>> = await postpaid.listPayments({
            customer: charge.customer, authorization: charge.authorization, operationId: charge.operationId,
            since: new Date(+charge.startedAt - CLOCK_TOLERANCE_MS), limit: 12, page,
        });
        for (const ref of result.payments) {
            assertProviderReference(adapter.scope, 'payment', ref);
            const payment = await adapter.retrievePayment(ref);
            if (!sameExternalReference(ref, payment.payment) || !matchesPayment(charge, payment)) {
                throw new Error('Dodo returned conflicting postpaid payment evidence.');
            }
            matches.set(ref.id, payment);
        }
        if (result.nextPage !== undefined && result.nextPage !== page + 1) throw new Error('The postpaid payment history changed.');
        page = result.nextPage;
    }
    if (page !== undefined) throw new Error('Dodo has not established a unique postpaid payment.');
    const [payment, conflict] = matches.values();
    if (conflict) {
        await mutateBillingAccount(subject, ledger => {
            const state = ledger.postpaidUsage;
            if (!state || !matchesPostpaidOwner(state, charge)) return;
            const receipt = state.receipts?.[ledgerKey(charge.operationId)];
            if (!receipt && state.pending?.operationId !== charge.operationId) return;
            const unexpected = receipt && sameExternalReference(receipt.payment, conflict.payment) ? payment : conflict;
            rememberPaymentConflict(state, charge.operationId, unexpected.payment, now);
        }, db);
        return;
    }
    if (payment) await reconcilePostpaidPayment(db, adapter, payment, now);
}

function closingAccount(user: User, state: PostpaidUsage, now: Date, erased: boolean) {
    return erased || Boolean(user.localBilling?.cancelAtPeriodEnd && state.cycle.end <= now);
}

function awaitingAcceptedWork(user: User, state: PostpaidUsage) {
    const usage = user.billingAccount?.localUsage;
    return state.reservedMicros > 0 || Object.values(usage?.audio ?? {}).some(reservation => reservation.state === 'reserved')
        || Object.keys(usage?.uploads ?? {}).length > 0 || Object.keys(user.uploadReservations ?? {}).length > 0;
}

async function awaitingDeliveredTranscription(db: Db, user: User, state: PostpaidUsage) {
    const usage = user.billingAccount?.localUsage;
    const receiptIds = Object.values(usage?.audio ?? {}).filter(reservation => reservation.state === 'reserved'
        && usage?.periods[reservation.periodId]?.contractId === state.contractId).map(reservation => reservation.id);
    if (!receiptIds.length) return false;
    if (await db.collection<Recording>(Collections.RECORDINGS).findOne({ authSubject: user.authSubject,
        'transcriptionReceipt.id': { $in: receiptIds }, 'transcriptionReceipt.localUsage.contractId': state.contractId,
        'transcriptionReceipt.readyAt': { $lt: state.cycle.end }, 'transcriptionReceipt.queuedAt': { $exists: false },
    }, { projection: { _id: 1 } })) return true;
    // Deletion saves the outbox proof before removing the recording.
    return Boolean(await erasedUsageDeliveries(db).findOne({
        _id: { $in: receiptIds.map(ledgerKey) }, subject: user.authSubject,
        'localUsage.contractId': state.contractId, readyAt: { $lt: state.cycle.end }, settledAt: { $exists: false },
    }, { projection: { _id: 1 } }));
}

function canWork(user: User, state: PostpaidUsage, erased: boolean) {
    return accountOwns(user, state) && !state.closedAt && !state.issue && !state.paymentConflict && !state.pending
        && !hasBlockingBillingReview(user.billingReview)
        && (erased || (user.localBilling?.state === 'active' && !user.disabled && !user.softDelete?.isDeleted
            && !user.teamInvitationPending && !user.billingRecovery?.purgingAt));
}

function defer(state: PostpaidUsage, now: Date) {
    state.nextCheckAt = new Date(+now + RECHECK_MS);
}

async function submitCharge(db: Db, adapter: PaymentProviderAdapter, subject: string, charge: PostpaidCharge, now: Date) {
    const postpaid = adapter.postpaid!;
    try {
        const payment = await postpaid.charge({ operationId: charge.operationId, authorization: charge.authorization, customer: charge.customer,
            offer: charge.offer, purchaseOperationId: charge.purchaseOperationId, amount: { currency: 'USD', amountMinor: charge.amountMinor } });
        assertProviderReference(adapter.scope, 'payment', payment);
        await mutateBillingAccount(subject, ledger => {
            const pending = ledger.postpaidUsage?.pending;
            if (pending?.operationId !== charge.operationId) return;
            if (pending.payment && !sameExternalReference(pending.payment, payment)) return; // Keep the pin while reading the other payment's exact evidence.
            pending.payment = payment;
        }, db);
        await pollCharge(db, adapter, subject, { ...charge, payment }, now);
    } catch (error) {
        await mutateBillingAccount(subject, ledger => {
            const state = ledger.postpaidUsage;
            const pending = state?.pending;
            if (!state || pending?.operationId !== charge.operationId || pending.payment) return;
            if (error instanceof PaymentProviderError && error.code === 'preflight_failed') {
                const failed = pending.retryOf && state.failedAttempts?.[ledgerKey(pending.retryOf)];
                if (failed && !failed.conflictingEvidence) {
                    state.pending = failed;
                    state.issue = 'payment_failed';
                    delete state.failedAttempts![ledgerKey(failed.operationId)];
                } else delete state.pending;
                defer(state, now);
            } else if (error instanceof PaymentProviderError && error.code === 'unsupported') {
                state.issue = 'authorization_unavailable';
                delete state.pending;
            } else state.issue = 'payment_unverified';
        }, db);
        if (!(error instanceof PaymentProviderError)) throw error;
    }
}

/** The route holds the billing lease. Only a conclusively failed renewal may be retired before cancellation. */
export async function schedulePostpaidCancellation(db: Db, user: User, owner: string, adapter?: PaymentProviderAdapter, now = new Date()) {
    const uncertain = () => new PaymentProviderError('uncertain', 'Check the current renewal before scheduling cancellation.');
    const ledger = user.billingAccount, state = ledger?.postpaidUsage, account = user.localBilling;
    if (!ledger || !state || !account?.terms.postpaid || account.source !== 'subscription' || !accountOwns(user, state)) throw uncertain();
    if (account.cancelAtPeriodEnd) return;
    const pending = state.pending;
    let retired: (PostpaidCharge & { payment: ExternalReference<'payment'> }) | undefined;
    if (pending?.kind === 'renewal') {
        if (!adapter || !pending.payment || !matchesPostpaidOwner(state, pending) || !samePostpaidCycle(state.cycle, pending.cycle)
            || outstandingPaymentReview(state) || (state.issue && state.issue !== 'payment_failed')) throw uncertain();
        assertProviderReference(adapter.scope, 'payment', pending.payment);
        const payment = await adapter.retrievePayment(pending.payment);
        if (!matchesPayment(pending, payment) || !matchesPrincipal(pending, payment) || !payment.postpaidChargeNoContinuation
            || (payment.status !== 'failed' && payment.status !== 'canceled') || payment.customerActionUrl || payment.reversals !== 'none') throw uncertain();
        retired = { ...pending, payment: pending.payment };
    }
    const saved = await users(db).updateOne({ ...billingFence(user, owner), localBilling: account,
        'billingAccount.revision': ledger.revision, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
    }, {
        $set: { 'localBilling.cancelAtPeriodEnd': true, [`${ledgerPath}.nextCheckAt`]: now, updatedAt: now,
            ...(retired ? { [`${ledgerPath}.failedAttempts.${ledgerKey(retired.operationId)}`]: retired } : {}) },
        $unset: { 'localBilling.scheduledStorageAddon': '', ...(retired ? { [`${ledgerPath}.pending`]: '', [`${ledgerPath}.issue`]: '' } : {}) },
        $inc: { 'billingAccount.revision': 1 },
    });
    if (!saved.matchedCount) throw new BillingBusyError();
}

/** One fresh attempt is permitted after the customer confirms the amount of a verified soft decline. */
export async function retryPostpaidCollection(db: Db, adapter: PaymentProviderAdapter, subject: string,
    failedOperationId: string, confirmedAmountMinor: number, now = new Date()) {
    const unavailable = () => new PaymentProviderError('unsupported', 'This extra usage payment cannot be retried yet.');
    if (!adapter.postpaid) throw unavailable();
    return withBillingLease(db, subject, async user => {
        const state = user.billingAccount?.postpaidUsage, failed = state?.pending;
        const settled = Object.values(state?.receipts ?? {}).find(receipt => receipt.retryOf === failedOperationId
            && receipt.amountMinor === confirmedAmountMinor);
        if (settled) return { operationId: settled.operationId, status: 'paid' as const };
        if (failed?.retryOf === failedOperationId && failed.amountMinor === confirmedAmountMinor) {
            return { operationId: failed.operationId, status: 'pending' as const };
        }
        if (!state || !failed?.payment || !failed.retryable || failed.retryOf || state.issue !== 'payment_failed' || outstandingPaymentReview(state)
            || failed.operationId !== failedOperationId || failed.amountMinor !== confirmedAmountMinor || !accountOwns(user, state)
            || state.closedAt || state.revokeRequested || user.disabled || user.softDelete?.isDeleted || user.billingRecovery?.purgingAt
            || hasBlockingBillingReview(user.billingReview)) throw unavailable();
        assertProviderReference(adapter.scope, 'payment', failed.payment);
        const payment = await adapter.retrievePayment(failed.payment);
        if (!matchesPayment(failed, payment) || !matchesPrincipal(failed, payment) || payment.status !== 'failed'
            || payment.reversals !== 'none' || !payment.postpaidRetryable || !payment.postpaidChargeNoContinuation || payment.customerActionUrl) throw unavailable();
        const nextCycle = failed.nextCycle;
        if (nextCycle && (user.localBilling?.cancelAtPeriodEnd || nextCycle.end <= now)) throw unavailable();
        const operationId = randomUUID();
        const claimed = await mutateBillingAccount(subject, (ledger, latest) => {
            const current = ledger.postpaidUsage;
            if (!current || !accountOwns(latest, current) || !matchesPostpaidOwner(current, state) || current.pending?.operationId !== failed.operationId
                || !current.pending.retryable || current.issue !== 'payment_failed' || outstandingPaymentReview(current)
                || !sameExternalReference(current.pending.payment, payment.payment)
                || latest.softDelete?.isDeleted || latest.disabled) return;
            (current.failedAttempts ??= {})[ledgerKey(failed.operationId)] = { ...failed, payment: payment.payment };
            const { payment: _oldPayment, retryable: _approved, ...intent } = failed;
            current.pending = { ...intent, operationId, retryOf: failed.operationId, startedAt: now };
            delete current.issue;
            defer(current, now);
            return current.pending;
        }, db);
        if (!claimed) throw unavailable();
        await submitCharge(db, adapter, subject, claimed, now).catch(() => undefined);
        return { operationId, status: 'pending' as const };
    });
}

function nextStorageCost(user: User, state: PostpaidUsage) {
    const contract = user.localBilling;
    if (state.usagePlan !== 'lifetime' || !contract || !usageEnabled(user, 'storage')) return 0;
    const retained = Math.max(committedStorageBytes(user), user.billingAccount?.postpaidStorageOpening?.bytes ?? 0);
    return quoteUsageQuantity(contract.tariffs.storage, storageMilliGiB(retained)).ceilingMicros;
}

async function sweepAccount(db: Db, adapter: PaymentProviderAdapter, subject: string, now: Date, allowNewCharges: boolean, erased: boolean) {
    await withBillingLease(db, subject, async user => {
        const state = user.billingAccount?.postpaidUsage;
        if (!state || state.nextCheckAt > now || state.closedAt || !erased && user.softDelete?.isDeleted || erased && await users(db).findOne({ _id: user._id })) return;
        if (state.pending) {
            const pending = state.pending;
            const conflict = state.paymentConflict?.operationId === pending.operationId;
            await mutateBillingAccount(subject, ledger => {
                const current = ledger.postpaidUsage;
                if (current?.pending?.operationId === pending.operationId) {
                    current.nextCheckAt = new Date(+now + (conflict ? 5 : 1) * RECHECK_MS);
                }
            }, db);
            if (conflict) return;
            return pollCharge(db, adapter, subject, pending, now);
        }

        if (!canWork(user, state, erased)) {
            await mutateBillingAccount(subject, ledger => {
                const current = ledger.postpaidUsage;
                if (current && !current.pending && current.nextCheckAt <= now) current.nextCheckAt = new Date(+now + 5 * RECHECK_MS);
            }, db);
            return;
        }

        const closing = closingAccount(user, state, now, erased);
        const action = (!closing || !awaitingAcceptedWork(user, state)) ? nextPostpaidCollection(state, now, closing, undefined, closing ? 0 : nextStorageCost(user, state)) : undefined;
        const postpaid = adapter.postpaid!;
        if (action?.kind === 'advance') {
            await mutateBillingAccount(subject, ledger => {
                const current = ledger.postpaidUsage;
                if (current && !current.pending && current.nextCheckAt <= now) defer(current, now);
            }, db);
            const authorization = await postpaid.retrieveAuthorization(state.authorization);
            if (authorization.status !== 'ready' || !authorization.hasPaymentMethod || !matchesPostpaidAuthorization(authorization, state)) {
                throw new Error('Dodo could not verify the postpaid payment method.');
            }
        }
        const operationId = randomUUID();
        const claimed = await mutateBillingAccount(subject, async (ledger, latest) => {
            const current = ledger.postpaidUsage;
            if (!current || !matchesPostpaidOwner(current, state) || !samePostpaidCycle(current.cycle, state.cycle) || !canWork(latest, current, erased)) return;
            const exiting = closingAccount(latest, current, now, erased);
            const next = (!exiting || !awaitingAcceptedWork(latest, current)) && nextPostpaidCollection(current, now, exiting,
                latest.localBilling && storageAddonForRenewal(latest.localBilling, current.cycle), exiting ? 0 : nextStorageCost(latest, current));
            if (!next && !exiting && current.cycle.end > now) {
                current.nextCheckAt = current.cycle.end;
                return;
            }
            defer(current, now);
            if (!next) return;
            if (next.kind === 'review') {
                current.issue = 'billing_cycle_unverified';
                return;
            }
            if (!exiting && current.cycle.end <= now && await awaitingDeliveredTranscription(db, latest, current)) return;
            if (next.kind === 'advance') {
                if (action?.kind === 'advance' && samePostpaidCycle(action.nextCycle, next.nextCycle)) applyCycle(latest, current, next.nextCycle);
                return;
            }
            if (next.kind === 'close') {
                current.revokeRequested = true;
                return { revoke: current.authorization } as const;
            }
            if (!allowNewCharges || current.revokeRequested) return;
            const { contractId, customer, offer, authorization, purchaseOperationId } = current;
            const pending: PostpaidCharge = { ...next, operationId, startedAt: now, contractId, customer, offer, authorization, purchaseOperationId };
            current.pending = pending;
            return { pending } as const;
        }, db);

        if (claimed?.pending) return submitCharge(db, adapter, subject, claimed.pending, now);
        if (claimed?.revoke) {
            await postpaid.revokeAuthorization(claimed.revoke);
            const closed = await mutateBillingAccount(subject, (ledger, latest) => {
                const current = ledger.postpaidUsage;
                if (!current || !current.revokeRequested || !canWork(latest, current, erased) || !matchesPostpaidOwner(current, state)
                    || !closingAccount(latest, current, now, erased) || awaitingAcceptedWork(latest, current)
                    || nextPostpaidCollection(current, now, true)?.kind !== 'close') return false;
                if (current.outstandingMicros) current.finalWriteOff = { micros: current.outstandingMicros, at: now };
                current.outstandingMicros = 0;
                current.closedAt = now;
                delete current.revokeRequested;
                if (!erased && latest.localBilling?.source === 'subscription' && latest.localBilling.cancelAtPeriodEnd) {
                    latest.localBilling.state = 'ended';
                }
                return true;
            }, db);
            if (closed && erased) await reopenLocalAccountCloseout(db, subject, now);
        }
    });
}

export async function sweepPostpaidCollections(db: Db, adapter: PaymentProviderAdapter, allowNewCharges: boolean, now = new Date(), erased = false) {
    const result = { checked: 0, failed: 0 };
    if (adapter.scope.provider !== 'dodo' || !adapter.postpaid) return result;
    const rows = await users(db, erased).find({ ...scopeFilter(adapter.scope), [`${ledgerPath}.closedAt`]: { $exists: false },
        // A deleted user's final charge belongs to the archive. Skipping them
        // only after limit() can keep returning the same full page forever.
        ...(!erased && { 'softDelete.isDeleted': { $ne: true } }),
        [`${ledgerPath}.nextCheckAt`]: { $lte: now },
        $or: [{ [`${ledgerPath}.pending`]: { $exists: true } }, { [`${ledgerPath}.issue`]: { $exists: false } }],
    }).sort({ [`${ledgerPath}.nextCheckAt`]: 1, _id: 1 }).limit(10).toArray();
    const deadline = Date.now() + 25_000;
    for (const user of rows) {
        if (Date.now() >= deadline) break;
        try {
            await sweepAccount(db, adapter, user.authSubject, now, allowNewCharges, erased);
            result.checked++;
        } catch { result.failed++; }
    }
    return result;
}
