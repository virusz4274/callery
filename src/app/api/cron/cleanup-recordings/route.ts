import { NextRequest, NextResponse } from 'next/server';
import { getExpiredRecordings, deleteRecordings as deleteRecordingsFromDb } from '@/lib/db/recordings';
import { deleteFromR2 } from '@/lib/r2';
import { decrementStorageUsed } from '@/lib/db/users';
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
        // Get all expired recordings grouped by user
        const expiredByUser = await getExpiredRecordings(100);

        let totalDeleted = 0;
        let totalR2Errors = 0;
        const userResults: { authSubject: string; deleted: number; errors: number }[] = [];

        // Process each user's expired recordings
        for (const { authSubject, recordings } of expiredByUser) {
            logger.info(`[cleanup-recordings] Processing ${recordings.length} expired recordings for user ${authSubject}`);

            let r2Errors = 0;
            const successfulDeleteIds: string[] = [];

            const deletePromises = recordings.map(async (recording) => {
                try {
                    await deleteFromR2(recording.r2Key);
                    successfulDeleteIds.push(recording._id.toString());
                } catch (error) {
                    logger.error(`[cleanup-recordings] Failed to delete R2 key ${recording.r2Key}:`, error);
                    r2Errors++;
                }
            });

            await Promise.all(deletePromises);

            if (successfulDeleteIds.length === 0) {
                totalR2Errors += r2Errors;
                userResults.push({
                    authSubject,
                    deleted: 0,
                    errors: r2Errors,
                });
                continue;
            }

            const deletedRecordings = await deleteRecordingsFromDb(successfulDeleteIds, authSubject);
            const totalSizeDeleted = deletedRecordings.reduce((acc, curr) => acc + curr.fileSize, 0);

            // Update user's storage usage
            if (totalSizeDeleted > 0) {
                await decrementStorageUsed(authSubject, totalSizeDeleted);
            }

            totalDeleted += deletedRecordings.length;
            totalR2Errors += r2Errors;

            userResults.push({
                authSubject,
                deleted: deletedRecordings.length,
                errors: r2Errors,
            });
        }

        const purgeResult = await purgeExpiredSoftDeletedUsers(50);
        if (purgeResult.purged > 0) {
            logger.info(
                `[cleanup-recordings] Purged ${purgeResult.purged} soft-deleted user(s). R2 errors during purge: ${purgeResult.r2Errors}`
            );
        }
        await recordMaintenanceResult('retention', totalR2Errors === 0 && purgeResult.r2Errors === 0);

        if (expiredByUser.length === 0 && purgeResult.purged === 0) {
            logger.info('[cleanup-recordings] No expired recordings or users pending permanent deletion');
            return NextResponse.json({
                success: true,
                message: 'No expired recordings or users pending permanent deletion',
                deleted: 0,
                users: 0,
                softDeletedUsersPurged: 0,
            });
        }

        logger.info(
            `[cleanup-recordings] Completed. Deleted ${totalDeleted} recordings from ${userResults.length} users. R2 errors: ${totalR2Errors}. Soft-deleted users purged: ${purgeResult.purged}`
        );

        return NextResponse.json({
            success: true,
            message: `Deleted ${totalDeleted} expired recording(s)`,
            deleted: totalDeleted,
            users: userResults.length,
            r2Errors: totalR2Errors,
            details: userResults,
            softDeletedUsersPurged: purgeResult.purged,
            softDeletePurgeR2Errors: purgeResult.r2Errors,
            softDeletedUserIds: purgeResult.userIds,
        });

    } catch (error) {
        await recordMaintenanceResult('retention', false);
        logger.error('[cleanup-recordings] Error during cleanup:', error);
        return NextResponse.json(
            {
                success: false,
                error: error instanceof Error ? error.message : 'Unknown error',
            },
            { status: 500 }
        );
    }
}
