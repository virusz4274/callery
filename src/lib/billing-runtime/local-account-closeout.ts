import 'server-only';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { hasUnresolvedProviderPurchase } from '@/lib/billing/purchases';
import { assertWalletAmount } from '@/lib/billing/retail-wallet';
import { immediateUpgradeInProgress } from '@/lib/billing/immediate-upgrade-state';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { BillingBusyError, withBillingLease } from './account-lock';
import { localContractClosureState } from './contract-closures';
import { matchesLifetimeConversionCapture } from './lifetime-conversion';
import { closedSubscriptionReview, isFullyRefundedPayment } from './subscription-closure-proof';
import { adapterForWorkerScope, type BillingWorkerAdapters } from './worker-connection';
import { METERED_USAGE_EVENTS } from './metered-usage-events';

export interface FinancialSettlement {
    _id: string;
    state: 'pending' | 'scheduled' | 'review' | 'settled';
    createdAt: Date;
    updatedAt: Date;
    nextCheckAt?: Date;
    settledAt?: Date;
    lastError?: string;
    revision: number;
    localCloseout?: { ledgerRevision: number; fundedMicros: number; spentMicros: number };
}

const settlements = (db: Db) => db.collection<FinancialSettlement>('billing_settlements');
const intervalMs = 5 * 60_000;
const reviewIntervalMs = 60 * 60_000;

/** Reopen local closeout before applying newly observed financial evidence to an erased account. */
export async function reopenLocalAccountCloseout(db: Db, subject: string, now = new Date(), reason?: 'automatic_payment_after_closure' | 'renewal_payment_after_closure') {
    await settlements(db).updateOne({ _id: subject }, {
        $setOnInsert: { createdAt: now },
        $set: { state: reason ? 'review' : 'pending', updatedAt: now, nextCheckAt: now, ...(reason ? { lastError: reason } : {}) },
        $unset: { localCloseout: '', settledAt: '', ...(!reason ? { lastError: '' } : {}) },
        $inc: { revision: 1 },
    }, { upsert: true });
}

/** Retain only the state needed to finish account settlement after erasure. */
export function financialAccountSnapshot(user: User): Partial<User> & Pick<User, '_id' | 'authSubject'> {
    const keys = ['authSubject', 'planKey', 'billingEntitlement', 'billingReview', 'billingAccount',
        'localBilling', 'transcriptionUsed', 'transcriptionAllocation', 'storageUsed', 'storageAllocation', 'storagePeakUsed', 'storagePeakPeriodEnd',
        'billingImmediateUpgrade'] as const;
    const snapshot: Record<string, unknown> = Object.fromEntries(keys.filter(key => user[key] !== undefined).map(key => [key, user[key]]));
    const automatic = user.localAutomaticTopup;
    if (automatic) {
        const { demand: _demand, enrollment, ...settings } = automatic;
        snapshot.localAutomaticTopup = { ...settings, enabled: false, ...(enrollment ? { enrollment: {
            operationId: enrollment.operationId, offer: enrollment.offer, startedAt: enrollment.startedAt,
            ...(enrollment.checkout ? { checkout: enrollment.checkout } : {}),
        } } : {}) };
    }
    if (user.billingImmediateUpgrade) {
        const { url: _url, ...upgrade } = user.billingImmediateUpgrade;
        snapshot.billingImmediateUpgrade = upgrade;
    }
    if (user.localBilling?.lifetimeUsageCheckout) {
        const { url: _url, ...lifetimeUsageCheckout } = user.localBilling.lifetimeUsageCheckout;
        snapshot.localBilling = { ...user.localBilling, lifetimeUsageCheckout };
    }
    if (user.billingAccount?.postpaidUsage) {
        const postpaidUsage = { ...user.billingAccount.postpaidUsage, nextCheckAt: new Date() };
        snapshot.billingAccount = { ...user.billingAccount, postpaidUsage };
    }
    return { ...snapshot, _id: user._id, authSubject: user.authSubject, disabled: true, billingSettings: { allowOverage: false } };
}

