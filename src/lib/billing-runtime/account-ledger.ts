import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ObjectId, type AnyBulkWriteOperation, type Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { assertBillingQuantity } from '@/lib/billing/amounts';
import type { LocalUsage } from '@/lib/billing/local-usage';
import type { ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { billingFence, BillingBusyError } from './account-lock';

export interface IncludedAudioReservation {
    id: string;
    consumedSeconds: number;
    allowanceSeconds: number;
    executionPolicy: ExecutionPolicySnapshot;
    acceptedAt: Date;
    releasedAt?: Date;
}

export interface UsageSettlement {
    id: string;
    consumedSeconds: number;
    includedSeconds: number;
    chargedMicros: number;
    acceptedAt: Date;
    periodId: string;
    exactChargeAtoms?: string;
    localContractId?: string;
}

export interface BillingAccount {
    version: 2;
    revision: number;
    receipts: Record<string, UsageSettlement>;
    includedAudio?: Record<string, IncludedAudioReservation>;
    cancelledAudioAdmissions?: Record<string, Date>;
    localUsage?: LocalUsage;
    postpaidUsage?: import('@/lib/billing/postpaid-usage').PostpaidUsage;
    postpaidStorageOpening?: { start: Date; bytes: number };
    apiRecordingDeletions?: Record<string, Date>;
}

export const ledgerKey = (id: string) => createHash('sha256').update(id).digest('hex');
export const money = assertBillingQuantity;
export const archivedCancelledAudioId = (subject: string, key: string) => ledgerKey(`${subject}:audio-admission-cancelled:${key}`);
export const archivedIncludedAudioId = (subject: string, id: string) => ledgerKey(`${subject}:included-audio:${id}`);

export function getBillingAccount(user: Pick<User, 'billingAccount'>): BillingAccount {
    return user.billingAccount ? structuredClone(user.billingAccount) : { version: 2, revision: 0, receipts: {} };
}

/** One document CAS is compatible with standalone MongoDB; the callback must have no external side effects. */
export async function mutateBillingAccount<T>(subject: string, change: (account: BillingAccount, user: User, db: Db) => T | Promise<T>,
    database?: Db, leaseOwner?: string): Promise<T> {
    const db = database || await getMongoDb();
    for (let attempt = 0; attempt < 24; attempt++) {
        const active = await db.collection<User>(Collections.USERS).findOne({ authSubject: subject });
        const collection = active ? Collections.USERS : Collections.BILLING_DELETED_ACCOUNTS;
        const user = active || await db.collection<User>(collection).findOne({ authSubject: subject });
        if (!user) throw new Error('Billing account unavailable.');
        if (leaseOwner && (!active || user.billingLease?.owner !== leaseOwner || user.billingLease.until <= new Date())) {
            throw new BillingBusyError();
        }
        const originalTranscriptionUsed = user.transcriptionUsed;
        const originalStorageAllocation = user.storageAllocation;
        const account = getBillingAccount(user);
        const uploadFields = ['uploadReservations', 'uploadReceipts', 'storageUsed', 'storagePeakUsed', 'storagePeakPeriodEnd', 'totalRecordings', 'totalDuration'] as const;
        const previousUploadFields = uploadFields.map(field => structuredClone(user[field]));
        // Admission and lifecycle updates share this document, but lifecycle
        // writes do not necessarily increment the ledger revision. Recheck every
        // authority used by admission so a new hold, revocation or tariff wins.
        const authority = user as unknown as Record<string, unknown>;
        const admissionFence = Object.fromEntries(['storageUsed', 'billingEntitlement', 'billingReview', 'disabled', 'softDelete', 'billingSettings',
            'planKey', 'storageAllocation', 'transcriptionAllocation', 'transcriptionUsed', 'grantTranscriptionStart', 'localBilling', 'trialEndsAt',
            'teamInvitationPending', 'billingRecovery', 'storageRecovery',
            ...(user.localBilling || account.localUsage ? uploadFields : [])].map(field => [field, authority[field] === undefined ? { $exists: false } : structuredClone(authority[field])]));
        await compactAccount(account, subject, db);
        const leaseFence = leaseOwner ? billingFence(user, leaseOwner) : {};
        const result = await change(account, user, db);
        const uploadUpdates = Object.fromEntries(uploadFields.flatMap((field, index) => isDeepStrictEqual(user[field], previousUploadFields[index]) ? [] : [[field, user[field]]]));
        const uploadFence = Object.fromEntries(uploadFields.flatMap((field, index) => Object.hasOwn(uploadUpdates, field)
            ? [[field, previousUploadFields[index] === undefined ? { $exists: false } : previousUploadFields[index]]] : []));
        const revision = account.revision;
        account.revision++;
        const updated = await db.collection<User>(collection).updateOne({ _id: user._id,
            ...leaseFence,
            ...(user.billingAccount ? { 'billingAccount.revision': revision } : { billingAccount: { $exists: false } }),
            ...admissionFence,
            ...uploadFence,
        }, { $set: { billingAccount: account, updatedAt: new Date(), ...uploadUpdates,
            ...(user.localBilling && !isDeepStrictEqual(user.localBilling, admissionFence.localBilling) ? { localBilling: user.localBilling } : {}),
            ...(user.transcriptionUsed !== originalTranscriptionUsed ? { transcriptionUsed: user.transcriptionUsed } : {}),
            ...(user.grantTranscriptionStart && !isDeepStrictEqual(user.grantTranscriptionStart, admissionFence.grantTranscriptionStart)
                ? { grantTranscriptionStart: user.grantTranscriptionStart } : {}),
            ...(user.storageAllocation !== originalStorageAllocation ? { storageAllocation: user.storageAllocation } : {}),
            ...(user.billingSettings && !isDeepStrictEqual(user.billingSettings, admissionFence.billingSettings) ? { billingSettings: user.billingSettings } : {}),
        } });
        if (updated.matchedCount) return result;
    }
    if (leaseOwner) throw new BillingBusyError();
    throw new Error('Billing account is busy. Retry this operation.');
}

/** Archive before removing hot-document receipts; permanent archive keys preserve replay safety. */
async function compactAccount(account: BillingAccount, subject: string, db: Db) {
    const cutoff = Date.now() - 40 * 86400_000, costCutoff = Date.now() - 3600_000;
    const deletionCutoff = Date.now() - 86400_000;
    const retired = Object.entries(account.apiRecordingDeletions ?? {})
        .filter(([, appliedAt]) => +appliedAt < deletionCutoff).slice(0, 100);
    if (retired.length) {
        const retained = await db.collection(Collections.RECORDINGS).find({
            _id: { $in: retired.map(([id]) => new ObjectId(id)) }, authSubject: subject,
        }, { projection: { _id: 1 } }).toArray();
        const active = new Set(retained.map(row => row._id.toString()));
        for (const [id] of retired) if (!active.has(id)) delete account.apiRecordingDeletions![id];
    }
    const local = account.localUsage;
    if (Object.keys(account.receipts).length + Object.keys(account.includedAudio || {}).length + Object.keys(local?.audio || {}).length
        + Object.keys(account.cancelledAudioAdmissions || {}).length >= 1000
        || Object.keys(local?.periods || {}).length >= 64) {
        type Archive = { _id: string; [key: string]: unknown };
        const quota: AnyBulkWriteOperation<Archive>[] = [], financial: AnyBulkWriteOperation<Archive>[] = [];
        for (const [key, receipt] of Object.entries(account.receipts)) {
            if (quota.length >= 250) break;
            if (receipt.acceptedAt.getTime() >= costCutoff) continue;
            quota.push({ updateOne: { filter: { _id: key }, update: {
                $setOnInsert: { ...receipt, authSubject: subject, archivedAt: new Date() },
            }, upsert: true } });
            delete account.receipts[key];
        }
        for (const [key, reservation] of Object.entries(account.includedAudio || {})) {
            if (financial.length >= 250) break;
            if (!reservation.releasedAt || reservation.releasedAt.getTime() >= costCutoff) continue;
            financial.push({ updateOne: { filter: { _id: archivedIncludedAudioId(subject, reservation.id) },
                update: { $setOnInsert: { authSubject: subject, kind: 'included-audio', data: reservation, archivedAt: new Date() } }, upsert: true } });
            delete account.includedAudio![key];
        }
        for (const [key, cancelledAt] of Object.entries(account.cancelledAudioAdmissions || {})) {
            if (financial.length >= 250) break;
            if (cancelledAt.getTime() >= costCutoff) continue;
            financial.push({ updateOne: { filter: { _id: archivedCancelledAudioId(subject, key) },
                update: { $setOnInsert: { authSubject: subject, kind: 'audio-admission-cancelled', data: { key, cancelledAt }, archivedAt: new Date() } }, upsert: true } });
            delete account.cancelledAudioAdmissions![key];
        }
        if (local) {
            for (const [key, reservation] of Object.entries(local.audio)) {
                if (financial.length >= 250) break;
                if (reservation.state === 'reserved' || reservation.acceptedAt.getTime() >= costCutoff) continue;
                financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:local-audio:${reservation.id}`) },
                    update: { $setOnInsert: { authSubject: subject, kind: 'local-audio', data: reservation, archivedAt: new Date() } }, upsert: true } });
                delete local.audio[key];
            }
            for (const [key, period] of Object.entries(local.periods)) {
                if (financial.length >= 250) break;
                if (period.end.getTime() >= cutoff
                    || Object.values(local.audio).some(row => row.state === 'reserved' && row.periodId === key)
                    || Object.values(local.uploads).some(row => row.acceptedPeriodId === key)) continue;
                financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:local-period:${key}`) },
                    update: { $setOnInsert: { authSubject: subject, kind: 'local-period', data: period, archivedAt: new Date() } }, upsert: true } });
                delete local.periods[key];
            }
        }
        // Each collection is idempotent before the user CAS. Partial archive success can be retried safely.
        if (quota.length) await db.collection<Archive>('billing_usage_receipts').bulkWrite(quota);
        if (financial.length) await db.collection<Archive>('billing_financial_archive').bulkWrite(financial);
    }
    if (JSON.stringify(account).length > 8 * 1024 * 1024) throw new Error('Financial history requires archival before more spending can be accepted.');
}
