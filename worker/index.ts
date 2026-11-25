import vinext from 'vinext/server/fetch-handler';
import type { ExecutionContextLike } from 'vinext/shims/request-context';
import { createMongoRequestScope } from '../src/lib/mongodb';
import { runWithWorkerBindings, type CalleryWorkerBindings } from '../src/lib/worker-bindings';
import { consumeWorkerJobs, publishScheduledTasks } from './background';
import { runMongoWorkerRequest } from './mongo-request';

export { ExportWorkflow } from './export-workflow';

const worker = {
    fetch(request: Request, env: CalleryWorkerBindings, context: ExecutionContextLike) {
        return runWithWorkerBindings(env, () => runMongoWorkerRequest(createMongoRequestScope(), context, scoped => vinext.fetch(request, env, scoped)));
    },
    async queue(batch: { messages: Parameters<typeof consumeWorkerJobs>[0] }, env: CalleryWorkerBindings) {
        const scope = createMongoRequestScope();
        try { await runWithWorkerBindings(env, () => scope.run(() => consumeWorkerJobs(batch.messages, env))); }
        finally { await scope.close(); }
    },
    scheduled(controller: { scheduledTime: number }, env: CalleryWorkerBindings) {
        return publishScheduledTasks(env, controller.scheduledTime);
    },
};

export default worker;
