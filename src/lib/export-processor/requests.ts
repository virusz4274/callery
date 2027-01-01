import { after } from 'next/server';
import { ObjectId } from 'mongodb';
import { createExportJob, getExportJob, getLatestExportJob, toExportJobResponse } from '@/lib/db/export-jobs';
import { processExport } from '@/lib/export-processor';
import { resolveExportSubject } from '@/lib/team-policy';
import { assertFreshExportWindow, exportBudgetFields, getExportSourceSnapshot, isReusableExport, withExportRequestLease, reserveExportBudget, finishExportBudget, getRecoveryExport, linkRecoveryExportBudget } from '@/lib/export-processor/policy';
import { ARCHIVE_TTL_MS } from '@/lib/export-processor/constants';
import { refreshExportDownloadLinks } from '@/lib/export-processor/downloads';
import { confirmExportJobAdmission } from '@/lib/export-processor/object-lifecycle';
import { assertQueuedExportRetryIdentity, ExportRetryUnavailableError, getExportRetryAvailability, requeueFailedExport } from '@/lib/export-processor/failed-retry';
import { getMongoDb } from '@/lib/mongodb';
import { workerBindings } from '@/lib/worker-bindings';
import { wakeExportJobs } from '@/lib/export-processor/dispatch';
import { logger } from '@/lib/logger';
import { recordCompanyArchiveAccessForSubject } from '@/lib/company-archive-audit';

function dispatchExport(jobId: string, authSubject: string) {
    if (workerBindings()) {
        after(async () => {
            await wakeExportJobs().catch(() => { logger.warn('[Export] Workflow wake-up failed. Scheduled recovery will retry.'); });
        });
    } else if (process.env.NODE_ENV === 'development') {
        after(async () => { await processExport(jobId, authSubject); });
    }
}

export async function startExportFor(actorSubject: string | null, targetUserId?: string) {
    const authSubject = actorSubject ? await resolveExportSubject(actorSubject, targetUserId) : null;
    if (!authSubject) {
        throw new Error('Unauthorized');
    }

    return withExportRequestLease(authSubject, async (db, assertOwned) => {
        const recoveryId = await getRecoveryExport(authSubject, db);
        if (recoveryId) {
            const recovery = await getExportJob(recoveryId, authSubject);
            if (recovery && !recovery.cleanedAt && !recovery.cleanupPending && !recovery.abortedAt && recovery.archiveExpiresAt > new Date() && (recovery.status !== 'failed' || recovery.retainedParts?.length)) {
                return { success: true as const, jobId: recoveryId, cached: true };
            }
            return { success: false as const, message: 'The recovery archive for this billing window is unavailable. Individual recording downloads remain available.' };
        }
        const existingJob = await getLatestExportJob(authSubject);
        if (existingJob && !existingJob.cleanupPending && !existingJob.abortedAt && ['pending', 'processing'].includes(existingJob.status)) return { success: true as const, jobId: existingJob._id.toString(), cached: true };
        const source = await getExportSourceSnapshot(authSubject, db);
        await assertOwned();
        if (!source.count) return { success: false as const, message: 'There are no recordings to export yet.' };
        if (existingJob && isReusableExport(existingJob, source.revision)) return { success: true as const, jobId: existingJob._id.toString(), cached: true };
        try { await assertFreshExportWindow(authSubject, db); }
        catch (error) { return { success: false as const, message: error instanceof Error ? error.message : 'The next fresh export window is not available.' }; }
        let budget;
        try { budget = await reserveExportBudget(authSubject, source, db, actorSubject!); }
        catch (error) { return { success: false as const, message: error instanceof Error ? error.message : 'Archive generation is unavailable. Individual downloads remain available.' }; }
        let job;
        try { await assertOwned(); job = await createExportJob({
        authSubject,
        requestedByAuthSubject: actorSubject!,
        status: 'pending',
        progress: 0,
        totalRecordings: source.count,
        processedRecordings: 0,
        parts: [],
        checkpoint: {
            nextPartNumber: 1,
        },
        sourceRevision: source.revision, sourceBytes: source.bytes, estimatedArchiveBytes: source.estimatedArchiveBytes,
        archiveExpiresAt: new Date(Date.now() + ARCHIVE_TTL_MS),
        ...exportBudgetFields(budget),
    }, db, budget?.jobId ? new ObjectId(budget.jobId) : undefined); await confirmExportJobAdmission(job, db); } catch (error) { if (budget) await finishExportBudget(authSubject, budget, db); throw error; }
    await linkRecoveryExportBudget(authSubject, budget, job._id.toString(), db);

    dispatchExport(job._id.toString(), authSubject);

    return { success: true as const, jobId: job._id.toString() };
    });
}