export async function retainFinancialSettlement(user: User, db: Db): Promise<void> {
    const charge = user.localAutomaticTopup?.closedAccountCharge;
    const snapshot = financialAccountSnapshot(user);
    const { _id, ...fields } = snapshot;
    await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).updateOne({ _id }, {
        $set: fields,
        $unset: Object.fromEntries((['billingReview', 'localAutomaticTopup', 'billingImmediateUpgrade'] as const)
            .filter(key => snapshot[key] === undefined).map(key => [key, ''])),
    }, { upsert: true });
    await reopenLocalAccountCloseout(db, user.authSubject, new Date(),
        charge && !charge.confirmedRefund ? 'automatic_payment_after_closure' : undefined);
}

type CloseoutStatus = { state: 'pending' | 'scheduled' | 'review'; reason: string }
    | { state: 'settled'; localCloseout: NonNullable<FinancialSettlement['localCloseout']> };

async function inspectCloseout(db: Db, account: User, now: Date, adapters?: BillingWorkerAdapters): Promise<CloseoutStatus> {
    const local = account.localBilling, ledger = account.billingAccount, automatic = account.localAutomaticTopup;
    if (immediateUpgradeInProgress(account.billingImmediateUpgrade)) return { state: 'review', reason: 'immediate_upgrade_unresolved' };
    if (automatic?.closedAccountCharge && !automatic.closedAccountCharge.confirmedRefund) return { state: 'review', reason: 'automatic_payment_after_closure' };
    if (Object.keys(local?.reversalReviews ?? {}).length || hasBlockingBillingReview(account.billingReview)) {
        return { state: 'review', reason: 'outstanding_payment_review' };
    }
    if (await hasUnresolvedProviderPurchase(db, account.authSubject)) return { state: 'pending', reason: 'checkout_unresolved' };
    if (local?.lifetimeUsageCheckout) return { state: 'pending', reason: 'lifetime_usage_setup_unresolved' };
    const postpaid = ledger?.postpaidUsage;
    if (postpaid) {
        if (postpaid.issue) return { state: 'review', reason: postpaid.issue };
        if (!postpaid.closedAt || postpaid.pending || postpaid.outstandingMicros || postpaid.reservedMicros) {
            return { state: 'pending', reason: 'postpaid_settlement_unresolved' };
        }
    }
    if (local?.lifetimeUsage) {
        const state = await localContractClosureState(db, local.lifetimeUsage.subscription, local.customer);
        if (state !== 'ended') return { state: state === 'scheduled' ? 'scheduled' : 'pending', reason: 'lifetime_usage_not_ended' };
    }
    if (ledger?.meteredUsagePendingAt) return { state: 'pending', reason: 'metered_usage_pending' };
    if (local?.terms.usageMeters) {
        const usage = await db.collection(METERED_USAGE_EVENTS).findOne({
            'event.subject': account.authSubject, state: { $in: ['pending', 'delivering', 'needs_review'] },
        }, { projection: { state: 1 } });
        if (usage) return usage.state === 'needs_review'
            ? { state: 'review', reason: 'metered_usage_unverified' } : { state: 'pending', reason: 'metered_usage_pending' };
    }
    const conversion = local?.lifetimeConversion;
    if (local && conversion && conversion.state !== 'applied') {
        const adapter = adapterForWorkerScope(conversion.payment, adapters);
        if (!adapter) return { state: 'review', reason: 'lifetime_conversion_payment_unresolved' };
        const capture = await adapter.retrievePayment(conversion.payment);
        if (!matchesLifetimeConversionCapture(capture, local) || !isFullyRefundedPayment(capture)) {
            return { state: 'review', reason: 'lifetime_conversion_payment_unresolved' };
        }
    }
    if (automatic?.enabled || automatic?.authorization || automatic?.enrollment || automatic?.charge) {
        return { state: 'pending', reason: 'automatic_funding_unresolved' };
    }
    if (local?.subscription) {
        const state = await localContractClosureState(db, local.subscription, local.customer);
        if (state !== 'ended') return { state: state === 'scheduled' ? 'scheduled' : 'pending', reason: 'contract_not_ended' };
        if (local.paidThrough && local.paidThrough.end > now) return { state: 'scheduled', reason: 'paid_period_open' };
    }
    if (local?.renewalRecovery && ['submitting', 'submitted'].includes(local.renewalRecovery.state)
        || local?.planChange && ['submitting', 'canceling', 'needs_review'].includes(local.planChange.state)) {
        return { state: 'review', reason: 'subscription_change_unresolved' };
    }
    if (ledger?.walletRefund || Object.values(ledger?.includedAudio ?? {}).some(item => !item.releasedAt)
        || Object.values(ledger?.localUsage?.audio ?? {}).some(item => item.state === 'reserved')
        || Object.keys(ledger?.localUsage?.uploads ?? {}).length) {
        return { state: 'pending', reason: 'accepted_work_or_refund_unresolved' };
    }
    const fundedMicros = assertWalletAmount(ledger?.prepaidFundedMicros ?? 0);
    const spentMicros = assertWalletAmount(ledger?.prepaidSpentMicros ?? 0);
    const reservedMicros = assertWalletAmount(ledger?.prepaidReservedMicros ?? 0);
    if (reservedMicros || fundedMicros < spentMicros) return { state: 'review', reason: 'wallet_ledger_unresolved' };
    if (fundedMicros > spentMicros) return { state: 'review', reason: 'unused_wallet_principal' };
    if (local?.subscription) {
        const adapter = adapterForWorkerScope(local.subscription, adapters);
        const unresolved = adapter ? await closedSubscriptionReview(adapter, local, now, { allowRefundedLateRenewal: true }) : 'renewal_history_unverified';
        if (unresolved) return { state: 'review', reason: unresolved };
    }
    return { state: 'settled', localCloseout: { ledgerRevision: ledger?.revision ?? 0, fundedMicros, spentMicros } };
}

