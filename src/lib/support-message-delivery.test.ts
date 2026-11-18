import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { prepareSupportDelivery } from './support-message-queue';
import { deliverSupportEmail, SupportDeliveryError } from './support-message-delivery';

test('Resend support sends retain immutable headers and abort signal without exposing upstream errors', async () => {
    const previous = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 'synthetic-fixture-key';
    const delivery = prepareSupportDelivery({ _id: new ObjectId(), authSubject: null, name: 'Synthetic User', email: 'user@example.test',
        subject: 'Synthetic request', message: 'Synthetic message.', deliveryStatus: 'pending', deliveryAttempts: 0, createdAt: new Date() },
    { provider: 'resend', to: 'inbox@example.test', from: 'support@example.test' });
    let fail = false;
    const requests: RequestInit[] = [];
    const fetch = mock.method(globalThis, 'fetch', async (_url: string | URL | Request, options?: RequestInit) => {
        requests.push(options || {});
        return Response.json(fail ? { name: 'validation_error', statusCode: 400, message: 'private-fixture-token' } : { id: 'synthetic-provider-id' }, { status: fail ? 400 : 200 });
    });
    const log = mock.method(console, 'error', () => {});
    try {
        assert.deepEqual(await deliverSupportEmail(delivery), { id: 'synthetic-provider-id' });
        assert.equal(new Headers(requests[0].headers).get('idempotency-key'), delivery.key);
        assert.equal((JSON.parse(String(requests[0].body)) as { headers: Record<string, string> }).headers['Message-ID'], delivery.messageId);
        assert.ok(requests[0].signal instanceof AbortSignal);
        fail = true;
        await assert.rejects(deliverSupportEmail(delivery), (error: unknown) => error instanceof SupportDeliveryError && error.code === 'permanent_rejection' && !error.message.includes('private-fixture'));
    } finally {
        fetch.mock.restore();
        log.mock.restore();
        if (previous === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = previous;
    }
});
