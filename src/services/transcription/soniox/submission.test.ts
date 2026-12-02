import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.includes('/transcription/soniox/') && specifier === '@/lib/external-service-incidents') {
            return {
                url: 'data:text/javascript,export async function resolveExternalServiceIncident(){} export async function safelyReportExternalServiceIncident(){}',
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});
const { startAsyncTranscription, startTranscription } = await import('./api').finally(() => hook.deregister());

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
    await startTranscription(config, audioUrl, model);
    await startAsyncTranscription(config, audioUrl, model, { callbackAttemptId: attempt });

    assert.deepEqual(requests, [
        { audio_url: audioUrl, model, enable_speaker_diarization: true, enable_language_identification: true },
        { audio_url: audioUrl, model, enable_speaker_diarization: true, enable_language_identification: true,
            client_reference_id: attempt, webhook_url: `${runtime.NEXT_PUBLIC_APP_URL}/api/webhooks/soniox?attempt=${attempt}`,
            webhook_auth_header_name: 'X-Soniox-Secret', webhook_auth_header_value: runtime.SONIOX_WEBHOOK_SECRET },
    ]);
});