export async function getExportStatusFor(actorSubject: string | null, targetUserId?: string, exportId?: string) {
    const authSubject = actorSubject ? await resolveExportSubject(actorSubject, targetUserId) : null;
    if (!actorSubject || !authSubject || (exportId !== undefined && !ObjectId.isValid(exportId))) return null;

    const db = await getMongoDb();
    const recoveryId = await getRecoveryExport(authSubject, db);
    if (recoveryId && exportId && recoveryId !== exportId) return null;
    const selectedId = recoveryId ?? exportId;
    const job = selectedId ? await getExportJob(selectedId, authSubject, db) : await getLatestExportJob(authSubject, db);
    if (!job) return null;

    const current = await refreshExportDownloadLinks(job);
    const response = toExportJobResponse(current);
    if (actorSubject !== authSubject && response.parts.some(part => part.url)) {
        await recordCompanyArchiveAccessForSubject(actorSubject, authSubject, 'COMPANY_EXPORT_LINK', response.id, { partCount: response.parts.length });
    }
    if (!selectedId && (current.status !== 'completed' || response.missingAudio)) {
        const previous = await getLatestExportJob(authSubject, db, true, current._id);
        if (previous?.parts.length && previous.status === 'completed' && !previous.parts.some(part => part.missingAudio)) {
            const { id, createdAt, parts } = toExportJobResponse(await refreshExportDownloadLinks(previous));
            if (parts.length) {
                response.previousArchive = { id, createdAt, parts };
                if (actorSubject !== authSubject) await recordCompanyArchiveAccessForSubject(actorSubject, authSubject, 'COMPANY_EXPORT_LINK', id, { partCount: parts.length });
            }
        }
    }
    if (current.status !== 'failed' && !(current.status === 'completed' && response.missingAudio)) return response;
    try { return { ...response, ...await getExportRetryAvailability(job, db) }; }
    catch { return { ...response, retryAvailable: false, retryUnavailableReason: 'Retry availability could not be checked. Refresh the export status and try again.' }; }
}

export async function retryExportFor(actorSubject: string | null, jobId: string, targetUserId?: string) {
    const authSubject = actorSubject ? await resolveExportSubject(actorSubject, targetUserId) : null;
    if (!authSubject) throw new Error('Unauthorized');
    if (typeof jobId !== 'string' || !ObjectId.isValid(jobId)) return { success: false as const, message: 'Export job not found.' };

    try {
        return await withExportRequestLease(authSubject, async (db, assertOwned) => {
            const job = await getExportJob(jobId, authSubject, db);
            if (!job) return { success: false as const, message: 'Export job not found.' };
            if (['pending', 'processing'].includes(job.status)) {
                await assertQueuedExportRetryIdentity(job, db);
                return { success: true as const, jobId, cached: true };
            }
            await requeueFailedExport(job, actorSubject!, db, assertOwned);
            await confirmExportJobAdmission(job, db);
            dispatchExport(jobId, authSubject);
            return { success: true as const, jobId };
        });
    } catch (error) {
        return { success: false as const, message: error instanceof ExportRetryUnavailableError
            ? error.message : 'The export retry could not be prepared. Refresh its status and try again.' };
    }
}
