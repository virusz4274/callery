import type { WorkerMediaBucket } from '@/lib/worker-bindings';
import { ExportProcessingError } from './errors';
import { withRetry } from './retry';

type MultipartUpload = ReturnType<WorkerMediaBucket['resumeMultipartUpload']>;
const PART_BYTES = 8 * 1024 * 1024;

/** R2 expects fixed-size parts except the final part. Keep one bounded buffer in flight. */
export async function uploadArchiveStream(
    chunks: AsyncIterable<Uint8Array>,
    upload: MultipartUpload,
    assertOwned: () => Promise<void>,
    maximumArchiveBytes?: number,
): Promise<{ size: number; parts: { partNumber: number; etag: string }[] }> {
    const buffer = new Uint8Array(PART_BYTES);
    const parts: { partNumber: number; etag: string }[] = [];
    let buffered = 0;
    let size = 0;
    const flush = async () => {
        const partNumber = parts.length + 1;
        if (partNumber > 10_000) throw new ExportProcessingError('archive-upload', 'budget');
        const bytes = buffer.subarray(0, buffered);
        const part = await withRetry('archive-upload', async () => {
            await assertOwned();
            return upload.uploadPart(partNumber, bytes);
        }, 2);
        if (part.partNumber !== partNumber || !part.etag) throw new ExportProcessingError('archive-upload', 'storage');
        parts.push(part);
        buffered = 0;
    };

    for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (!Number.isSafeInteger(size) || maximumArchiveBytes !== undefined && size > maximumArchiveBytes) {
            throw new ExportProcessingError('archive-build', 'budget');
        }
        for (let offset = 0; offset < chunk.byteLength;) {
            const length = Math.min(PART_BYTES - buffered, chunk.byteLength - offset);
            buffer.set(chunk.subarray(offset, offset + length), buffered);
            offset += length;
            buffered += length;
            if (buffered === PART_BYTES) await flush();
        }
    }
    if (buffered) await flush();
    if (!parts.length) throw new ExportProcessingError('archive-build', 'archive');
    return { size, parts };
}
