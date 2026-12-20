'use client';

import { decodeUploadQueue, type BrowserUploadItem } from './browser-uploads-contract';

interface QueueChanges {
    changed: BrowserUploadItem[];
    previous: Map<string, BrowserUploadItem>;
    removed: Set<string>;
}

type QueueUpdate = (current: BrowserUploadItem[]) => BrowserUploadItem[];
export interface UploadQueuePersistence {
    load(owner: string): Promise<BrowserUploadItem[]>;
    update?(owner: string, transform: QueueUpdate): Promise<void>;
    save?(owner: string, items: BrowserUploadItem[]): Promise<void>;
}

/** Apply only this tab's edits. Never resurrect a row that was removed elsewhere,
 * or let a stale status refresh erase a session, completed checksums or receipt. */
function mergeQueue(current: BrowserUploadItem[], { changed, previous, removed }: QueueChanges): BrowserUploadItem[] {
    const rows = new Map(current.map(item => [item.id, item]));
    for (const id of removed) rows.delete(id);
    for (const item of changed) {
        const latest = rows.get(item.id);
        if (!latest) {
            if (!previous.has(item.id)) rows.set(item.id, item);
            continue;
        }
        if (['success', 'expired', 'cancelled'].includes(latest.status) && latest.status !== item.status) continue;
        // Only the writer that observed a rejected initialization can rotate
        // its key. Stale progress must not undo the rotation or a startup claim.
        const rotating = latest.requestKey !== item.requestKey;
        if (rotating && (latest.sessionId || previous.get(item.id)?.requestKey !== latest.requestKey)) continue;
        rows.set(item.id, {
            ...item, sessionId: item.sessionId ?? latest.sessionId, expiresAt: item.expiresAt ?? latest.expiresAt,
            initializationStarted: rotating ? item.initializationStarted : latest.initializationStarted || item.initializationStarted,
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
function updateQueue(adapter: UploadQueuePersistence, owner: string, transform: QueueUpdate) {
    if (adapter.update) return adapter.update(owner, transform);
    const write = (pending.get(adapter) ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (!adapter.save) throw new Error('Browser storage unavailable.');
        await adapter.save(owner, transform(await adapter.load(owner)));
    });
    pending.set(adapter, write);
    return write;
}
export function persistQueueChanges(adapter: UploadQueuePersistence, owner: string, changes: QueueChanges) {
    return updateQueue(adapter, owner, items => mergeQueue(items, changes));
}

/** Order startup against cancellation before either tab makes a request. A
 * started row must be reconciled with the server using its durable key. */
export async function claimQueueItem(adapter: UploadQueuePersistence, owner: string, id: string, action: 'start' | 'cancel') {
    let claimed: BrowserUploadItem | undefined;
    await updateQueue(adapter, owner, items => items.map(item => {
        if (item.id !== id) return item;
        claimed = item;
        if (!item.sessionId && !item.initializationStarted && !['success', 'expired', 'cancelled'].includes(item.status)) {
            claimed = action === 'start' ? { ...item, initializationStarted: true } : { ...item, status: 'cancelled', error: undefined };
        }
        return claimed;
    }));
    return claimed;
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
    async update(owner, transform) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction('queues', 'readwrite');
            const queues = transaction.objectStore('queues');
            const read = queues.get(owner);
            read.onsuccess = () => {
                queues.put(transform(decodeUploadQueue(read.result)), owner);
            };
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('Browser storage write interrupted.'));
        });
    },
};
