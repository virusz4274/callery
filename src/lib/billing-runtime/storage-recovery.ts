import 'server-only';
import { createHash } from 'node:crypto';
import { ObjectId, type Db, type Filter } from 'mongodb';
import { MICROS_PER_CENT, storageMilliGiB } from '@/lib/billing/catalog';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers, sameExternalReference } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, localUsageWindow } from '@/lib/billing/local-usage';
import { postpaidUsageCovers, samePostpaidCycle } from '@/lib/billing/postpaid-usage';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { storageAllowance } from '@/lib/billing/storage-addon';
import { protectedHash, storageRecoveryPreview } from './storage-recovery-preview';
import { parseUsagePreferences, usageEnabled } from '@/lib/billing/usage-preferences';
import { quoteUsageQuantity } from '@/lib/billing/usage-tariff';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { recoveryDeadline, recoveryWarningDays } from './archive-recovery';
import { billingWorkerScopeKey } from './worker-connection';

/** Read only. An upload hold, a cached user peak or an opt-in cannot prove a charge. */
export function storageCoverage(user: User, scope: ProviderScope, now: Date) {
    const local = user.localBilling;
    const state = user.billingAccount?.postpaidUsage;
    if (!local?.terms.postpaid || !parseUsagePreferences(user.billingSettings?.usage) || !localServiceCovers(local, now)
        || user.planKey !== local.terms.planKey || (local.source === 'lifetime') !== (local.terms.planKey === 'lifetime')
        || billingWorkerScopeKey(local.offer) !== billingWorkerScopeKey(scope) || user.billingEntitlement?.source !== local.source
        || user.billingEntitlement.reference !== local.contractId || hasBlockingBillingReview(user.billingReview)
        || (local.customer && billingWorkerScopeKey(local.customer) !== billingWorkerScopeKey(scope))
        || (!state && local.source !== 'lifetime')) return;
    if (state && (state.usagePlan !== local.terms.planKey || !postpaidUsageCovers(state, now) || state.contractId !== local.contractId
        || !sameExternalReference(state.customer, local.customer) || !sameExternalReference(state.offer,
            local.source === 'lifetime' ? local.lifetimeUsageOffer : local.offer)
        || (local.source === 'subscription' && (!local.paidThrough || !samePostpaidCycle(local.paidThrough, state.cycle))))) return;
    const capacity = storageAllowance(local);
    const bytes = user.storageUsed;
    if (!Number.isSafeInteger(bytes) || bytes < 0) return;
    if (bytes <= capacity) return 'covered';

    const period = currentLocalUsagePeriod(user.billingAccount, local, now);
    const window = localUsageWindow(local, now);
    const price = (stock: number) => quoteUsageQuantity(local.tariffs.storage, storageMilliGiB(stock - capacity));
    if (state && period && window && period.contractId === local.contractId && period.id === window.id
        && +period.start === +window.start && +period.end === +window.end && period.allowance.storageBytes === capacity
        && period.storagePeakBytes >= bytes && period.storage.tariff.id === local.tariffs.storage.id) {
        const assessed = price(period.storagePeakBytes);
        if (period.storage.quantity === assessed.quantity && period.storage.settledExactAtoms === assessed.exactAtoms
            && period.storage.grossEarnedMicros === assessed.floorMicros) return 'covered';
    }
    if (!state || !usageEnabled(user, 'storage')) return 'uncovered';
    const limit = user.billingSettings.usage.monthlyLimitMinor;
    if (price(bytes).floorMicros > limit * MICROS_PER_CENT) return 'uncovered';
    // A funded opt-in can be waiting for the storage worker. Preserve any original clock.
    return 'pending';
}

