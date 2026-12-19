import type { Db, Filter } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';

export const GOOGLE_SYNC_STALE_AFTER_MS = 15 * 60 * 1000;

export class GoogleSyncConflictError extends Error {
    constructor() {
        super('A Google Contacts sync is saving or the connection changed. Refresh and try again.');
    }
}

export function activeAttempt(attemptId: string): Filter<User> {
    return { 'googleSync.status': 'syncing', 'googleSync.attemptId': attemptId };
}

export function publicationIdle(): Filter<User> {
    return { $or: [{ 'googleSync.publishingUntil': { $exists: false } }, { 'googleSync.publishingUntil': { $lte: new Date() } }] };
}

/** Disconnect can invalidate an in-flight download. Serialize the shorter publication
 * phase against disconnect, reconnect and stale-attempt recovery. */
export async function claimContactPublication(db: Db, authSubject: string, attemptId: string) {
    let renewAt = 0;
    const ensureCurrent = async () => {
        const now = Date.now();
        if (now < renewAt) return;
        const result = await db.collection<User>(Collections.USERS).updateOne({
            authSubject, ...activeAttempt(attemptId),
            'googleSync.publishingUntil': renewAt ? { $gt: new Date(now) } : { $exists: false },
        }, { $set: { 'googleSync.publishingUntil': new Date(now + GOOGLE_SYNC_STALE_AFTER_MS) } });
        if (!result.matchedCount) throw new GoogleSyncConflictError();
        renewAt = now + GOOGLE_SYNC_STALE_AFTER_MS / 2;
    };
    await ensureCurrent();
    return ensureCurrent;
}
