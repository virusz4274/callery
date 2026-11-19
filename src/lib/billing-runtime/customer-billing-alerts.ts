import 'server-only';
import { createHash } from 'node:crypto';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { automaticTopupDefaults, demandAuthorized, validAutomaticTopupLimits } from '@/lib/billing/automatic-topup';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { localServiceCovers } from '@/lib/billing/local-account';
import { localUsageWindow } from '@/lib/billing/local-usage';
import { walletBalance } from '@/lib/billing/retail-wallet';
import type { Notification, User } from '@/lib/db/types';
import { logger } from '@/lib/logger';
import { Collections } from '@/lib/mongodb';
import { withTeamAccessLock } from '@/lib/team-policy';

export const CUSTOMER_BILLING_ALERTS = 'billing_customer_alerts';

type Context =
    | { kind: 'automatic_credit_added'; principalMinor: number }
    | { kind: 'automatic_payment_failed' }
    | { kind: 'automatic_action_required'; operationId: string }
    | { kind: 'automatic_payment_method'; enrollmentId?: string }
    | { kind: 'automatic_limit'; contractId: string; window: string; demandId?: string }
    | { kind: 'low_balance'; contractId: string; windowId: string }
    | { kind: 'renewal_unpaid'; contractId: string; paidThrough: Date }
    | { kind: 'migration_authorized' | 'migration_expired' | 'migration_complete'; authorizationId: string };
type Alert = {
    _id: ObjectId;
    userId: ObjectId;
    authSubject: string;
    context: Context;
    observedAt: Date;
    state: 'pending' | 'delivered' | 'suppressed';
    resolvedAt?: Date;
};
type AlertOwner = Pick<User, '_id' | 'authSubject' | 'disabled' | 'softDelete' | 'teamInvitationPending'>;
type AlertUser = User & { billingAlertsCheckedAt?: Date };
const users = (db: Db) => db.collection<AlertUser>(Collections.USERS);
const alerts = (db: Db) => db.collection<Alert>(CUSTOMER_BILLING_ALERTS);
const intervalMs = 5 * 60_000;
const link = '/settings?tab=billing';
const eligible = { disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true } } as const;

function active(owner: AlertOwner) {
    return !owner.disabled && !owner.softDelete?.isDeleted && !owner.teamInvitationPending;
}

/** The proof's identity is hashed once. No payment IDs or hosted links reach notification history. */
export async function queueLocalBillingAlert(db: Db, owner: AlertOwner, evidenceKey: string, context: Context, observedAt = new Date()) {
    if (!active(owner)) return;
    const _id = new ObjectId(createHash('sha256')
        .update(JSON.stringify(['callery:local-billing-alert:v1', owner._id.toString(), owner.authSubject, context.kind, evidenceKey]))
        .digest('hex').slice(0, 24));
    try {
        const saved = await alerts(db).updateOne({ _id }, { $setOnInsert: {
            userId: owner._id, authSubject: owner.authSubject, context, observedAt, state: 'pending',
        } }, { upsert: true });
        if (!saved.upsertedCount) return;
    } catch (error) {
        if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
        return;
    }
    // An erasure can remove its queue while a payment worker is still writing historical evidence.
    const exists = await users(db).findOne({ _id: owner._id, authSubject: owner.authSubject, 'softDelete.isDeleted': { $ne: true } }, { projection: { _id: 1 } });
    if (!exists) await alerts(db).deleteOne({ _id, userId: owner._id });
}

/** A notification failure must not turn already confirmed collection into a payment error. */
export async function queueAutomaticPaymentAlert(db: Db, owner: AlertOwner, operationId: string,
    context: Extract<Context, { kind: 'automatic_credit_added' | 'automatic_payment_failed' | 'automatic_action_required' }>) {
    try {
        await queueLocalBillingAlert(db, owner, operationId, context);
        return true;
    } catch {
        logger.warn('Automatic payment notification could not be queued. Reconciliation will retry.');
        return false;
    }
}

function canUseWallet(user: User, now: Date) {
    return Boolean(user.localBilling && localServiceCovers(user.localBilling, now) && user.billingSettings.allowOverage
        && !user.billingRecovery?.purgingAt && !user.billingAccount?.walletRefund
        && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount));
}

function balance(user: User) {
    return user.billingAccount ? walletBalance(user.billingAccount) : { availableMicros: 0, fundedMicros: 0 };
}

