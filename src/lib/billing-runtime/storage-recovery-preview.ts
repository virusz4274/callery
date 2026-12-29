import 'server-only';
import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { storageAllowance } from '@/lib/billing/storage-addon';
import { protectedRecordingIds } from '@/lib/billing/storage-recovery-selection';
import type { Recording, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, withBillingLease } from './account-lock';

// Never make a destructive decision on a truncated inventory or inconsistent byte counter.
const maxFiles = 20_000;

export async function storageRecoveryPreview(db: Db, user: User, selection?: string[]) {
    const recovery = user.storageRecovery;
    const account = user.localBilling;
    if (!account || !recovery || account.contractId !== recovery.contractId || recovery.removingAt
        || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery) return;
    const rows = await db.collection<Recording>(Collections.RECORDINGS).find({ authSubject: user.authSubject },
        { projection: { _id: 1, fileName: 1, fileSize: 1, createdAt: 1, 'apiDeletion.requestedAt': 1 } })
        .limit(maxFiles + 1).toArray();
    if (!rows.length || rows.length > maxFiles || rows.some(row => row.apiDeletion || !(row.createdAt instanceof Date)
        || !Number.isFinite(+row.createdAt) || !Number.isSafeInteger(row.fileSize) || row.fileSize <= 0)
        || rows.reduce((sum, row) => sum + row.fileSize, 0) !== user.storageUsed) return;
    rows.sort((a, b) => +b.createdAt - +a.createdAt || b._id.toHexString().localeCompare(a._id.toHexString()));
    const capacityBytes = storageAllowance(account);
    if (user.storageUsed <= capacityBytes) return;
    const files = rows.map(row => ({ id: row._id.toHexString(), bytes: row.fileSize,
        name: row.fileName, createdAt: row.createdAt.toISOString() }));
    const present = new Set(files.map(file => file.id));
    const pinned = selection ?? (recovery.pinned ?? []).filter(id => present.has(id));
    let keep: Set<string>;
    try { keep = protectedRecordingIds(files, capacityBytes, pinned); }
    catch { return; }
    const preferred = new Set(pinned);
    const deadline = recovery.purgeAt.toISOString();
    const version = createHash('sha256').update(JSON.stringify([user._id, account.contractId, recovery.startedAt,
        deadline, capacityBytes, files, pinned])).digest('hex');
    return { version, deadline, capacityBytes, files: files.map(file => ({ ...file, pinned: preferred.has(file.id), keep: keep.has(file.id) })) };
}

// Removing an uncovered file cannot change this digest. A different keep set requires fresh notice or an explicit customer choice.
export function protectedHash(preview: NonNullable<Awaited<ReturnType<typeof storageRecoveryPreview>>>) {
    const kept = preview.files.filter(file => file.keep).map(file => [file.id, file.bytes]);
    return createHash('sha256').update(JSON.stringify([preview.capacityBytes, kept])).digest('hex');
}

export async function saveStorageRecoverySelection(db: Db, subject: string, change: { version: string; pinned: string[] }) {
    return withBillingLease(db, subject, async (user, owner) => {
        const prior = await storageRecoveryPreview(db, user);
        if (prior?.version !== change.version || !user.storageRecovery || user.storageRecovery.purgeAt <= new Date()) return;
        const updated = await storageRecoveryPreview(db, user, change.pinned);
        if (!updated || updated.files.length !== prior.files.length || updated.files.some((file, i) => file.id !== prior.files[i].id
            || file.bytes !== prior.files[i].bytes)) return;
        const saved = await db.collection<User>(Collections.USERS).updateOne({
            ...billingFence(user, owner), storageRecovery: user.storageRecovery, storageUsed: user.storageUsed, localBilling: user.localBilling,
            billingRecovery: { $exists: false }, 'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        }, { $set: { 'storageRecovery.pinned': change.pinned,
            ...(user.storageRecovery.finalWarningAt ? { 'storageRecovery.protectedHash': protectedHash(updated) } : {}) } });
        if (saved.matchedCount) return updated;
    });
}
