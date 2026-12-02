import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiWorkPlan, defaultTranscriptEnvelope } from '@/lib/transcription/ai-work-plan';
import type { EmbeddingProfile } from '@/lib/search/types';
import { GeminiService } from './gemini-service';

test('generateTransliteration parser accepts a clean JSON array', () => {
    const service = new GeminiService();
    const parseTransliterationSegments = (service as unknown as {
        parseTransliterationSegments: (responseText: string) => Array<{ transliteratedText?: string }>;
    }).parseTransliterationSegments.bind(service);

    const parsed = parseTransliterationSegments('[{"speakerId":"spk_0","text":"halo","words":[],"transliteratedText":"halo"}]');

    assert.equal(parsed[0]?.transliteratedText, 'halo');
});

test('generateTransliteration parser extracts the first JSON array when Gemini adds trailing text', () => {
    const service = new GeminiService();
    const parseTransliterationSegments = (service as unknown as {
        parseTransliterationSegments: (responseText: string) => Array<{ transliteratedText?: string }>;
    }).parseTransliterationSegments.bind(service);

    const parsed = parseTransliterationSegments(`
[{"speakerId":"spk_0","text":"namaskaram","words":[],"transliteratedText":"namaskaram"}]
This transliteration preserves the original meaning.
`);

    assert.equal(parsed[0]?.transliteratedText, 'namaskaram');
});

test('initial Gemini Embedding 2 work bounds the full document prompt and sends it unchanged through the SDK', async t => {
    const dimensions = 768;
    const vector = Array<number>(dimensions).fill(0.25);
    const requests: { path: string; body: unknown }[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return Response.json({ embeddings: [{ values: vector }] });
    });
    const profile: EmbeddingProfile = { id: 'embedding-2-profile', provider: 'gemini', model: 'models/gemini-embedding-2',
        dimensions, countBasis: 'utf8_byte_bound', adapterVersion: 1, chunkerVersion: 1 };
    const textModel = { provider: 'gemini', model: 'fixture-text' };
    const countInputTokens = t.mock.fn(async (model: string, prompt: string) => {
        assert.equal(model, textModel.model);
        return Buffer.byteLength(prompt);
    });
    const service = new GeminiService();
    const text = 'Confirm the delivery arrives on Friday. '.repeat(12);
    const { embeddingPassages } = await buildAiWorkPlan({
        segments: [{ speakerId: 'A', text, words: [] }],
        language: 'en', parentReceiptId: 'fixture', fundingSource: 'selfhost', managed: false,
        aiModels: { summary: textModel, transliteration: textModel,
            embedding: { provider: profile.provider, model: profile.model, embeddingProfile: profile } },
        service: { countInputTokens, generateSummary: async () => '', generateTransliteration: async segments => segments,
            generateEmbedding: async () => [] },
        envelope: defaultTranscriptEnvelope(60),
    });
    assert.equal(countInputTokens.mock.callCount(), 1);
    assert.ok(embeddingPassages.length > 1);
    for (const { passage, call } of embeddingPassages) {
        assert.equal(call.prompt, 'title: none | text: ' + passage.text);
        assert.equal(call.inputTokens, Buffer.byteLength(call.prompt));
        assert.equal(call.inputCountBasis, 'utf8_byte_bound');
        assert.ok(call.inputTokens <= 512);
        assert.deepEqual(await service.generateEmbedding(passage.text, { plannedRequest: call, throwOnError: true }), vector);
    }
    assert.deepEqual(requests, embeddingPassages.map(({ call }) => ({
        path: '/v1beta/models/gemini-embedding-2:batchEmbedContents',
        body: { requests: [{ model: 'models/gemini-embedding-2', content: { role: 'user', parts: [{ text: call.prompt }] },
            outputDimensionality: dimensions }] },
    })));
});