function lowBalanceWindow(user: User, now: Date) {
    const { localBilling: account, localAutomaticTopup: auto } = user;
    if (!account || !canUseWallet(user, now)) return;
    const wallet = balance(user);
    // Included service with an unused wallet does not need a funding reminder.
    if (auto?.charge || auto?.enrollment || (!auto?.enabled && !wallet.fundedMicros)) return;
    const thresholdMinor = auto && validAutomaticTopupLimits(auto) ? auto.thresholdMinor : automaticTopupDefaults.thresholdMinor;
    if (wallet.availableMicros <= thresholdMinor * 10_000) return localUsageWindow(account, now)?.id;
}

/** Scope the alert to the spend window that actually prevents fulfilling a threshold or checked usage need. */
function limitedWindow(user: User, now: Date, shortage?: number, demandId?: string) {
    const auto = user.localAutomaticTopup;
    if (!auto?.enabled || !auto.authorization || auto.charge || auto.enrollment || auto.issue || !validAutomaticTopupLimits(auto)
        || !canUseWallet(user, now)) return;
    const { availableMicros } = balance(user);
    if (demandId && (!auto.demand || auto.demand.operationId !== demandId || !demandAuthorized(auto, auto.demand) || auto.demand.expiresAt <= now)) return;
    if (!demandId && (auto.demand || availableMicros > auto.thresholdMinor * 10_000)) return;
    const need = demandId ? shortage ?? auto.demand!.requiredAvailableMicros - availableMicros : auto.amountMinor * 10_000;
    if (need <= 0) return;
    const principal = Math.ceil(need / (auto.amountMinor * 10_000)) * auto.amountMinor;
    const day = now.toISOString().slice(0, 10), month = day.slice(0, 7);
    const daily = auto.daily?.period === day ? auto.daily.amountMinor : 0;
    const monthly = auto.monthly?.period === month ? auto.monthly.amountMinor : 0;
    if (monthly + principal > auto.monthlyCapMinor) return month;
    if (daily + principal > auto.dailyCapMinor) return day;
}

export async function queueAutomaticTopupLimitAlert(db: Db, owner: User, now: Date, shortage?: number) {
    const contractId = owner.localBilling?.contractId, demandId = owner.localAutomaticTopup?.demand?.operationId;
    const window = limitedWindow(owner, now, shortage, demandId);
    if (contractId && window) {
        await queueLocalBillingAlert(db, owner, `${contractId}:${window}`, {
            kind: 'automatic_limit', contractId, window, ...(demandId ? { demandId } : {}),
        }, now);
    }
}

function migrationKind(migration: User['billingMigration'], now: Date) {
    if (migration?.state === 'applied') return 'migration_complete';
    if (migration?.state === 'authorized') return migration.checkoutUntil > now ? 'migration_authorized' : 'migration_expired';
}

async function queueSnapshotAlerts(db: Db, user: User, now: Date) {
    const windowId = lowBalanceWindow(user, now), contractId = user.localBilling?.contractId;
    if (windowId && contractId) await queueLocalBillingAlert(db, user, windowId, { kind: 'low_balance', contractId, windowId }, now);
    const migration = user.billingMigration, kind = migrationKind(migration, now);
    if (!migration || !kind) return;
    const observedAt = migration.state === 'applied' ? migration.appliedAt : kind === 'migration_expired' ? migration.checkoutUntil : migration.authorizedAt;
    await queueLocalBillingAlert(db, user, migration.authorizationId, { kind, authorizationId: migration.authorizationId }, observedAt);
}

function currentContext(user: User, context: Context, now: Date) {
    switch (context.kind) {
    case 'automatic_credit_added':
    case 'automatic_payment_failed':
        return true; // Confirmed events describe what happened at the time of the attempt.
    case 'automatic_action_required':
        return Boolean(user.localAutomaticTopup?.enabled && user.localAutomaticTopup.charge?.operationId === context.operationId);
    case 'automatic_payment_method':
        return Boolean(user.localAutomaticTopup?.enabled && user.localAutomaticTopup.issue === 'payment_method'
            && user.localAutomaticTopup.authorizedEnrollmentId === context.enrollmentId);
    case 'automatic_limit':
        return user.localBilling?.contractId === context.contractId && limitedWindow(user, now, undefined, context.demandId) === context.window;
    case 'low_balance':
        return user.localBilling?.contractId === context.contractId && lowBalanceWindow(user, now) === context.windowId;
    case 'renewal_unpaid':
        return user.localBilling?.contractId === context.contractId && user.localBilling.state === 'active'
            && !user.localBilling.cancelAtPeriodEnd && !user.localBilling.lifetimeConversion
            && user.localBilling.paidThrough?.end.valueOf() === context.paidThrough.valueOf() && context.paidThrough <= now;
    default:
        return user.billingMigration?.authorizationId === context.authorizationId && migrationKind(user.billingMigration, now) === context.kind;
    }
}

