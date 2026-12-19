import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.includes('/transcription/soniox/') && specifier === '@/lib/external-service-incidents') {
            return {
                url: 'data:text/javascript,export async function resolveExternalServiceIncident(){throw new Error("incident store unavailable")} export async function safelyReportExternalServiceIncident(){}',
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});
const { startAsyncTranscription, startTranscription, pollCompletedTranscript } = await import('./api').finally(() => hook.deregister());

test('Soniox polling and webhook submissions request token language metadata and speaker diarization', async t => {
    const apiKey = 'synthetic-soniox-key';
    const runtime = {
        NEXT_PUBLIC_APP_URL: 'https://fixture.example.test',
        SONIOX_WEBHOOK_SECRET: 'synthetic-soniox-webhook',
    };
    for (const [name, value] of Object.entries(runtime)) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
    }

    const requests: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(request.url, 'https://soniox.example.test/v1/transcriptions');
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('Authorization'), `Bearer ${apiKey}`);
        requests.push(await request.json());
        return Response.json({ id: 'synthetic-transcription', status: 'queued' }, { status: 201 });
    });

    const config = { baseUrl: 'https://soniox.example.test/v1/', apiKey };
    const audioUrl = 'https://storage.example.test/fixture.wav';
    const model = 'stt-async-v6';
    const attempt = '07826f60-3724-4cae-aacd-92067a33d58a';
    assert.equal(await startTranscription(config, audioUrl, model), 'synthetic-transcription');
    await startAsyncTranscription(config, audioUrl, model, { callbackAttemptId: attempt });

    assert.deepEqual(requests, [
        { audio_url: audioUrl, model, enable_speaker_diarization: true, enable_language_identification: true },
        { audio_url: audioUrl, model, enable_speaker_diarization: true, enable_language_identification: true,
            client_reference_id: attempt, webhook_url: `${runtime.NEXT_PUBLIC_APP_URL}/api/webhooks/soniox?attempt=${attempt}`,
            webhook_auth_header_name: 'X-Soniox-Secret', webhook_auth_header_value: runtime.SONIOX_WEBHOOK_SECRET },
    ]);
});

test('status polling stops on rejection, respects a long backoff and recovers from transient failures', async t => {
    const config = { baseUrl: 'https://soniox.example.test/', apiKey: 'fixture' };
    const responses: Response[] = [];
    const delays: number[] = [];
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => { delays.push(ms); callback(); });
    t.mock.method(globalThis, 'fetch', async () => responses.shift());
    for (const status of [401, 429]) {
        responses.push(new Response(null, { status, headers: { 'retry-after': '120' } }));
        await assert.rejects(pollCompletedTranscript(config, 'job'), new RegExp('HTTP ' + status));
        assert.deepEqual(delays.splice(0), [2000]);
    }
    responses.push(new Response(null, { status: 503, headers: { 'retry-after': '5' } }),
        Response.json({ status: 'processing' }), Response.json({ status: 'completed' }),
        Response.json({ id: 'job', text: '', tokens: [] }));
    const result = await pollCompletedTranscript(config, 'job');
    assert.deepEqual(result.segments, []);
    assert.deepEqual(delays, [2000, 5000, 2000]);
});
