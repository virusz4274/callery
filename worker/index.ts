import vinext from 'vinext/server/fetch-handler';
import type { ExecutionContextLike } from 'vinext/shims/request-context';
import { createMongoRequestScope } from '../src/lib/mongodb';
import { runMongoWorkerRequest } from './mongo-request';

const worker = {
    fetch(request: Request, env: unknown, context: ExecutionContextLike) {
        return runMongoWorkerRequest(createMongoRequestScope(), context, scoped => vinext.fetch(request, env, scoped));
    },
};

export default worker;
