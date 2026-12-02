import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '../types';
import type { Db } from 'mongodb';
import { createHash } from 'node:crypto';
import { mutateBillingAccount } from '@/lib/billing-runtime/account-ledger';
import { capturePostpaidStorageOpening } from '@/lib/billing-runtime/local-usage-ledger';

/**
 * Decrement the user's storage used counter.
 */
export async function decrementStorageUsed(authSubject: string, bytes: number, database?: Db): Promise<void> {
    const db = database || await getMongoDb();

    const updated = await db.collection<User>(Collections.USERS).updateOne(
        { authSubject, 'localBilling.terms.postpaid': { $ne: true } },
        [{ $set: {
            storageUsed: { $max: [0, { $subtract: ['$storageUsed', bytes] }] },
            updatedAt: new Date(),
        } }]
    );
    if (updated.matchedCount || !await db.collection<User>(Collections.USERS).findOne({ authSubject, 'localBilling.terms.postpaid': true }, { projection: { _id: 1 } })) return;
    await mutateBillingAccount(authSubject, (account, user) => {
        capturePostpaidStorageOpening(account, user, new Date());
        user.storageUsed = Math.max(0, user.storageUsed - bytes);
    }, db);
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