/** Archive the final status without changing the balance or losing references needed by future reversals. */
export async function processLocalAccountCloseouts(db: Db, now = new Date(), limit = 12, adapters?: BillingWorkerAdapters) {
    const rows = settlements(db);
    const result = { settled: 0, pending: 0, review: 0, failed: 0 };
    const due = await rows.find({ state: { $ne: 'settled' }, $or: [
        { nextCheckAt: { $exists: false } }, { nextCheckAt: { $lte: now } },
    ] }).sort({ nextCheckAt: 1, _id: 1 }).limit(limit).toArray();
    const started = Date.now();
    for (const row of due) {
        if (Date.now() - started > 30_000) break;
        const fence = { _id: row._id, revision: row.revision };
        try {
            if (await db.collection<User>(Collections.USERS).findOne({ authSubject: row._id }, { projection: { _id: 1 } })) {
                await rows.updateOne(fence, { $set: { nextCheckAt: new Date(+now + intervalMs), updatedAt: now }, $inc: { revision: 1 } });
                continue;
            }
            const archived = await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: row._id }, { projection: { _id: 1 } });
            const update = async (status: CloseoutStatus) => {
                const saved = status.state === 'settled'
                    ? await rows.updateOne(fence, {
                        $set: { ...status, updatedAt: now, settledAt: now }, $unset: { nextCheckAt: '', lastError: '' }, $inc: { revision: 1 },
                    }) : await rows.updateOne(fence, {
                        $set: { state: status.state, lastError: status.reason, updatedAt: now,
                            nextCheckAt: new Date(+now + (status.state === 'pending' ? intervalMs : reviewIntervalMs)) },
                        $unset: { settledAt: '', localCloseout: '' }, $inc: { revision: 1 },
                    });
                if (saved.matchedCount) result[status.state === 'scheduled' ? 'pending' : status.state]++;
            };
            if (!archived) await update({ state: 'review', reason: 'financial_snapshot_missing' });
            else await withBillingLease(db, row._id, async (account) => {
                // An active user cannot be settled, even if erasure was retried between the first read and the lease.
                if (await db.collection<User>(Collections.USERS).findOne({ authSubject: row._id }, { projection: { _id: 1 } })) return;
                await update(await inspectCloseout(db, account, now, adapters));
            });
        } catch (error) {
            if (error instanceof BillingBusyError) continue;
            result.failed++;
            await rows.updateOne(fence, { $set: { nextCheckAt: new Date(+now + intervalMs), updatedAt: now }, $inc: { revision: 1 } });
        }
    }
    return result;
}