function message(context: Context): Pick<Notification, 'type' | 'title' | 'message'> {
    switch (context.kind) {
    case 'automatic_credit_added': {
        const credit = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(context.principalMinor / 100);
        return { type: 'success', title: 'Usage credit added', message: `An automatic purchase added ${credit} to your usage wallet.` };
    }
    case 'automatic_payment_failed':
        return { type: 'warning', title: 'Automatic usage payment failed', message: 'This payment added no credit. Review your payment settings in Billing & Plans.' };
    case 'automatic_action_required':
        return { type: 'warning', title: 'Usage payment needs verification', message: 'Your payment provider requested additional verification. Check the current payment status in Billing & Plans.' };
    case 'automatic_payment_method':
        return { type: 'warning', title: 'Check your automatic payment method', message: 'Review your payment method before the next automatic usage purchase.' };
    case 'automatic_limit':
        return { type: 'warning', title: 'Automatic purchase limit reached', message: 'The current usage need exceeds your automatic purchase limit. Review your limits and funding options.' };
    case 'low_balance':
        return { type: 'info', title: 'Your usage credit is low', message: 'Check your prepaid balance and funding options in Billing & Plans.' };
    case 'renewal_unpaid':
        return { type: 'warning', title: 'Your renewal needs attention', message: 'Your previous paid period ended and the renewal payment remains outstanding. Review your subscription in Billing & Plans.' };
    case 'migration_authorized':
        return { type: 'info', title: 'Billing transfer approved', message: 'Review the current checkout steps and deadline in Billing & Plans.' };
    case 'migration_expired':
        return { type: 'warning', title: 'Billing transfer checkout window ended', message: 'Check Billing & Plans for a checkout you already started or contact support about the transfer.' };
    case 'migration_complete':
        return { type: 'success', title: 'Billing transfer complete', message: 'Your new billing setup and carried-forward payment history are available in Billing & Plans.' };
    }
}

export async function processLocalBillingNotifications(db: Db, now = new Date(), limit = 25) {
    const result = { checked: 0, delivered: 0, suppressed: 0, failed: 0 };
    const batch = Math.max(1, Math.min(100, Math.floor(limit)));
    const due = { $or: [{ billingAlertsCheckedAt: { $exists: false } }, { billingAlertsCheckedAt: { $lte: new Date(+now - intervalMs) } }] };
    const candidates = await users(db).find({ ...eligible,
        $or: [{ localBilling: { $exists: true } }, { billingMigration: { $exists: true } }],
        $and: [due],
    }).sort({ billingAlertsCheckedAt: 1, _id: 1 }).limit(batch).toArray();
    for (const user of candidates) {
        result.checked++;
        try {
            const claimed = await users(db).updateOne({ _id: user._id, ...eligible, ...due }, { $set: { billingAlertsCheckedAt: now } });
            if (claimed.matchedCount) await queueSnapshotAlerts(db, user, now);
        } catch { result.failed++; }
    }

    const queued = await alerts(db).find({ state: 'pending' }).sort({ observedAt: 1, _id: 1 }).limit(batch).toArray();
    if (!queued.length) return result;
    // Account erasure uses the same lock. Only local reads and short writes run under it.
    await withTeamAccessLock(async () => {
        const notifications = db.collection<Notification>(Collections.NOTIFICATIONS);
        for (const alert of queued) {
            try {
                if (!await alerts(db).findOne({ _id: alert._id, state: 'pending' }, { projection: { _id: 1 } })) continue;
                const owner = await users(db).findOne({ _id: alert.userId, authSubject: alert.authSubject, ...eligible });
                if (owner && currentContext(owner, alert.context, now)) {
                    await notifications.updateOne({ _id: alert._id }, { $setOnInsert: {
                        ...message(alert.context), userId: alert.userId, isRead: false, link, createdAt: alert.observedAt,
                    } }, { upsert: true });
                    const fresh = await users(db).findOne({ _id: alert.userId, authSubject: alert.authSubject, ...eligible }, { projection: { _id: 1 } });
                    if (!fresh) await notifications.deleteOne({ _id: alert._id, userId: alert.userId });
                    await alerts(db).updateOne({ _id: alert._id, state: 'pending' },
                        { $set: { state: fresh ? 'delivered' : 'suppressed', resolvedAt: now } });
                    result[fresh ? 'delivered' : 'suppressed']++;
                } else {
                    // A snapshot can become stale before delivery, then true again in this window.
                    // Preserve delivery dedupe while letting a later verified observation enqueue again.
                    await alerts(db).deleteOne({ _id: alert._id, state: 'pending' });
                    result.suppressed++;
                }
            } catch { result.failed++; }
        }
    }, db);
    return result;
}
