import type { Recording } from '@/lib/db/types';
import { VIEWER_HTML } from '@/lib/export-viewer-template';
import { getMongoDb } from '@/lib/mongodb';
import type { WorkerMediaBucket } from '@/lib/worker-bindings';
import { archiveRecordingMembers, getReadmeTxt, toSerializableRecording } from './archive';
import { ExportProcessingError, wrapExportError } from './errors';
import { uploadArchiveStream } from './multipart-archive';
import { streamZip64, type ArchiveEntry } from './zip64';
import {
    abandonExportObjectWrite, assertExportActive, beginExportObjectWrite, completeExportObjectWrite,
    EXPORT_OBJECT_WRITES, renewExportObjectWrite, type ExportObjectWrite,
} from './object-lifecycle';

async function downloadAudio(bucket: WorkerMediaBucket, recording: Recording) {
    try {
        const object = await bucket.get(recording.r2Key);
        if (!object) return null;
        if (!object.body || recording.fileSize > 0 && object.size !== recording.fileSize) {
            await object.body?.cancel().catch(() => {});
            throw new ExportProcessingError('source-download', 'source-size');
        }
        return { body: object.body, size: object.size };
    } catch (error) { throw wrapExportError(error, 'source-download', 'storage'); }
}

async function* audioChunks(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
        }
    } catch (error) {
        throw wrapExportError(error, 'source-download', 'storage');
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

/** Every source is consumed before the next object is opened. No temp filesystem. */
export function streamArchiveZip(bucket: WorkerMediaBucket, recordings: Recording[], onMissing?: () => void): AsyncGenerator<Uint8Array> {
    return streamZip64((async function* (): AsyncGenerator<ArchiveEntry> {
        const encoder = new TextEncoder();
        const textEntry = (name: string, content: string) => {
            const contents = encoder.encode(content);
            return { name, size: contents.byteLength, contents };
        };
        yield textEntry('viewer.html', VIEWER_HTML);
        yield textEntry('README.txt', getReadmeTxt());
        for (const recording of recordings) {
            const { audioPath, missingPath, jsonPath, txtPath, summaryText } = archiveRecordingMembers(recording);
            const source = await downloadAudio(bucket, recording);
            if (source) {
                try { yield { name: audioPath, size: source.size, contents: audioChunks(source.body) }; }
                finally { await source.body.cancel().catch(() => {}); }
            } else {
                onMissing?.();
                yield textEntry(missingPath, 'Source audio file not found in storage.');
            }
            yield textEntry(jsonPath, JSON.stringify(toSerializableRecording(recording), null, 2));
            yield textEntry(txtPath, summaryText());
        }
    })());
}

export async function ensureWorkerPartUploaded(
    bucket: WorkerMediaBucket, subject: string, jobId: string, key: string, recordings: Recording[],
    maximumArchiveBytes?: number, workerToken?: string,
): Promise<{ key: string; size: number; missingAudio?: number }> {
    const existing = await bucket.head(key);
    if (existing) {
        const db = await getMongoDb();
        await assertExportActive(subject, jobId, db, workerToken);
        const ready = await db.collection<ExportObjectWrite>(EXPORT_OBJECT_WRITES).findOne({
            _id: key, subject, jobId, state: 'ready', expiresAt: { $gt: new Date() },
        });
        if (ready && existing.size > 0 && (maximumArchiveBytes === undefined || existing.size <= maximumArchiveBytes)) return { key, size: existing.size, missingAudio: ready.missingAudio };
        throw new ExportProcessingError('checkpoint', 'archive');
    }
    const intent = await beginExportObjectWrite(subject, jobId, key, undefined, workerToken);
    let upload: ReturnType<WorkerMediaBucket['resumeMultipartUpload']> | undefined;
    try {
        upload = await bucket.createMultipartUpload(key, { httpMetadata: { contentType: 'application/zip' } });
        await renewExportObjectWrite(intent, workerToken, upload.uploadId);
        let missingAudio = 0;
        const { size, parts } = await uploadArchiveStream(streamArchiveZip(bucket, recordings, () => { missingAudio++; }),
            upload, () => renewExportObjectWrite(intent, workerToken), maximumArchiveBytes);
        await renewExportObjectWrite(intent, workerToken);
        const object = await upload.complete(parts).catch(async error => {
            // A lost completion response can still leave this fenced object stored.
            const persisted = await bucket.head(key).catch(() => null);
            if (persisted?.size === size) return persisted;
            throw error;
        });
        if (object.size !== size) throw new ExportProcessingError('archive-upload', 'storage');
        if (!await completeExportObjectWrite(intent, undefined, workerToken, missingAudio)) {
            await bucket.delete(key).catch(() => {});
            throw new ExportProcessingError('archive-upload', 'cancelled');
        }
        return { key, size, missingAudio };
    } catch (error) {
        await upload?.abort().catch(() => {});
        await abandonExportObjectWrite(intent).catch(() => {});
        throw wrapExportError(error, 'archive-upload', 'storage');
    }
}
