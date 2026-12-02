import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { normalizeContactName } from '@/lib/db/contacts/normalize';
import { Collections } from '@/lib/mongodb';
import { ApiError } from './contracts';
import { integrationDb } from './database';
import { requireScope, type ApiActor } from './tokens';

export const ResolveRecordingContactSchema = z.object({ name: z.string().trim().min(1).max(200) }).strict();

const CANDIDATE_LIMIT = 5;

type RecordingContactCandidate = {
    _id: ObjectId;
    name: string;
    normalizedName: string;
    lastRecordedAt: Date;
};

export async function resolveRecordingContact(actor: ApiActor, raw: unknown) {
    requireScope(actor, 'recordings:read');
    const input = ResolveRecordingContactSchema.safeParse(raw);
    if (!input.success) throw new ApiError(400, 'invalid_query', 'Enter a contact name of 1–200 characters.');

    const normalizedName = normalizeContactName(input.data.name);
    const prefix = normalizedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const authSubject = actor.principal.owner;
    const db = await integrationDb();
    const matches = await db.collection(Collections.CONTACTS).aggregate<RecordingContactCandidate>([
        { $match: { authSubject, normalizedName: { $regex: `^${prefix}` } } },
        { $sort: { normalizedName: 1, _id: 1 } },
        { $lookup: {
            from: Collections.RECORDINGS,
            localField: '_id',
            foreignField: 'contactId',
            pipeline: [
                { $match: { authSubject } },
                { $sort: { recordedAt: -1, _id: -1 } },
                { $limit: 1 },
                { $project: { _id: 0, recordedAt: 1 } },
            ],
            as: 'latestRecording',
        } },
        { $unwind: '$latestRecording' },
        { $limit: CANDIDATE_LIMIT + 1 },
        { $project: { name: 1, normalizedName: 1, lastRecordedAt: '$latestRecording.recordedAt' } },
    ], { collation: { locale: 'simple' } }).toArray();

    const exact = matches.filter(match => match.normalizedName === normalizedName);
    const candidates = exact.length ? exact : matches;
    return {
        status: candidates.length === 0 ? 'not_found' as const : candidates.length === 1 ? 'matched' as const : 'ambiguous' as const,
        contacts: candidates.slice(0, CANDIDATE_LIMIT).map(({ _id, name, lastRecordedAt }) => ({
            contactId: _id.toString(), name, lastRecordedAt: lastRecordedAt.toISOString(),
        })),
        hasMore: candidates.length > CANDIDATE_LIMIT,
    };
}
