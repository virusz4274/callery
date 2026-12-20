import { AsyncLocalStorage } from 'node:async_hooks';

export type MaintenanceTask = 'ingestion' | 'uploads' | 'payment-events' | 'billing' | 'postpaid-usage' | 'support' | 'exports' | 'retention' | 'digest';

export type WorkerJobMessage = { task: 'recordings'; fillCapacity?: true; recoverCallbacks?: true }
    | { task: MaintenanceTask };

export interface WorkerRecordingQueue {
    send(message: WorkerJobMessage, options?: { delaySeconds?: number }): Promise<unknown>;
    sendBatch?(messages: Iterable<{ body: WorkerJobMessage }>): Promise<unknown>;
}

export interface WorkerMediaBucket {
    head(key: string): Promise<{ size: number; etag: string } | null>;
    get(key: string, options?: { range?: { offset: number; length: number }; onlyIf?: { etagMatches: string } }): Promise<{
        body?: ReadableStream<Uint8Array>;
        size: number;
        etag: string;
    } | null>;
    delete(key: string): Promise<void>;
    createMultipartUpload(key: string, options?: { httpMetadata?: { contentType?: string } }): Promise<WorkerMultipartUpload>;
    resumeMultipartUpload(key: string, uploadId: string): WorkerMultipartUpload;
}

interface WorkerMultipartUpload {
    uploadId: string;
    uploadPart(partNumber: number, value: ArrayBuffer | ArrayBufferView | ReadableStream): Promise<{ partNumber: number; etag: string }>;
    complete(parts: { partNumber: number; etag: string }[]): Promise<{ size: number; etag: string }>;
    abort(): Promise<void>;
}

export interface CalleryWorkerBindings {
    RECORDING_QUEUE?: WorkerRecordingQueue;
    MAINTENANCE_QUEUE?: { send(message: WorkerJobMessage, options?: { delaySeconds?: number }): Promise<void> };
    MEDIA_BUCKET?: WorkerMediaBucket;
    EXPORT_WORKFLOW?: { create(options?: { id?: string; params?: Record<never, never> }): Promise<unknown> };
}

const storageKey = Symbol.for('callery.worker-bindings');
const globalScope = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<CalleryWorkerBindings> };
const storage = globalScope[storageKey] ??= new AsyncLocalStorage<CalleryWorkerBindings>();

export function runWithWorkerBindings<T>(bindings: CalleryWorkerBindings, callback: () => T): T {
    return storage.run(bindings, callback);
}

export function workerBindings(): CalleryWorkerBindings | undefined {
    return storage.getStore();
}
