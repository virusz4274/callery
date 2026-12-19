'use client';

import { decodeUploadQueue, type BrowserUploadItem } from './browser-uploads-contract';

interface QueueChanges {
    changed: BrowserUploadItem[];
    added: Set<string>;
    removed: Set<string>;
}

export interface UploadQueuePersistence {
    load(owner: string): Promise<BrowserUploadItem[]>;
    merge?(owner: string, changes: QueueChanges): Promise<void>;
    save?(owner: string, items: BrowserUploadItem[]): Promise<void>;
}

/** Apply only this tab's edits. Never resurrect a row that was removed elsewhere,
 * or let a stale status refresh erase a session, completed checksums or receipt. */
function mergeQueue(current: BrowserUploadItem[], { changed, added, removed }: QueueChanges): BrowserUploadItem[] {
    const rows = new Map(current.map(item => [item.id, item]));
    for (const id of removed) rows.delete(id);
    for (const item of changed) {
        const latest = rows.get(item.id);
        if (!latest) {
            if (added.has(item.id)) rows.set(item.id, item);
            continue;
        }
        if (['success', 'expired', 'cancelled'].includes(latest.status) && latest.status !== item.status) continue;
        rows.set(item.id, {
            ...item, sessionId: item.sessionId ?? latest.sessionId, expiresAt: item.expiresAt ?? latest.expiresAt,
            checksums: { ...latest.checksums, ...item.checksums },
            completedBytes: Math.max(item.completedBytes, latest.completedBytes),
            progressBytes: Math.max(item.completedBytes, latest.completedBytes),
        });
    }
    return [...rows.values()];
}

// In-memory adapters share a single JS context. IndexedDB performs the same
// merge atomically across tabs inside its read/write transaction.
const pending = new WeakMap<UploadQueuePersistence, Promise<void>>();
export function persistQueueChanges(adapter: UploadQueuePersistence, owner: string, changes: QueueChanges) {
    if (adapter.merge) return adapter.merge(owner, changes);
    const write = (pending.get(adapter) ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (!adapter.save) throw new Error('Browser storage unavailable.');
        await adapter.save(owner, mergeQueue(await adapter.load(owner), changes));
    });
    pending.set(adapter, write);
    return write;
}
let database: Promise<IDBDatabase> | undefined;
function openDatabase(): Promise<IDBDatabase> {
    database ??= new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('Browser storage unavailable.')); return; }
        const request = indexedDB.open('callery-upload-queue', 1);
        request.onupgradeneeded = () => { request.result.createObjectStore('queues'); };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Upload storage is blocked by another tab.'));
        request.onsuccess = () => resolve(request.result);
    });
    return database;
}

export const uploadQueuePersistence: UploadQueuePersistence = {
    async load(owner) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const request = db.transaction('queues', 'readonly').objectStore('queues').get(owner);
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const value: unknown = request.result;
                resolve(decodeUploadQueue(value));
            };
        });
    },
    async merge(owner, changes) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction('queues', 'readwrite');
            const queues = transaction.objectStore('queues');
            const read = queues.get(owner);
            read.onsuccess = () => {
                queues.put(mergeQueue(decodeUploadQueue(read.result), changes), owner);
            };
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('Browser storage write interrupted.'));
        });
    },
};
