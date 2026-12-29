import 'server-only';
import { initialBillingSettings } from '@/lib/billing/usage-preferences';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { hasUnresolvedProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { BillingBusyError, withBillingLease } from './account-lock';

export interface FinancialSettlement {
    _id: string;
    state: 'pending' | 'review' | 'settled';
    createdAt: Date;
    updatedAt: Date;
    nextCheckAt?: Date;
    settledAt?: Date;
    lastError?: string;
    revision: number;
    localCloseout?: { ledgerRevision: number };
}

const settlements = (db: Db) => db.collection<FinancialSettlement>('billing_settlements');
const intervalMs = 5 * 60_000;
const reviewIntervalMs = 60 * 60_000;

/** Reopen local closeout before applying newly observed financial evidence to an erased account. */
export async function reopenLocalAccountCloseout(db: Db, subject: string, now = new Date()) {
    await settlements(db).updateOne({ _id: subject }, {
        $setOnInsert: { createdAt: now },
        $set: { state: 'pending', updatedAt: now, nextCheckAt: now },
        $unset: { localCloseout: '', settledAt: '', lastError: '' },
        $inc: { revision: 1 },
    }, { upsert: true });
}

/** Retain only the state needed to finish account settlement after erasure. */
export function financialAccountSnapshot(user: User): Partial<User> & Pick<User, '_id' | 'authSubject'> {
    const keys = ['authSubject', 'planKey', 'billingEntitlement', 'billingReview', 'billingAccount',
        'localBilling', 'transcriptionUsed', 'transcriptionAllocation', 'storageUsed', 'storageAllocation', 'storagePeakUsed', 'storagePeakPeriodEnd',
    ] as const;
    const snapshot: Record<string, unknown> = Object.fromEntries(keys.filter(key => user[key] !== undefined).map(key => [key, user[key]]));
    if (user.localBilling?.lifetimeUsageCheckout) {
        const { url: _url, ...lifetimeUsageCheckout } = user.localBilling.lifetimeUsageCheckout;
        snapshot.localBilling = { ...user.localBilling, lifetimeUsageCheckout };
    }
    if (user.billingAccount?.postpaidUsage) {
        const postpaidUsage = { ...user.billingAccount.postpaidUsage, nextCheckAt: new Date() };
        snapshot.billingAccount = { ...user.billingAccount, postpaidUsage };
    }
    return { ...snapshot, _id: user._id, authSubject: user.authSubject, disabled: true, billingSettings: initialBillingSettings() };
}

export async function retainFinancialSettlement(user: User, db: Db): Promise<void> {
    const snapshot = financialAccountSnapshot(user);
    const { _id, ...fields } = snapshot;
    await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).updateOne({ _id }, {
        $set: fields,
        ...(!snapshot.billingReview ? { $unset: { billingReview: '' } } : {}),
    }, { upsert: true });
    await reopenLocalAccountCloseout(db, user.authSubject);
}

type CloseoutStatus = { state: 'pending' | 'review'; reason: string }
    | { state: 'settled'; localCloseout: NonNullable<FinancialSettlement['localCloseout']> };

async function inspectCloseout(db: Db, account: User): Promise<CloseoutStatus> {
    const local = account.localBilling, ledger = account.billingAccount;
    if (Object.keys(local?.reversalReviews ?? {}).length || hasBlockingBillingReview(account.billingReview)) {
        return { state: 'review', reason: 'outstanding_payment_review' };
    }
    if (await hasUnresolvedProviderPurchase(db, account.authSubject)) return { state: 'pending', reason: 'checkout_unresolved' };
    if (local?.lifetimeUsageCheckout) return { state: 'pending', reason: 'lifetime_usage_setup_unresolved' };
    const postpaid = ledger?.postpaidUsage;
    if (local?.source === 'subscription' && !postpaid) return { state: 'review', reason: 'postpaid_settlement_missing' };
    if (postpaid) {
        if (postpaid.issue) return { state: 'review', reason: postpaid.issue };
        if (!postpaid.closedAt || postpaid.pending || postpaid.outstandingMicros || postpaid.reservedMicros) {
            return { state: 'pending', reason: 'postpaid_settlement_unresolved' };
        }
    }
    if (Object.values(ledger?.includedAudio ?? {}).some(item => !item.releasedAt)
        || Object.values(ledger?.localUsage?.audio ?? {}).some(item => item.state === 'reserved')
        || Object.keys(ledger?.localUsage?.uploads ?? {}).length) {
        return { state: 'pending', reason: 'accepted_work_unresolved' };
    }
    return { state: 'settled', localCloseout: { ledgerRevision: ledger?.revision ?? 0 } };
}

/** Archive the final status without changing the balance or losing references needed by future reversals. */
export async function processLocalAccountCloseouts(db: Db, now = new Date(), limit = 12) {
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
                if (saved.matchedCount) result[status.state]++;
            };
            if (!archived) await update({ state: 'review', reason: 'financial_snapshot_missing' });
            else await withBillingLease(db, row._id, async (account) => {
                // An active user cannot be settled, even if erasure was retried between the first read and the lease.
                if (await db.collection<User>(Collections.USERS).findOne({ authSubject: row._id }, { projection: { _id: 1 } })) return;
                await update(await inspectCloseout(db, account));
            });
        } catch (error) {
            if (error instanceof BillingBusyError) continue;
            result.failed++;
            await rows.updateOne(fence, { $set: { nextCheckAt: new Date(+now + intervalMs), updatedAt: now }, $inc: { revision: 1 } });
        }
    }
    return result;
}
