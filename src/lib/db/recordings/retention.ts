import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '../types';
import { getTeamSettings } from '@/lib/team-settings';
import type { Db, ObjectId } from 'mongodb';
import type { User } from '../types';
import { retentionCutoff, TeamRetentionPolicySchema } from '@/lib/team-config';

const retentionPolicies = TeamRetentionPolicySchema.options.filter(policy => policy !== 'never');

export async function retentionCandidates(db: Db, after?: ObjectId, limit = 20) {
    const team = await getTeamSettings(db);
    if (team.enabled && !retentionCutoff(team.retentionPolicy, new Date())) return [];
    return db.collection<User>(Collections.USERS).find({
        ...(after ? { _id: { $gt: after } } : {}),
        ...(team.enabled ? {} : { 'storageSettings.deletionPolicy': { $in: retentionPolicies } }),
    }).sort({ _id: 1 }).limit(limit).project<Pick<User, '_id' | 'authSubject'>>({ _id: 1, authSubject: 1 }).toArray();
}

export async function recordingRetentionCutoff(db: Db, authSubject: string, now: Date) {
    const team = await getTeamSettings(db);
    const user = await db.collection<User>(Collections.USERS).findOne({ authSubject }, { projection: { _id: 1, 'storageSettings.deletionPolicy': 1 } });
    if (!user) return null;
    return retentionCutoff(team.enabled ? team.retentionPolicy : user.storageSettings?.deletionPolicy, now);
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
            'storageSettings.deletionPolicy': { $in: retentionPolicies },
        })
        .project({ authSubject: 1, 'storageSettings.deletionPolicy': 1 })
        .toArray();

    const results: { authSubject: string; recordings: Recording[] }[] = [];

    for (const user of usersWithPolicies) {
        const policy = team.enabled ? team.retentionPolicy : user.storageSettings.deletionPolicy;
        const cutoffDate = retentionCutoff(policy, now);
        if (!cutoffDate) continue;

        const expiredRecordings = await db
            .collection<Recording>(Collections.RECORDINGS)
            .find({
                authSubject: user.authSubject,
                recordedAt: { $lt: cutoffDate },
                apiDeletion: { $exists: false },
                $or: [{ retentionRetryAt: { $exists: false } }, { retentionRetryAt: { $lte: now } }],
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
