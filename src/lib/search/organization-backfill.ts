import { ObjectId, type Db, type Filter } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { PASSAGES_COLLECTION, passageMetadata, syncGenerationMetadata, type RecordingPassage } from './passages';

export type OrganizationBackfillOptions = { apply?: boolean; batchSize?: number; after?: string; limit?: number };

/** Metadata only: never modifies recordings, embeddings, text, receipts or publication state. */
export async function backfillRecordingOrganization(db: Db, options: OrganizationBackfillOptions = {}) {
    const batchSize = options.batchSize ?? 100;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new Error('batch-size must be an integer from 1 to 1000.');
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000_000)) throw new Error('limit must be an integer from 1 to 1000000.');
    if (options.after !== undefined && !/^[a-f\d]{24}$/i.test(options.after)) throw new Error('after must be a recording ObjectId.');
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const passages = db.collection<RecordingPassage>(PASSAGES_COLLECTION);
    const result = { mode: options.apply ? 'apply' : 'dry-run', scanned: 0, generationsNeedingUpdate: 0,
        passagesNeedingUpdate: 0, generationsUpdated: 0, skippedChanged: 0, failed: 0 };
    let after = options.after ? new ObjectId(options.after) : undefined;
    while (result.scanned < (options.limit ?? Infinity)) {
        const filter: Filter<Recording> = { ...(after ? { _id: { $gt: after } } : {}), authSubject: { $type: 'string' }, 'searchIndex.generation': { $type: 'string' } };
        const rows = await recordings.find(filter, { projection: { _id: 1, authSubject: 1, contactId: 1, recordedAt: 1,
            isArchived: 1, isStarred: 1, tags: 1, 'searchIndex.generation': 1 } }).sort({ _id: 1 })
            .limit(Math.min(batchSize, (options.limit ?? Infinity) - result.scanned)).toArray();
        if (!rows.length) break;
        for (const recording of rows) {
            after = recording._id;
            result.scanned++;
            const generation = recording.searchIndex?.generation;
            if (!generation) { result.skippedChanged++; continue; }
            try {
                const metadata = passageMetadata(recording);
                const needed = await passages.countDocuments({ owner: recording.authSubject, recordingId: recording._id.toString(), generation,
                    $or: Object.entries(metadata).map(([key, value]) => ({ [key]: { $ne: value } })) });
                if (!needed) continue;
                result.generationsNeedingUpdate++;
                result.passagesNeedingUpdate += needed;
                if (!options.apply) continue;
                // Re-read live ownership/generation and metadata inside the same
                // bounded read/write/recheck loop used to publish search rows.
                await syncGenerationMetadata(recording.authSubject, recording._id.toString(), generation, db);
                result.generationsUpdated++;
            } catch {
                const live = await recordings.findOne({ _id: recording._id, authSubject: recording.authSubject, 'searchIndex.generation': generation },
                    { projection: { _id: 1 } });
                if (!live) result.skippedChanged++;
                else result.failed++;
            }
        }
    }
    return result;
}
