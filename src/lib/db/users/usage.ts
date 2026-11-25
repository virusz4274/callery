import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '../types';
import type { Db } from 'mongodb';
import { createHash } from 'node:crypto';

/**
 * Decrement the user's storage used counter.
 */
export async function decrementStorageUsed(authSubject: string, bytes: number, database?: Db): Promise<void> {
    const db = database || await getMongoDb();

    await db.collection<User>(Collections.USERS).updateOne(
        { authSubject },
        [{ $set: {
            storageUsed: { $max: [0, { $subtract: ['$storageUsed', bytes] }] },
            updatedAt: new Date(),
        } }]
    );
}

/** Count a self-hosted transcription once using its dispatcher attempt. */
export async function incrementTranscriptionUsed(authSubject: string, seconds: number, receiptId: string, database?: Db): Promise<void> {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const db = database || await getMongoDb();
    const receipt = createHash('sha256').update(receiptId).digest('hex');
    await db.collection<User>(Collections.USERS).updateOne(
        { authSubject, [`transcriptionReceipts.${receipt}`]: { $exists: false } },
        { $inc: { transcriptionUsed: Math.ceil(seconds) }, $set: { updatedAt: new Date(), [`transcriptionReceipts.${receipt}`]: new Date() } },
    );
}

/**
 * Set the user's contact count to an exact value.
 */
export async function setContactCount(authSubject: string, totalContacts: number): Promise<void> {
    const db = await getMongoDb();

    await db.collection<User>(Collections.USERS).updateOne(
        { authSubject },
        {
            $set: {
                totalContacts,
                updatedAt: new Date(),
            },
        }
    );
}

/**
 * Update the user's recording statistics.
 */
export async function updateUserRecordingStats(
    authSubject: string,
    change: { count: number; duration: number }
): Promise<void> {
    const db = await getMongoDb();

    await db.collection<User>(Collections.USERS).updateOne(
        { authSubject },
        {
            $inc: {
                totalRecordings: change.count,
                totalDuration: change.duration,
            },
            $set: { updatedAt: new Date() },
        }
    );
}
