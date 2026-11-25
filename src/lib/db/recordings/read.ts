import { ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { toRecordingResponse, toRecordingListResponse, toRecordingStatusResponse, type RecordingListRow } from '../converters';
import { findUserByAuthSubject } from '../users';
import type { Recording, RecordingResponse } from '../types';
import { hydrateRecordingContacts } from './hydrate-contacts';
import { buildRecordingsQuery, buildRecordingsSort } from './query-utils';
import type { RecordingCountOptions, RecordingExportCursor, RecordingQueryOptions } from './types';
import { RECORDING_LIST_PROJECTION, RECORDING_STATUS_PROJECTION } from './list-projection';

/**
 * Get all recordings for a user.
 */
export async function getRecordingsByUser(
    authSubject: string,
    options?: RecordingQueryOptions
): Promise<Recording[]> {
    const db = await getMongoDb();

    const recordings = await db
        .collection<Recording>(Collections.RECORDINGS)
        .find(buildRecordingsQuery(authSubject, options))
        .sort(buildRecordingsSort(options))
        .skip(options?.skip || 0)
        .limit(options?.limit || 100)
        .toArray();
    return hydrateRecordingContacts(authSubject, recordings);
}

/**
 * Get a deterministic page of recordings for export processing.
 * Uses a cursor to avoid skip/limit scalability issues on large datasets.
 */
export async function getRecordingsPageForExport(
    authSubject: string,
    limit: number,
    cursor?: RecordingExportCursor,
    compact = false,
): Promise<Recording[]> {
    const db = await getMongoDb();
    const query: Record<string, unknown> = { authSubject };

    if (cursor) {
        query.$or = [
            { recordedAt: { $gt: cursor.recordedAt } },
            {
                recordedAt: cursor.recordedAt,
                _id: { $gt: new ObjectId(cursor.id) },
            },
        ];
    }

    return db
        .collection<Recording>(Collections.RECORDINGS)
        .find(query, compact ? { projection: {
            authSubject: 1, r2Key: 1, contactId: 1, contactName: 1, phoneNumber: 1, fileName: 1,
            standardizedDisplayName: 1, fileSize: 1, mimeType: 1, duration: 1, transcriptionStatus: 1,
            fullTranscript: 1, summary: 1, speakerNames: 1, derivedContentStale: 1, languageCode: 1,
            transcriptionProvider: 1, transcriptionModel: 1, tags: 1, isStarred: 1, isArchived: 1,
            'integration.source': 1, 'integration.externalId': 1, 'integration.metadata': 1,
            recordedAt: 1, createdAt: 1, updatedAt: 1,
        } } : undefined)
        .sort({ recordedAt: 1, _id: 1 })
        .limit(limit)
        .toArray();
}

/**
 * Count all recordings for export, including archived entries.
 */
export async function countRecordingsForExport(authSubject: string): Promise<number> {
    const db = await getMongoDb();
    return db.collection<Recording>(Collections.RECORDINGS).countDocuments({ authSubject });
}

/**
 * Get a single recording by ID.
 */
export async function getRecordingById(recordingId: string, authSubject: string): Promise<Recording | null> {
    const db = await getMongoDb();

    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({
        _id: new ObjectId(recordingId),
        authSubject,
    });
    return recording ? (await hydrateRecordingContacts(authSubject, [recording]))[0] : null;
}

/**
 * Get multiple recordings by ID for a specific user.
 */
export async function getRecordingsByIds(recordingIds: string[], authSubject: string): Promise<Recording[]> {
    const objectIds = recordingIds
        .filter((recordingId) => ObjectId.isValid(recordingId))
        .map((recordingId) => new ObjectId(recordingId));

    if (objectIds.length === 0) {
        return [];
    }

    const db = await getMongoDb();
    const recordings = await db.collection<Recording>(Collections.RECORDINGS).find({
        _id: { $in: objectIds },
        authSubject,
    }).toArray();
    return hydrateRecordingContacts(authSubject, recordings);
}

/**
 * Get recordings for API response (without signed URLs).
 */
export async function getRecordingsForApi(
    authSubject: string,
    options?: RecordingQueryOptions
): Promise<RecordingResponse[]> {
    const recordings = await getRecordingsByUser(authSubject, options);
    return recordings.map((recording) => toRecordingResponse(recording));
}

export async function getRecordingsForList(authSubject: string, options: RecordingQueryOptions): Promise<RecordingResponse[]> {
    const db = await getMongoDb();
    const rows = await db.collection<Recording>(Collections.RECORDINGS).aggregate<RecordingListRow>([
        { $match: buildRecordingsQuery(authSubject, options) },
        { $sort: { ...buildRecordingsSort(options), _id: options.sortOrder === 'asc' ? 1 : -1 } },
        { $skip: options.skip || 0 },
        { $limit: options.limit || 100 },
        { $project: RECORDING_LIST_PROJECTION },
    ]).toArray();
    return (await hydrateRecordingContacts(authSubject, rows)).map(toRecordingListResponse);
}

export async function getOwnedRecordingStatuses(authSubject: string, ids: string[]) {
    const db = await getMongoDb();
    const rows = await db.collection<Recording>(Collections.RECORDINGS).aggregate<RecordingListRow>([
        { $match: { authSubject, _id: { $in: ids.map(id => new ObjectId(id)) } } },
        { $project: RECORDING_STATUS_PROJECTION },
    ]).toArray();
    return rows.map(toRecordingStatusResponse);
}

/**
 * Count recordings for a user.
 */
export async function countRecordingsByUser(
    authSubject: string,
    options?: RecordingCountOptions
): Promise<number> {
    const db = await getMongoDb();
    return db.collection(Collections.RECORDINGS).countDocuments(buildRecordingsQuery(authSubject, options));
}

/**
 * Get total duration of all recordings for a user.
 */
export async function getTotalDurationByUser(authSubject: string): Promise<number> {
    const user = await findUserByAuthSubject(authSubject);
    return user?.totalDuration || 0;
}