/** Storage warnings never change entitlement, delete recordings, or initiate collection. */
export async function processStorageRecovery(db: Db, scope: ProviderScope, now = new Date(), limit = 50) {
    const users = db.collection<User>(Collections.USERS);
    const result = { started: 0, restored: 0, notified: 0, failed: 0 };
    const eligible: Filter<User> = {
        'localBilling.terms.postpaid': true, 'localBilling.state': 'active',
        'localBilling.offer.provider': scope.provider, 'localBilling.offer.merchantAccount': scope.merchantAccount,
        'localBilling.offer.environment': scope.environment,
        disabled: { $ne: true }, teamInvitationPending: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        billingRecovery: { $exists: false }, $or: [{ storageUsed: { $gt: 0 } }, { storageRecovery: { $exists: true } }],
    };
    const accounts = await users.find(eligible).sort({ storageRecoveryCheckedAt: 1, _id: 1 }).limit(limit).toArray();
    for (const user of accounts) {
        try {
            const contractId = user.localBilling!.contractId;
            const previous = user.storageRecovery;
            if (previous?.removingAt) {
                const pending = await db.collection(Collections.RECORDINGS).findOne({ authSubject: user.authSubject,
                    'apiDeletion.channel': 'storage-recovery' }, { projection: { _id: 1 } });
                if (!pending) await users.updateOne({ _id: user._id, storageRecovery: previous, billingLease: { $exists: false } },
                    { $unset: { 'storageRecovery.removingAt': '' } });
                await users.updateOne({ _id: user._id }, { $set: { storageRecoveryCheckedAt: now } });
                continue;
            }
            const current = previous?.contractId === contractId ? previous : undefined;
            const coverage = storageCoverage(user, scope, now);
            const next: User['storageRecovery'] = coverage === 'covered' ? undefined : coverage === 'uncovered'
                ? current ?? { contractId, startedAt: now, purgeAt: recoveryDeadline(now), warnings: [] as number[] }
                : previous;
            const fence: Filter<User> = {
                ...eligible, _id: user._id, localBilling: user.localBilling, billingSettings: user.billingSettings,
                billingEntitlement: user.billingEntitlement ?? { $exists: false }, billingReview: user.billingReview ?? { $exists: false },
                storageUsed: user.storageUsed, 'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
            };
            const saved = await users.updateOne({ ...fence, storageRecovery: previous ?? { $exists: false },
                storageRecoveryCheckedAt: user.storageRecoveryCheckedAt ?? { $exists: false } }, {
                $set: { storageRecoveryCheckedAt: now, ...(next && next !== previous ? { storageRecovery: next } : {}) },
                ...(previous && !next ? { $unset: { storageRecovery: '' } } : {}),
            });
            if (!saved.matchedCount) continue;
            if (previous && !next) result.restored++;
            if (!coverage || !next || next.contractId !== contractId) continue;
            if (next !== previous) result.started++;
            const noticeFence = { ...fence, 'storageRecovery.contractId': contractId, 'storageRecovery.startedAt': next.startedAt,
                'storageRecovery.pinned': next.pinned ?? { $exists: false }, 'storageRecovery.removingAt': { $exists: false } };
            for (const day of recoveryWarningDays(next.startedAt, now)) {
                if (next.warnings.includes(day) && (day !== 29 || next.finalWarningAt && next.purgeAt > now)) continue;
                const preview = day === 29 && coverage === 'uncovered'
                    ? await storageRecoveryPreview(db, { ...user, storageRecovery: next }) : undefined;
                const hash = preview && protectedHash(preview);
                if (day === 29 && (!preview || (next.protectedHash === hash && next.finalWarningAt
                    && preview.files.every(file => Date.parse(file.createdAt) <= +next.finalWarningAt!)))) continue;
                if (!await users.findOne(noticeFence, { projection: { _id: 1 } })) break;
                const key = ['storage', billingWorkerScopeKey(scope), user._id, contractId, next.startedAt, day, hash, next.finalWarningAt];
                const id = new ObjectId(createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24));
                const purgeAt = day === 29 ? new Date(Math.max(+next.purgeAt, +now + 86400_000)) : next.purgeAt;
                const deadline = purgeAt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
                const notice = await db.collection(Collections.NOTIFICATIONS).updateOne({ _id: id }, { $setOnInsert: {
                    userId: user._id, type: 'warning', title: 'Some recordings need storage coverage',
                    message: `Review which recordings to keep, download your files or restore coverage by ${deadline}. After the deadline we will remove uncovered recordings, keeping your choices first and then the newest files that fit.`,
                    link: '/settings?tab=billing', isRead: false, createdAt: now,
                } }, { upsert: true });
                if (notice.upsertedCount) result.notified++;
                await users.updateOne(noticeFence, { $addToSet: { 'storageRecovery.warnings': day },
                    ...(hash ? { $set: { 'storageRecovery.finalWarningAt': now, 'storageRecovery.purgeAt': purgeAt,
                        'storageRecovery.protectedHash': hash } } : {}) });
            }
        } catch {
            result.failed++;
        }
    }
    return result;
}
