'use server';

import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getExportStatusFor, retryExportFor, startExportFor } from '@/lib/export-processor/requests';

export async function startExport(targetUserId?: string) {
    return startExportFor(await getAuthSubjectFromSession(), targetUserId);
}

export async function getExportStatus(targetUserId?: string, exportId?: string) {
    return getExportStatusFor(await getAuthSubjectFromSession(), targetUserId, exportId);
}

export async function retryExport(jobId: string, targetUserId?: string) {
    return retryExportFor(await getAuthSubjectFromSession(), jobId, targetUserId);
}
