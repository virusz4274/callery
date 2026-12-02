import { createHash } from 'node:crypto';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { claimNextExportJob, getExportByWorker } from '../src/lib/db/export-jobs';
import { processExport } from '../src/lib/export-processor';
import { serverEnv } from '../src/lib/config';
import { createMongoRequestScope } from '../src/lib/mongodb';
import { runWithWorkerBindings, type CalleryWorkerBindings } from '../src/lib/worker-bindings';
import { wakeExportJobs } from '../src/lib/export-processor/dispatch';

type ExportWorkflowParams = Record<never, never>;

export class ExportWorkflow extends WorkflowEntrypoint<CalleryWorkerBindings, ExportWorkflowParams> {
    async run(event: WorkflowEvent<ExportWorkflowParams>, step: WorkflowStep): Promise<void> {
        const bucket = this.env.MEDIA_BUCKET;
        if (!bucket) throw new Error('Cloudflare archive storage is not configured.');
        const token = createHash('sha256').update(`export-workflow:${event.instanceId}`).digest('hex');
        const withScope = async <T,>(callback: () => Promise<T>) => {
            const scope = createMongoRequestScope();
            try { return await scope.run(() => runWithWorkerBindings(this.env, callback)); }
            finally { await scope.close(); }
        };
        const jobId = await step.do('claim export', () => withScope(async () => {
            const claimed = await claimNextExportJob(serverEnv.EXPORT_JOB_STALE_MINUTES, undefined, token);
            return claimed?._id.toString() ?? null;
        }));
        if (!jobId) return;

        for (let index = 0; ; index++) {
            const continued = await step.do(`build archive part ${index + 1}`, { timeout: '20 minutes', retries: { limit: 0, delay: '1 second' } },
                () => withScope(async () => {
                    const job = await getExportByWorker(jobId, token);
                    return Boolean(job && await processExport(jobId, job.authSubject, token, {
                        bucket, onePart: true, verifySavedParts: index === 0,
                    }) === 'continue');
                }));
            if (!continued) break;
        }
        await step.do('wake next queued export', () => withScope(async () => { await wakeExportJobs(); }));
    }
}
