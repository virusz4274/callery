import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '../types';
import { getTeamSettings } from '@/lib/team-policy';
import type { Db, ObjectId } from 'mongodb';
import type { User } from '../types';

const POLICY_DAYS: Record<string, number> = {
    '3m': 90,
    '6m': 180,
    '1y': 365,
};

const retentionPolicies = Object.keys(POLICY_DAYS);

export async function retentionCandidates(db: Db, after?: ObjectId, limit = 20) {
    const team = await getTeamSettings(db);
    if (team.enabled && !POLICY_DAYS[team.retentionPolicy]) return [];
    return db.collection<User>(Collections.USERS).find({
        ...(after ? { _id: { $gt: after } } : {}),
        ...(team.enabled ? {} : { 'storageSettings.deletionPolicy': { $in: retentionPolicies } }),
    }).sort({ _id: 1 }).limit(limit).project<Pick<User, '_id' | 'authSubject'>>({ _id: 1, authSubject: 1 }).toArray();
}

export async function recordingRetentionCutoff(db: Db, authSubject: string, now: Date) {
    const team = await getTeamSettings(db);
    const user = await db.collection<User>(Collections.USERS).findOne({ authSubject }, { projection: { _id: 1, 'storageSettings.deletionPolicy': 1 } });
    if (!user) return null;
    const days = POLICY_DAYS[team.enabled ? team.retentionPolicy : user.storageSettings?.deletionPolicy];
    return days ? new Date(now.valueOf() - days * 86_400_000) : null;
}

/**
 * Get recordings that should be deleted based on user deletion policies.
 * Returns recordings grouped by authSubject for batch processing.
 */
export async function getExpiredRecordings(
    batchSize: number = 100
): Promise<{ authSubject: string; recordings: Recording[] }[]> {
    const db = await getMongoDb();
    const now = new Date();
    const team = await getTeamSettings();
    if (team.enabled && team.retentionPolicy === 'never') return [];

    const usersWithPolicies = await db
        .collection<{
            authSubject: string;
            storageSettings: { deletionPolicy: string };
        }>(Collections.USERS)
        .find(team.enabled ? {} : {
            'storageSettings.deletionPolicy': { $in: ['3m', '6m', '1y'] },
        })
        .project({ authSubject: 1, 'storageSettings.deletionPolicy': 1 })
        .toArray();

    const results: { authSubject: string; recordings: Recording[] }[] = [];

    for (const user of usersWithPolicies) {
        const policy = team.enabled ? team.retentionPolicy : user.storageSettings.deletionPolicy;
        const days = POLICY_DAYS[policy];

        if (!days) {
            continue;
        }

        const cutoffDate = new Date(now);
        cutoffDate.setDate(cutoffDate.getDate() - days);

        const expiredRecordings = await db
            .collection<Recording>(Collections.RECORDINGS)
            .find({
                authSubject: user.authSubject,
                recordedAt: { $lt: cutoffDate },
            })
            .limit(batchSize)
            .toArray();

        if (expiredRecordings.length > 0) {
            results.push({
                authSubject: user.authSubject,
                recordings: expiredRecordings,
            });
        }
    }

    return results;
}
