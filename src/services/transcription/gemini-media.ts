import type { File } from '@google/genai';
import { ProcessingError } from '@/lib/transcription/processing-errors';
import { GEMINI_API_VERSION } from '@/services/ai/client';
import { readBoundedTranscriptionText } from './response';

const UPLOAD_ENDPOINT = 'https://generativelanguage.googleapis.com';
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_BYTES = 2 * 1024 ** 3;
const REQUEST_TIMEOUT_MS = 60_000;

function preparationError(message: string, code: 'recording_audio_unavailable' | 'provider_upload_unavailable') {
    return new ProcessingError(message, { stage: 'transcription', state: 'blocked', code,
        retryAction: 'retry_transcription', providerOutcome: 'not_started' });
}

async function readAudioRange(fileUrl: string, offset: number, total: number | undefined, etag: string | null, request: typeof fetch, deadline: AbortSignal) {
    try {
        const requestedEnd = Math.min(offset + CHUNK_BYTES, total ?? MAX_AUDIO_BYTES) - 1;
        const response = await request(fileUrl, {
            headers: { Range: `bytes=${offset}-${requestedEnd}`, ...(etag ? { 'If-Match': etag } : {}) },
            signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        const declared = Number(response.headers.get('content-length'));
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        const size = range ? Number(range[3]) : declared;
        const end = Math.min(requestedEnd, size - 1);
        const validRange = response.status === 206 && range && Number(range[1]) === offset && Number(range[2]) === end;
        const wholeSmallFile = response.status === 200 && offset === 0 && size <= CHUNK_BYTES;
        const responseTag = response.headers.get('etag');
        const length = end - offset + 1;
        if ((!validRange && !wholeSmallFile) || !Number.isSafeInteger(size) || size <= 0 || size > MAX_AUDIO_BYTES
            || (total !== undefined && total !== size) || (etag && responseTag !== etag)
            || (response.headers.has('content-length') && declared !== length) || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Invalid audio range.');
        }

        const reader = response.body.getReader();
        const bytes = new Uint8Array(length);
        let received = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (received + value.byteLength > length) throw new Error('Audio range exceeds its declared length.');
                bytes.set(value, received);
                received += value.byteLength;
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        if (received !== length) throw new Error('Audio range ended before its declared length.');
        return { bytes, size, etag: responseTag, mimeType: response.headers.get('content-type')?.split(';')[0] || 'audio/mpeg' };
    } catch {
        throw preparationError('The recording audio could not be read from storage.', 'recording_audio_unavailable');
    }
}

/** Upload fixed-size audio ranges without ever allocating the complete recording. */
export async function uploadGeminiAudio(fileUrl: string, apiKey: string, request: typeof fetch = fetch): Promise<File> {
    const deadline = AbortSignal.timeout(11 * 60_000);
    const first = await readAudioRange(fileUrl, 0, undefined, null, request, deadline);
    try {
        const start = await request(`${UPLOAD_ENDPOINT}/upload/${GEMINI_API_VERSION}/files`, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey,
                'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
                'X-Goog-Upload-Header-Content-Length': String(first.size), 'X-Goog-Upload-Header-Content-Type': first.mimeType },
            body: JSON.stringify({ file: {} }),
            signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        const uploadUrl = start.headers.get('x-goog-upload-url');
        await start.body?.cancel().catch(() => {});
        if (!start.ok || !uploadUrl || new URL(uploadUrl).origin !== UPLOAD_ENDPOINT) throw new Error('Gemini did not start the media upload.');

        for (let offset = 0; offset < first.size; offset += CHUNK_BYTES) {
            const chunk = offset === 0 ? first : await readAudioRange(fileUrl, offset, first.size, first.etag, request, deadline);
            const final = offset + chunk.bytes.byteLength === first.size;
            const upload = await request(uploadUrl, {
                method: 'POST',
                redirect: 'error',
                headers: { 'Content-Length': String(chunk.bytes.byteLength), 'Content-Type': first.mimeType,
                    'X-Goog-Upload-Command': final ? 'upload, finalize' : 'upload', 'X-Goog-Upload-Offset': String(offset) },
                body: chunk.bytes,
                signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            });
            const status = upload.headers.get('x-goog-upload-status');
            const validResponse = upload.ok && (!status || status === (final ? 'final' : 'active'));
            if (!validResponse || !final) {
                await upload.body?.cancel().catch(() => {});
                if (!validResponse) throw new Error('Gemini rejected the media upload.');
                continue;
            }
            const result = JSON.parse(await readBoundedTranscriptionText(upload, 64 * 1024)) as { file?: File };
            if (!result.file?.name) throw new Error('Gemini did not return a file reference.');
            return { ...result.file, mimeType: result.file.mimeType || first.mimeType };
        }
    } catch (error) {
        if (error instanceof ProcessingError) throw error;
    }
    throw preparationError('Gemini could not prepare the recording for transcription.', 'provider_upload_unavailable');
}
