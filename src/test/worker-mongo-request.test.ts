import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import { runMongoWorkerRequest } from '../../worker/mongo-request';

function fixture() {
    const current = new AsyncLocalStorage<boolean>();
    const contextTasks: Promise<unknown>[] = [];
    const context = { waitUntil(task: Promise<unknown>) { contextTasks.push(task); } };
    let closed = false;
    const scope = {
        run<T>(callback: () => Promise<T>) { return current.run(true, callback); },
        async close() {
            assert.equal(current.getStore(), true);
            assert.equal(closed, false);
            closed = true;
        },
    };
    return { scope, context, current, contextTasks, closed: () => closed };
}

test('keeps the Worker Mongo scope until a streamed response and nested waitUntil work finish', async () => {
    const f = fixture();
    const encode = new TextEncoder();
    const allowBody = Promise.withResolvers<void>();
    const allowTask = Promise.withResolvers<void>();
    const allowNested = Promise.withResolvers<void>();
    const nestedStarted = Promise.withResolvers<void>();
    const response = await runMongoWorkerRequest(f.scope, f.context, async context => {
        assert.equal(f.current.getStore(), true);
        const headers = new Headers();
        headers.append('Set-Cookie', 'session=fixture');
        headers.append('Set-Cookie', 'state=fixture');
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                await allowBody.promise;
                assert.equal(f.current.getStore(), true);
                assert.equal(f.closed(), false);
                context.waitUntil(allowTask.promise.then(() => {
                    assert.equal(f.current.getStore(), true);
                    assert.equal(f.closed(), false);
                    context.waitUntil(allowNested.promise);
                    nestedStarted.resolve();
                }));
                controller.enqueue(encode.encode('response'));
                controller.close();
            },
        });
        return new Response(body, { status: 201, headers });
    });
    assert.equal(f.current.getStore(), undefined);
    assert.equal(response.status, 201);
    assert.deepEqual(response.headers.getSetCookie(), ['session=fixture', 'state=fixture']);
    assert.equal(f.closed(), false);
    allowBody.resolve();
    assert.equal(await response.text(), 'response');
    allowTask.resolve();
    await nestedStarted.promise;
    assert.equal(f.closed(), false);
    allowNested.resolve();
    await Promise.all(f.contextTasks);
    assert.equal(f.closed(), true);
});

test('closes the Worker Mongo scope if the response stream is canceled', async () => {
    const f = fixture();
    let canceled = false;
    const response = await runMongoWorkerRequest(f.scope, f.context, async () => new Response(new ReadableStream({
        cancel() { canceled = true; },
    })));
    assert.equal(f.closed(), false);
    await response.body!.cancel();
    await Promise.all(f.contextTasks);
    assert.equal(canceled, true);
    assert.equal(f.closed(), true);
});
