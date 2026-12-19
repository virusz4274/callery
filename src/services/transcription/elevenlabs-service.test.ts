import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@/lib/external-service-incidents' && context.parentURL?.endsWith('/elevenlabs-service.ts')) {
            return { url: 'data:text/javascript,export async function resolveExternalServiceIncident(){throw new Error("incident store unavailable")} export async function safelyReportExternalServiceIncident(){}', shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
const { ElevenLabsService } = await import('./elevenlabs-service');
hook.deregister();

test('ElevenLabs submits source URLs and targets a configured webhook only for async work', async t => {
    const baseUrl = 'https://api.elevenlabs.example.com';
    const apiKey = 'fixture-key';
    for (const [key, value] of Object.entries({
        ELEVENLABS_API_KEY: apiKey,
        ELEVENLABS_API_BASE_URL: baseUrl,
        ELEVENLABS_MODEL_ID: undefined,
        ELEVENLABS_WEBHOOK_ID: '  webhook_fixture  ',
    })) {
        const previous = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
    const audioUrl = 'https://storage.example.test/synthetic/audio.wav?signature=fixture';
    const calls: Record<string, FormDataEntryValue>[] = [];
    const fetch = t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
        assert.equal(url, `${baseUrl}/v1/speech-to-text`);
        assert.equal(init.method, 'POST');
        assert.equal(new Headers(init.headers).get('xi-api-key'), apiKey);
        assert.ok(init.body instanceof FormData);
        calls.push(Object.fromEntries(init.body));
        return Response.json({
            request_id: 'request_fixture',
            transcription_id: 'transcript_fixture',
            language_code: 'en',
            text: 'Synthetic audio.',
            words: [],
        });
    });
    const service = new ElevenLabsService();
    const model = 'scribe_v3';
    const common = { model_id: model, source_url: audioUrl, diarize: 'true' };
    const webhookMetadata = { recordingId: 'recording-fixture', authSubject: 'owner-fixture', jobId: 'job-fixture', attemptId: 'attempt-fixture' };

    const result = await service.transcribe(audioUrl);
    assert.equal(result.transcriptionId, 'transcript_fixture');
    assert.deepEqual(result.segments, [{ speakerId: 'Unknown', text: 'Synthetic audio.', words: [] }]);
    const asyncResult = await service.transcribeAsync(audioUrl, { model, webhookMetadata });
    assert.equal(asyncResult.requestId, 'request_fixture');
    assert.equal(asyncResult.transcriptionId, 'transcript_fixture');
    delete process.env.ELEVENLABS_WEBHOOK_ID;
    await service.transcribeAsync(audioUrl, { model });

    assert.deepEqual(calls, [common,
        { ...common, webhook: 'true', webhook_id: 'webhook_fixture', webhook_metadata: JSON.stringify(webhookMetadata) },
        { ...common, webhook: 'true' },
    ]);
    assert.equal(fetch.mock.callCount(), 3);
});
