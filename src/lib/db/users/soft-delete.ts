import { Collections, getMongoDb } from '@/lib/mongodb';
import { deleteUserData, StalePurgeError } from '@/lib/db/delete-user-data';
import type { User } from '../types';

import { serverEnv } from '@/lib/config';
import { logger } from '@/lib/logger';
import { getTeamSettings } from '@/lib/team-policy';

export function getSoftDeleteRestoreWindowDays(): number {
    return serverEnv.SOFT_DELETE_RESTORE_DAYS;
}

export function buildRestoreDeadline(now: Date = new Date()): Date {
    const deadline = new Date(now);
    deadline.setDate(deadline.getDate() + getSoftDeleteRestoreWindowDays());
    return deadline;
}

export async function purgeExpiredSoftDeletedUsers(limit = 50) {
    const result = { scanned: 0, purged: 0, failed: 0, deferred: 0, skipped: 0, r2Errors: 0, userIds: [] as string[] };
    if ((await getTeamSettings()).enabled) return result;
    const db = await getMongoDb();
    const now = new Date();

    const usersToPurge = await db
        .collection<User>(Collections.USERS)
        .find({
            'softDelete.isDeleted': true,
            'softDelete.restoreUntil': { $lte: now },
        })
        .sort({ 'softDelete.restoreUntil': 1 })
        .limit(limit)
        .toArray();

    for (const user of usersToPurge) {
        result.scanned++;
        try {
            const cleanup = await deleteUserData(user.authSubject, { db, scheduled: user });
            result.r2Errors += cleanup.r2Failures.length;
            if (cleanup.cleanupFailed || cleanup.r2Failures.length) result.failed++;
            else if (cleanup.cleanupPending) result.deferred++;
            else {
                result.purged++;
                result.userIds.push(user._id.toString());
            }
        } catch (error) {
            if (error instanceof StalePurgeError) result.skipped++;
            else {
                result.failed++;
                logger.error('Account cleanup needs retry', { userId: user._id.toString() });
            }
        }
    }
    return result;
}
