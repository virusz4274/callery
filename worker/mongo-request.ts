import type { ExecutionContextLike } from 'vinext/shims/request-context';
import type { createMongoRequestScope } from '../src/lib/mongodb';

/** Close the connection after the streamed response and any deferred work have finished. */
export async function runMongoWorkerRequest(
    scope: ReturnType<typeof createMongoRequestScope>,
    context: ExecutionContextLike,
    fetchResponse: (context: ExecutionContextLike) => Promise<Response>,
): Promise<Response> {
    const pending = new Set<Promise<unknown>>();
    const scopedContext: ExecutionContextLike = {
        ...context,
        passThroughOnException: context.passThroughOnException?.bind(context),
        waitUntil(promise) {
            pending.add(promise);
            const remove = () => { pending.delete(promise); };
            void promise.then(remove, remove);
            context.waitUntil(promise);
        },
    };

    async function close(body?: Promise<void>) {
        await body?.catch(() => undefined);
        while (pending.size > 0) await Promise.allSettled(pending);
        await scope.close();
    }

    return scope.run(async () => {
        try {
            const response = await fetchResponse(scopedContext);
            if (!response.body) {
                context.waitUntil(close());
                return response;
            }
            const stream = responseStream(response);
            const body = response.body.pipeTo(stream.writable);
            context.waitUntil(close(body));
            return new Response(stream.readable, response);
        } catch (error) {
            context.waitUntil(close());
            throw error;
        }
    });
}

function responseStream(response: Response): TransformStream<Uint8Array, Uint8Array> {
    // Workers emit Content-Length only from a known-length body, including audio ranges.
    const { FixedLengthStream } = globalThis as typeof globalThis & {
        FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
    };
    const length = Number(response.headers.get('content-length') ?? NaN);
    if (FixedLengthStream && Number.isSafeInteger(length) && length >= 0 && !response.headers.has('content-encoding')) {
        return new FixedLengthStream(length);
    }
    return new TransformStream();
}
