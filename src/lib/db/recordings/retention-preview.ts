import 'server-only';
import { createHmac } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { Db } from 'mongodb';
import { getAuthSecret } from '@/lib/auth/config';
import { Collections } from '@/lib/mongodb';
import { retentionCutoff, type TeamRetentionPolicy } from '@/lib/team-config';

const audience = 'callery:team-retention-preview:v1';

function signingKey() {
    return createHmac('sha256', getAuthSecret()).update(audience).digest();
}

async function affectedRecordings(db: Db, cutoff: Date) {
    const result = await db.collection(Collections.RECORDINGS).aggregate<{ count: number; bytes: number }>([
        { $match: { recordedAt: { $lt: cutoff }, apiDeletion: { $exists: false } } },
        { $group: { _id: '$authSubject', count: { $sum: 1 }, bytes: { $sum: '$fileSize' } } },
        // Both retention runners process owners with profiles, including offboarded employees.
        { $lookup: { from: Collections.USERS, localField: '_id', foreignField: 'authSubject', as: 'owner' } },
        { $match: { 'owner.0': { $exists: true } } },
        { $group: { _id: null, count: { $sum: '$count' }, bytes: { $sum: '$bytes' } } },
    ], { maxTimeMS: 10_000 }).next();
    return { count: result?.count ?? 0, bytes: result?.bytes ?? 0 };
}

export async function createTeamRetentionPreview(db: Db, actor: string, current: TeamRetentionPolicy, proposed: TeamRetentionPolicy) {
    const cutoff = retentionCutoff(proposed, new Date());
    if (!cutoff) throw new Error('Choose a timed retention policy to review.');
    const affected = await affectedRecordings(db, cutoff);
    const token = await new SignJWT({ current, proposed, cutoff: cutoff.getTime(), ...affected })
        .setProtectedHeader({ alg: 'HS256' }).setAudience(audience).setSubject(actor)
        .setExpirationTime('5m').sign(signingKey());
    return { ...affected, cutoff: cutoff.toISOString(), token };
}

export async function requireTeamRetentionPreview(db: Db, actor: string, current: TeamRetentionPolicy, proposed: TeamRetentionPolicy, token?: string) {
    if (typeof token !== 'string' || token.length > 1024) throw new Error('Review the retention impact before saving.');
    const { payload } = await jwtVerify(token, signingKey(), {
        algorithms: ['HS256'], audience, subject: actor, requiredClaims: ['exp'],
    }).catch(() => { throw new Error('The retention preview expired or could not be verified. Close this dialog and review the impact again.'); });
    if (payload.current !== current || payload.proposed !== proposed || typeof payload.cutoff !== 'number') {
        throw new Error('The retention policy changed. Reload company settings and review the impact again.');
    }
    const cutoff = new Date(payload.cutoff);
    const affected = await affectedRecordings(db, cutoff);
    if (affected.count !== payload.count || affected.bytes !== payload.bytes) {
        throw new Error('The archive changed since the preview. Close this dialog and review the impact again.');
    }
    return { ...affected, cutoff: cutoff.toISOString() };
}
