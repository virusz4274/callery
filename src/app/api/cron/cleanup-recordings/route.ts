import { NextRequest, NextResponse } from 'next/server';
import { getExpiredRecordings } from '@/lib/db/recordings';
import { getMongoDb } from '@/lib/mongodb';
import { deleteSelectedRecording } from '@/lib/integrations/recording-deletions';
import { purgeExpiredSoftDeletedUsers } from '@/lib/db/users/soft-delete';
import { logger } from '@/lib/logger';
import { serverEnv } from '@/lib/config';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { recordMaintenanceResult } from '@/lib/maintenance-status';

/**
 * Cron endpoint to enforce automatic deletion policies.
 *
 * Protected by CRON_SECRET - must be called with:
 * `Authorization: Bearer ${CRON_SECRET}` header
 *
 * Triggered by:
 * - Vercel Cron (via vercel.json)
 * - Docker cron job
 * - External scheduler (cron-job.org, AWS EventBridge, etc.)
 * - Manual: request this endpoint using the configured cron authorization header.
 */
export async function GET(request: NextRequest) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), serverEnv.CRON_SECRET)) {
        logger.warn('[cleanup-recordings] Unauthorized cron request');
        return NextResponse.json(
            { success: false, error: 'Unauthorized' },
            { status: 401 }
        );
    }

    logger.info('[cleanup-recordings] Starting automatic deletion cleanup');

    try {
        const expiredByUser = await getExpiredRecordings(100);
        const db = await getMongoDb();
        const details = [];
        let deleted = 0, failed = 0, deferred = 0;
        for (const { authSubject, recordings } of expiredByUser) {
            const entry = { authSubject, deleted: 0, errors: 0, deferred: 0 };
            for (const recording of recordings) {
                const state = await deleteSelectedRecording(db, recording, { channel: 'retention' });
                if (state === 'deleted') entry.deleted++;
                if (state === 'pending') entry.errors++;
                if (state === 'busy') entry.deferred++;
            }
            deleted += entry.deleted;
            failed += entry.errors;
            deferred += entry.deferred;
            details.push(entry);
        }
        const purge = await purgeExpiredSoftDeletedUsers(50);
        const success = failed === 0 && purge.failed === 0;
        await recordMaintenanceResult('retention', success);
        return NextResponse.json({
            success, deleted, failed, deferred, details, users: details.length,
            softDeletedUsersPurged: purge.purged, softDeletePurgeR2Errors: purge.r2Errors,
            softDeletedUserIds: purge.userIds, softDeleteCleanup: purge,
            message: `Deleted ${deleted} recordings and purged ${purge.purged} accounts. ${deferred + purge.deferred} deferred, ${failed + purge.failed} need retry.`,
        });
    } catch {
        await recordMaintenanceResult('retention', false);
        logger.error('[cleanup-recordings] Cleanup interrupted');
        return NextResponse.json({ success: false, error: 'Cleanup interrupted. Retry the maintenance job.' }, { status: 500 });
    }
}
