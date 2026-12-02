import assert from 'node:assert/strict';
import test from 'node:test';
import { ProcessingError } from '@/lib/transcription/processing-errors';
import { uploadGeminiAudio } from './gemini-media';

const CHUNK_BYTES = 8 * 1024 * 1024;
const audioUrl = 'https://storage.invalid/synthetic-audio';
const uploadUrl = 'https://generativelanguage.googleapis.com/resumable/synthetic-session';
const audioSize = CHUNK_BYTES + 3;

function rangeResponse(start: number, end: number, etag = '"synthetic-etag"') {
    const bytes = new Uint8Array(end - start + 1);
    bytes.fill(start === 0 ? 11 : 22);
    return new Response(bytes, { status: 206, headers: {
        'Content-Range': `bytes ${start}-${end}/${audioSize}`,
        'Content-Length': String(bytes.length), 'Content-Type': 'audio/wav', ETag: etag,
    } });
}

test('Gemini staging requests bounded audio ranges and finalizes the resumable upload', async () => {
    const events: string[] = [];
    const request: typeof fetch = async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === audioUrl) {
            const range = headers.get('range');
            events.push(range || 'no-range');
            if (range === `bytes=0-${CHUNK_BYTES - 1}`) return rangeResponse(0, CHUNK_BYTES - 1);
            assert.equal(range, `bytes=${CHUNK_BYTES}-${audioSize - 1}`);
            assert.equal(headers.get('if-match'), '"synthetic-etag"');
            return rangeResponse(CHUNK_BYTES, audioSize - 1);
        }
        const command = headers.get('x-goog-upload-command');
        events.push(command || 'no-command');
        if (command === 'start') {
            assert.equal(url, 'https://generativelanguage.googleapis.com/upload/v1beta/files');
            assert.equal(headers.get('x-goog-api-key'), 'synthetic-key');
            assert.equal(headers.get('x-goog-upload-header-content-length'), String(audioSize));
            return new Response(null, { headers: { 'x-goog-upload-url': uploadUrl } });
        }
        assert.equal(url, uploadUrl);
        assert.equal(headers.get('x-goog-api-key'), null);
        assert.ok(init?.body instanceof Uint8Array);
        if (command === 'upload') {
            assert.equal(init.body.byteLength, CHUNK_BYTES);
            assert.equal(init.body[CHUNK_BYTES - 1], 11);
            return new Response(null);
        }
        assert.equal(headers.get('x-goog-upload-offset'), String(CHUNK_BYTES));
        assert.deepEqual([...init.body], [22, 22, 22]);
        return Response.json({ file: { name: 'files/synthetic', uri: 'https://provider.invalid/synthetic', state: 'ACTIVE' } });
    };
    const uploaded = await uploadGeminiAudio(audioUrl, 'synthetic-key', request);
    assert.equal(uploaded.mimeType, 'audio/wav');
    assert.deepEqual(events, [`bytes=0-${CHUNK_BYTES - 1}`, 'start', 'upload', `bytes=${CHUNK_BYTES}-${audioSize - 1}`, 'upload, finalize']);
});

test('a changed recording cannot be finalized or treated as a charged generation', async () => {
    let reads = 0;
    const request: typeof fetch = async (input, init) => {
        if (input === audioUrl) {
            return reads++ === 0 ? rangeResponse(0, CHUNK_BYTES - 1) : rangeResponse(CHUNK_BYTES, audioSize - 1, '"changed-etag"');
        }
        const command = new Headers(init?.headers).get('x-goog-upload-command');
        if (command === 'start') return new Response(null, { headers: { 'x-goog-upload-url': uploadUrl } });
        assert.equal(command, 'upload');
        return new Response(null);
    };
    await assert.rejects(uploadGeminiAudio(audioUrl, 'synthetic-key', request), error => {
        assert.ok(error instanceof ProcessingError);
        assert.equal(error.processingStatus.providerOutcome, 'not_started');
        assert.equal(error.processingStatus.code, 'recording_audio_unavailable');
        return true;
    });
});
