import { hasClaimableExport } from '@/lib/db/export-jobs';
import { workerBindings } from '@/lib/worker-bindings';

/** MongoDB is the queue. An unavailable trigger does not lose the admitted job. */
export async function wakeExportJobs(): Promise<boolean> {
    const workflow = workerBindings()?.EXPORT_WORKFLOW;
    if (!workflow) return false;
    if (await hasClaimableExport()) await workflow.create();
    return true;
}
