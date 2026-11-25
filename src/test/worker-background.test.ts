import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeWorkerJobs, publishScheduledTasks, scheduledTasks } from '../../worker/background';
import { runWithWorkerBindings, workerBindings } from '@/lib/worker-bindings';

test('native schedule staggers expensive jobs and keeps daily and weekly recovery windows', async () => {
    const minute = (value: string) => new Date(`2026-11-02T${value}:00Z`);
    assert.deepEqual(scheduledTasks(minute('03:00')), ['ingestion']);
    assert.deepEqual(scheduledTasks(minute('03:01')), ['payment-events']);
    assert.deepEqual(scheduledTasks(minute('03:07')), ['billing', 'retention']);
    assert.deepEqual(scheduledTasks(minute('08:08')), ['support', 'digest']);

    const tasks: unknown[] = [];
    await publishScheduledTasks({ MAINTENANCE_QUEUE: { send: async job => { tasks.push(job); } } }, minute('03:04').valueOf());
    assert.deepEqual(tasks, [{ task: 'exports' }]);
});

test('queue acknowledges saved work and retries a failed invocation or continuation signal', async () => {
    const actions: string[] = [];
    const message = (task: unknown) => ({ body: { task }, ack: () => { actions.push('ack'); }, retry: () => { actions.push('retry'); } });
    const queue = { send: async () => { actions.push('signal'); } };
    await consumeWorkerJobs([message('unknown'), message('recordings'), message('billing')], { RECORDING_QUEUE: queue }, async task => {
        actions.push(task);
        if (task === 'billing') throw new Error('fixture');
        return true;
    });
    assert.deepEqual(actions, ['ack', 'recordings', 'signal', 'ack', 'billing', 'retry']);

    actions.length = 0;
    await consumeWorkerJobs([message('recordings')], { RECORDING_QUEUE: { send: async () => { throw new Error('fixture'); } } }, async () => true);
    assert.deepEqual(actions, ['retry']);
});

test('interleaved Worker events retain their own object bindings', async () => {
    const first = { RECORDING_QUEUE: { send: async () => {} } };
    const second = { MAINTENANCE_QUEUE: { send: async () => {} } };
    await Promise.all([first, second].map(bindings => runWithWorkerBindings(bindings, async () => {
        await Promise.resolve();
        assert.equal(workerBindings(), bindings);
    })));
    assert.equal(workerBindings(), undefined);
});
