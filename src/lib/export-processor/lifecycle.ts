import { ObjectId } from 'mongodb';
import { getExportJob, updateActiveExportJob } from '@/lib/db/export-jobs';
import type { RecordingExportCursor } from '@/lib/db/recordings';
import { findUserByAuthSubject } from '@/lib/db/users';
import { sendNotificationEmail } from '@/lib/email';
import { logger } from '@/lib/logger';
import { createNotification } from '@/lib/notifications';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';
import { getSignedR2Url } from '@/lib/r2';
import { ARCHIVE_TTL_MS, DOWNLOAD_LINK_TTL_SECONDS } from './constants';
import { toStorageParts } from './part-metadata';
import type { ExportPartMeta } from './types';
import { resolveExportSubject } from '@/lib/team-policy';
import { getExportSourceSnapshot } from './policy';
import { assertExportActive, renewExportParts } from './object-lifecycle';
import { ExportProcessingError, toExportFailure } from './errors';

export async function persistCheckpoint(params: {
    jobId: string;
    authSubject: string;
    totalRecordings: number;
    processedRecordings: number;
    cursor?: RecordingExportCursor;
    nextPartNumber: number;
    parts: ExportPartMeta[];
    workerToken?: string;
}): Promise<void> {
    const progress =
        params.totalRecordings > 0
            ? Math.min(99, Math.round((params.processedRecordings / params.totalRecordings) * 100))
            : 100;

    await assertExportActive(params.authSubject, params.jobId, undefined, params.workerToken);
    await updateActiveExportJob(params.jobId, params.authSubject, {
        totalRecordings: params.totalRecordings,
        processedRecordings: params.processedRecordings,
        progress,
        parts: toStorageParts(params.parts),
        checkpoint: {
            nextPartNumber: params.nextPartNumber,
            cursorRecordedAt: params.cursor?.recordedAt,
            cursorId: params.cursor?.id,
        },
    }, undefined, params.workerToken);
}

export async function finalizeJob(
    jobId: string,
    authSubject: string,
    parts: ExportPartMeta[],
    workerToken?: string,
) {
    await assertExportActive(authSubject, jobId, undefined, workerToken);
    const user = await findUserByAuthSubject(authSubject);
    if (!user) {
        throw new ExportProcessingError('finalize', 'permission');
    }

    const job = await getExportJob(jobId, authSubject);
    if (!job) throw new ExportProcessingError('finalize', 'cancelled');
    const requester = job.requestedByAuthSubject ? await findUserByAuthSubject(job.requestedByAuthSubject) : user;
    if (!requester || requester.disabled || requester.softDelete?.isDeleted || requester.teamInvitationPending) throw new Error('Export requester is unavailable');
    await resolveExportSubject(requester.authSubject, requester.authSubject === authSubject ? undefined : user._id.toString());

    if (!parts.length || job.processedRecordings !== job.totalRecordings) {
        throw new ExportProcessingError('finalize', 'source-changed');
    }
    const missingAudio = parts.reduce((count, part) => count + (part.missingAudio || 0), 0);
    const signedParts = await Promise.all(
        parts.map(async (part) => ({
            key: part.key,
            size: part.size,
            ...(part.missingAudio ? { missingAudio: part.missingAudio } : {}),
            url: await getSignedR2Url(part.key, DOWNLOAD_LINK_TTL_SECONDS),
            expiresAt: new Date(Date.now() + DOWNLOAD_LINK_TTL_SECONDS * 1000),
        }))
    );
    const currentRevision = job.sourceRevision ? (await getExportSourceSnapshot(authSubject)).revision : undefined;
    if (job.sourceRevision && currentRevision !== job.sourceRevision) {
        throw new ExportProcessingError('finalize', 'source-changed');
    }
    const archiveExpiresAt = new Date(Date.now() + ARCHIVE_TTL_MS);

    await assertExportActive(authSubject, jobId, undefined, workerToken);
    await renewExportParts({ ...job, parts: signedParts }, archiveExpiresAt);
    await assertExportActive(authSubject, jobId, undefined, workerToken);
    await updateActiveExportJob(jobId, authSubject, {
        status: 'completed',
        progress: 100,
        completedAt: new Date(),
        processedRecordings: job.processedRecordings,
        parts: signedParts,
        retainedParts: [],
        checkpoint: {
            nextPartNumber: signedParts.length + 1,
        },
        error: undefined,
        failure: undefined,
        archiveExpiresAt,
        cacheEligible: !missingAudio && Boolean(job.sourceRevision && currentRevision === job.sourceRevision),
    }, undefined, workerToken);

    // The archive is durable. Delivery failures must not change its status.
    try {
        await assertExportActive(authSubject, jobId);
        const employeeId = requester.authSubject === authSubject ? undefined : user._id.toString();
        await resolveExportSubject(requester.authSubject, employeeId);
        const path = employeeId
            ? `/admin/recordings?${new URLSearchParams({ employeeId, exportId: jobId })}#employee-export`
            : `/settings?${new URLSearchParams({ tab: 'export', exportId: jobId })}`;
        const title = missingAudio ? 'Incomplete Export' : 'Export Ready';
        const message = missingAudio
            ? `Audio is missing for ${missingAudio} recording(s). Metadata and transcripts are included. Check storage before retrying.`
            : 'Your Callery data export is ready for download.';

        if (requester.email) {
            try {
                const url = new URL(path, getConfiguredPublicAppOrigin()).href.replaceAll('&', '&amp;');
                await sendNotificationEmail({
                    to: requester.email,
                    subject: missingAudio ? 'Your Callery export has missing audio' : 'Your Callery export is ready',
                    html: `<h2>${title}</h2><p>${message}</p>
                        <p><a href="${url}">Open export in Callery</a></p>
                        <p>Sign in to download the archive. The archive is available for seven days and the export page provides fresh download links.</p>`,
                });
            } catch (error) {
                logger.warn('[Export] Email notification failed', toExportFailure(error, 'finalize'));
            }
        }
        await createNotification(new ObjectId(requester._id), missingAudio ? 'warning' : 'success', title, message, path);
    } catch (error) {
        logger.warn('[Export] Completion notification failed', toExportFailure(error, 'finalize'));
    }
}
