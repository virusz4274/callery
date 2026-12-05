import { ObjectId, type Db } from 'mongodb';
import { Collections, getMongoDb } from './mongodb';
import { findUserByAuthSubject } from './db/users/lookup';
import { hydrateRecordingContacts } from './db/recordings/hydrate-contacts';
import type { Recording, User } from './db/types';
import { toRecordingStatusResponse, type RecordingListRow } from './db/converters';
import { RECORDING_STATUS_PROJECTION } from './db/recordings/list-projection';
import { canDeleteTeamRecording, type TeamSettings } from './team-config';
import { getTeamSettings } from './team-settings';
import { revokeAccountCredentials } from './account-revocation';
import { recordCompanyArchiveAccess } from './company-archive-audit';

export { getTeamSettings } from './team-settings';

async function getRecordingAccess(id: string, actorSubject: string) {
    if (!ObjectId.isValid(id)) return null;
    const db = await getMongoDb();
    const [team, actor] = await Promise.all([getTeamSettings(), db.collection<User>(Collections.USERS).findOne({ authSubject: actorSubject }, {
        projection: { authSubject: 1, email: 1, role: 1, disabled: 1, 'softDelete.isDeleted': 1, teamInvitationPending: 1 },
    })]);
    if (!actor || actor.disabled || actor.softDelete?.isDeleted || actor.teamInvitationPending) return null;
    const companyAdmin = team.enabled && actor.role === 'admin' ? actor : null;
    const scope = companyAdmin ? {} : { authSubject: actorSubject };
    return { collection: db.collection<Recording>(Collections.RECORDINGS), filter: { _id: new ObjectId(id), ...scope }, team, companyAdmin };
}

/** Caller identity must come from the authenticated session, never an input field. */
export async function getRecordingForActor(id: string, actorSubject: string, auditChannel?: 'browser' | 'recording-api'): Promise<Recording | null> {
    const access = await getRecordingAccess(id, actorSubject);
    const recording = await access?.collection.findOne(access.filter);
    if (!recording) return null;
    const [hydrated] = await hydrateRecordingContacts(recording.authSubject, [recording]);
    if (auditChannel && access?.companyAdmin) {
        await recordCompanyArchiveAccess(access.companyAdmin, recording.authSubject, 'COMPANY_RECORDING_VIEW', id, { channel: auditChannel });
    }
    return hydrated;
}

export async function getRecordingPlaybackForActor(id: string, actorSubject: string) {
    const access = await getRecordingAccess(id, actorSubject);
    if (!access) return null;
    const recording = await access.collection.findOne<Pick<Recording, 'r2Key' | 'authSubject'>>(access.filter, {
        projection: { _id: 0, r2Key: 1, authSubject: 1 },
    });
    if (!recording) return null;
    return { ...recording, lifetime: await playbackUrlLifetime(access.team), companyAdmin: access.companyAdmin };
}

export async function getRecordingStatusForActor(id: string, actorSubject: string) {
    const access = await getRecordingAccess(id, actorSubject);
    if (!access) return null;
    const recording = await access.collection.aggregate<RecordingListRow>([
        { $match: access.filter }, { $project: RECORDING_STATUS_PROJECTION },
    ]).next();
    return recording ? toRecordingStatusResponse(recording) : null;
}

export async function assertRecordingDeletionAllowed(actorSubject: string): Promise<void> {
    const [team, actor] = await Promise.all([getTeamSettings(), findUserByAuthSubject(actorSubject)]);
    if (!actor || actor.disabled || actor.softDelete?.isDeleted || actor.teamInvitationPending) throw new Error('Unauthorized');
    if (!canDeleteTeamRecording(team, actor.role)) throw new Error('Only the company administrator can delete backed-up recordings.');
}

export async function resolveExportSubject(actorSubject: string, targetUserId?: string): Promise<string> {
    const actor = await findUserByAuthSubject(actorSubject);
    if (!actor || actor.disabled || actor.softDelete?.isDeleted || actor.teamInvitationPending) throw new Error('Unauthorized');
    if (!targetUserId) return actorSubject;
    const team = await getTeamSettings();
    if (!team.enabled || actor.role !== 'admin') throw new Error('Unauthorized');
    if (!ObjectId.isValid(targetUserId)) throw new Error('Invalid employee');
    const db = await getMongoDb();
    const target = await db.collection<User>(Collections.USERS).findOne({ _id: new ObjectId(targetUserId) });
    if (!target) throw new Error('Employee not found');
    return target.authSubject;
}

export async function playbackUrlLifetime(team?: TeamSettings): Promise<number> {
    return (team ?? await getTeamSettings()).enabled ? 300 : 3600;
}

/** Serialise access changes and activation on standalone MongoDB, without transactions. */
export async function withTeamAccessLock<T>(work: () => Promise<T>, database?: Db): Promise<T> {
    const db = database || await getMongoDb();
    // An uninitialised personal database cannot activate team mode.
    if (!await db.collection(Collections.SYSTEM_SETTINGS).findOne({})) return work();
    const token = new ObjectId().toString();
    const now = new Date();
    const locked = await db.collection(Collections.SYSTEM_SETTINGS).findOneAndUpdate({
        $or: [{ teamAccessLock: { $exists: false } }, { 'teamAccessLock.until': { $lte: now } }],
    }, { $set: { teamAccessLock: { token, until: new Date(now.getTime() + 60_000) } } });
    if (!locked) throw new Error('Another access change is in progress. Please retry.');
    const heartbeat = setInterval(() => {
        void db.collection(Collections.SYSTEM_SETTINGS).updateOne({ 'teamAccessLock.token': token }, {
            $set: { 'teamAccessLock.until': new Date(Date.now() + 60_000) },
        }).catch(() => { /* Retry on the next tick; an abandoned lease expires automatically. */ });
    }, 20_000);
    heartbeat.unref();
    try { return await work(); }
    finally {
        clearInterval(heartbeat);
        await db.collection(Collections.SYSTEM_SETTINGS).updateOne({ 'teamAccessLock.token': token }, { $unset: { teamAccessLock: '' } });
    }
}

export async function assertNotLastAdmin(user: User, database?: Db): Promise<void> {
    if (user.role !== 'admin' || user.disabled || user.softDelete?.isDeleted) return;
    const db = database || await getMongoDb();
    const remaining = await db.collection<User>(Collections.USERS).countDocuments({
        role: 'admin', disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        teamInvitationPending: { $ne: true }, _id: { $ne: user._id },
    });
    if (!remaining) throw new Error('Keep at least one active administrator.');
}

export async function revokeUserSessions(subject: string, database?: Db): Promise<void> {
    const db = database || await getMongoDb();
    const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: subject });
    if (!user?.accessRevokedAt) throw new Error('Persist account revocation before removing credentials.');
    await revokeAccountCredentials(db, subject, user.accessRevokedAt);
}
