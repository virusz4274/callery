import { randomUUID } from 'node:crypto';
import { ObjectId, MongoServerError, type Db } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { Recording, Contact, User } from '@/lib/db/types';
import { prepareUploadContext, type PreparedUploadContext } from '@/app/actions/upload/prepare-upload-context';
import { findContactById, findContactByName, findContactByPhone } from '@/lib/db/contacts';
import { buildRecordingDisplayName } from '@/lib/recording-label';
import { generateRecordingKey } from '@/lib/r2';
import { buildRecordingWriteData } from '@/lib/db/recordings/write';
import { getTeamSettings } from '@/lib/team-policy';
import { IntegrationCollections, integrationDb } from './database';
import { ApiError, PART_BYTES, SESSION_MS, fingerprint, type UploadInput } from './contracts';
import { activeIntegration, type ApiActor } from './tokens';
import { accountUpload, releaseUpload, reserveUpload } from './accounting';
import { ingestionStorage } from './storage';
import { enqueueTranscription } from './jobs';
import { parseRecordingFilename, parseUploadContactFromFilename } from '@/lib/utils/filename-parser';
import { checkStorageAccess } from '@/lib/access-control';
import { billingEnabled, transcriptionProvider } from '@/lib/config';
import { automaticTranscriptionProvider } from '@/lib/transcription/long-recordings';
import { isKnownAudioDuration } from '@/lib/utils/billing';
import { hasAcceptedTrialUpload } from '@/lib/billing-runtime/local-usage-ledger';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { directUploadLengthsVerified } from './upload-policy';

export const UPLOAD_MAINTENANCE_RETRY_MS = 60_000;

export interface UploadSession {
    _id: string; owner: string; integrationId: string; requestKey?: string; fingerprint: string;
    input: UploadInput; prepared: PreparedUploadContext;
    mode: 'direct' | 'simple' | 'mobile' | 'browser'; state: 'initializing' | 'uploading' | 'finalizing' | 'completed' | 'cancelled' | 'expired';
    stagingKey: string; finalKey: string; storageUploadId?: string; recordingId?: string;
    createdAt: Date; expiresAt: Date; leaseUntil: Date; leaseOwner?: string;
    cleanupPending: boolean; errorCode?: string; autoQueued?: boolean;
    verifiedDuration?: number;
    completedAt?: Date;
    receiptCompacted?: boolean | null;
    maintenanceRetryAt?: Date;
    /** Persisted before any upload URL is issued; recovery must preserve this hold. */
    bulkImportId?: string;
}
export function uploadResponse(session: UploadSession, parts?: unknown[]) {
    return { id: session._id, state: session.state, fileSize: session.input.fileSize, partSize: PART_BYTES, partCount: Math.ceil(session.input.fileSize / PART_BYTES), expiresAt: session.expiresAt.toISOString(), recordingId: session.recordingId ?? null,
        ...(session.bulkImportId && { bulkImportId: session.bulkImportId }),
        ...(parts ? { parts } : {}), ...(session.errorCode ? { errorCode: session.errorCode } : {}) };
}
/** Both preparation and completion use the original caller fields. Never infer
 * which number was called from the order of a contact's numbers. */
export async function currentUploadCaller(owner: string, input: UploadInput, prepared: PreparedUploadContext, db: Db) {
    const parsed = parseUploadContactFromFilename(input.fileName);
    const phone = input.phoneNumber ?? parsed.phoneNumber;
    const name = input.contactName === undefined ? parsed.name : input.contactName;
    const explicit = input.contactId !== undefined;
    const byName = !explicit && input.phoneNumber === undefined && (input.contactName !== undefined || !phone);
    const contactMatchSource: Recording['contactMatchSource'] = explicit ? 'explicit' : byName && name ? 'name' : phone ? 'phone' : undefined;
    let contact: Contact | null = null;
    if (explicit) {
        if (input.contactId) contact = await findContactById(owner, input.contactId, db);
    } else if (byName && name) {
        if (prepared.contactMatchSource === 'name' && prepared.contactId && input.contactName === undefined) {
            contact = await findContactById(owner, prepared.contactId, db);
        }
        contact ??= await findContactByName(owner, name, db);
    } else if (phone) {
        contact = await findContactByPhone(owner, phone, db);
    }
    return {
        contactId: contact?._id ?? null, contactMatchSource,
        contactName: input.contactName !== undefined ? input.contactName : contact?.name ?? name,
        phoneNumber: phone ?? contact?.phoneNumbers[0] ?? 'Unknown',
        googleContactId: contact?.googleContactId,
    };
}

async function preparedContext(owner: string, input: UploadInput, db: Db) {
    const prepared = await prepareUploadContext(owner, input.fileName, input.mimeType);
    if ('error' in prepared) throw new ApiError(400, 'unsupported_file', prepared.error);
    const caller = await currentUploadCaller(owner, input, prepared, db);
    if (input.contactId && !caller.contactId) throw new ApiError(400, 'invalid_contact', 'Contact does not belong to this account.');
    prepared.contactId = caller.contactId?.toString() ?? null;
    prepared.contactMatchSource = caller.contactMatchSource === 'explicit' ? undefined : caller.contactMatchSource;
    prepared.googleContactId = caller.googleContactId;
    prepared.contactName = caller.contactName;
    prepared.phoneNumber = caller.phoneNumber;
    prepared.recordedAt = input.recordedAt ? new Date(input.recordedAt) : prepared.recordedAt;
    prepared.standardizedDisplayName = buildRecordingDisplayName(prepared, prepared.recordedAt);
    prepared.r2Key = generateRecordingKey(owner, prepared.contactId, prepared.phoneNumber, prepared.recordedAt, prepared.extension);
    return prepared;
}
type UploadPrincipal = { kind: 'integration'; owner: string; integrationId: string } | { kind: 'browser'; owner: string; integrationId: 'browser' };

export async function createUpload(actor: ApiActor, input: UploadInput, requestKey: string, mode: 'direct' | 'simple' = 'direct'): Promise<UploadSession> {
    const { bulkImportId, ...metadata } = input;
    return createPrincipalUpload({ kind: 'integration', owner: actor.principal.owner, integrationId: actor.principal.connectionId }, metadata, requestKey, mode, bulkImportId);
}

/** Browser sessions authenticate with the current instance session, never an API credential. */
export async function createBrowserUpload(owner: string, input: UploadInput, requestKey: string, bulkImportId?: string): Promise<UploadSession> {
    return createPrincipalUpload({ kind: 'browser', owner, integrationId: 'browser' }, input, requestKey, 'browser', bulkImportId);
}

async function createPrincipalUpload(principal: UploadPrincipal, input: UploadInput, requestKey: string, mode: UploadSession['mode'], bulkImportId?: string): Promise<UploadSession> {
    if (mode === 'direct' && !directUploadLengthsVerified()) throw new ApiError(503, 'direct_upload_unverified', 'Use bounded multipart-form uploads until this bucket passes signed-length verification.');
    const db = await integrationDb(); const uploads = db.collection<UploadSession>(IntegrationCollections.uploads);
    const existing = await uploads.findOne({ owner: principal.owner, integrationId: principal.integrationId, requestKey });
    const signature = fingerprint({ input, mode, ...(bulkImportId ? { bulkImportId } : {}) });
    if (bulkImportId !== undefined && !await db.collection<{ _id: string; owner: string }>('transcription_imports').findOne({ _id: bulkImportId, owner: principal.owner })) {
        throw new ApiError(404, 'import_not_found', 'Bulk import not found for this account.');
    }
    if (existing) {
        if (existing.fingerprint !== signature) throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was used for a different upload.');
        if (existing.state === 'initializing') return initializeUpload(existing, db);
        if (['expired', 'cancelled'].includes(existing.state)) throw new ApiError(410, 'upload_expired', 'This upload is no longer active. Use a new Idempotency-Key.');
        return existing;
    }
    if (input.externalId) {
        const duplicate = await db.collection<Recording>(Collections.RECORDINGS).findOne({ authSubject: principal.owner, 'integration.source': input.source, 'integration.externalId': input.externalId });
        if (duplicate) {
            if (duplicate.integration?.fingerprint !== fingerprint(input) || (bulkImportId && duplicate.bulkImportId !== bulkImportId)) throw new ApiError(409, 'external_id_conflict', 'The source/external ID already identifies a different recording or import.');
            return duplicateReceipt(principal, input, requestKey, signature, duplicate, db, mode, bulkImportId);
        }
    }
    const prepared = await preparedContext(principal.owner, input, db);
    const id = randomUUID(); const now = new Date();
    const session: UploadSession = { _id: id, owner: principal.owner, integrationId: principal.integrationId, requestKey, fingerprint: signature, input, prepared, mode, state: 'initializing', stagingKey: `_staging/${principal.owner}/${id}`, finalKey: prepared.r2Key, createdAt: now, expiresAt: new Date(now.getTime() + SESSION_MS), leaseUntil: new Date(0), cleanupPending: false, ...(bulkImportId ? { bulkImportId } : {}) };
    try { await uploads.insertOne(session); }
    catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
        return createPrincipalUpload(principal, input, requestKey, mode, bulkImportId);
    }
    return initializeUpload(session, db);
}
async function duplicateReceipt(principal: UploadPrincipal, input: UploadInput, key: string, signature: string, recording: Recording, db: Db, mode: UploadSession['mode'], bulkImportId?: string): Promise<UploadSession> {
    const now = new Date();
    const session: UploadSession = { _id: randomUUID(), owner: principal.owner, integrationId: principal.integrationId, requestKey: key, fingerprint: signature, input, prepared: { contactId: recording.contactId?.toString() ?? null, contactName: recording.contactName, phoneNumber: recording.phoneNumber, extension: '', mimeType: recording.mimeType, recordedAt: recording.recordedAt, standardizedDisplayName: recording.standardizedDisplayName, r2Key: recording.r2Key }, mode, ...(bulkImportId && { bulkImportId }), state: 'completed', recordingId: recording._id.toString(), stagingKey: '', finalKey: recording.r2Key, createdAt: now, expiresAt: new Date(now.getTime() + SESSION_MS), leaseUntil: new Date(0), cleanupPending: false, autoQueued: true };
    try { await db.collection<UploadSession>(IntegrationCollections.uploads).insertOne(session); return session; }
    catch (error) { if (!(error instanceof MongoServerError) || error.code !== 11000) throw error; return createPrincipalUpload(principal, input, key, mode, bulkImportId); }
}
export async function initializeUpload(session: UploadSession, database?: Db) {
    const db = database || await integrationDb();
    const uploads = db.collection<UploadSession>(IntegrationCollections.uploads); const lease = randomUUID();
    const now = new Date();
    if (session.state !== 'initializing' || session.expiresAt <= now) throw new ApiError(410, 'upload_expired', 'Upload session is no longer active.');
    const claimed = await uploads.findOneAndUpdate({ _id: session._id, owner: session.owner, integrationId: session.integrationId,
        state: session.state, expiresAt: { $gt: now }, leaseUntil: { $lte: now } }, { $set: { state: 'initializing', leaseOwner: lease, leaseUntil: new Date(+now + 5 * 60_000) } }, { returnDocument: 'after' });
    if (!claimed) throw new ApiError(409, 'upload_busy', 'Upload initialization is in progress.', 5);
    let storageUploadId = claimed.storageUploadId;
    let createdUploadId: string | undefined;
    try {
        await reserveUpload(claimed.owner, claimed._id, claimed.input.fileSize, db);
        if (claimed.mode !== 'mobile' && !storageUploadId) {
            createdUploadId = storageUploadId = await ingestionStorage.create(claimed.stagingKey, claimed.prepared.mimeType);
            // Persist the cleanup reference even if access was revoked while
            // the storage provider was creating the multipart upload.
            const recorded = await uploads.updateOne({ _id: session._id, state: 'initializing', leaseOwner: lease }, { $set: { storageUploadId } });
            if (!recorded.matchedCount) throw new ApiError(409, 'upload_busy', 'Upload initialization changed. Refresh its status.', 5);
        }
        const updated = await uploads.findOneAndUpdate({ _id: session._id, state: 'initializing', leaseOwner: lease }, { $set: { state: 'uploading', ...(storageUploadId ? { storageUploadId } : {}), leaseUntil: new Date(0) }, $unset: { leaseOwner: '', errorCode: '' } }, { returnDocument: 'after' });
        if (!updated) throw new ApiError(410, 'upload_cancelled', 'Upload was cancelled.');
        return updated;
    } catch (error) {
        // A retry with the original key must be able to resume the hold and
        // any durable storage ID after a temporary provider failure.
        if (claimed.mode !== 'mobile' && (!(error instanceof ApiError) || error.status >= 500)) {
            const resumed = await uploads.updateOne({ _id: claimed._id, state: 'initializing', leaseOwner: lease },
                { $set: { leaseUntil: new Date(0), ...(storageUploadId && { storageUploadId }) }, $unset: { leaseOwner: '' } });
            if (!resumed.matchedCount && createdUploadId && !await uploads.findOne({ _id: claimed._id, storageUploadId: createdUploadId })) {
                await ingestionStorage.abort(claimed.stagingKey, createdUploadId).catch(() => {});
            }
            if (error instanceof ApiError) throw error;
            throw new ApiError(503, 'upload_interrupted', 'Upload initialization interrupted. Retry with the same Idempotency-Key.', 5);
        }
        const cancelled = await uploads.updateOne({ _id: session._id, leaseOwner: lease }, { $set: { state: 'cancelled', cleanupPending: true, leaseUntil: new Date(0),
            ...(error instanceof ApiError ? { errorCode: error.code } : {}) }, $unset: { leaseOwner: '' } });
        if (cancelled.matchedCount) {
            if (storageUploadId) await ingestionStorage.abort(session.stagingKey, storageUploadId).catch(() => {});
            await releaseUpload(session.owner, session._id, db);
        } else if (createdUploadId && !await uploads.findOne({ _id: session._id, storageUploadId: createdUploadId })) {
            await ingestionStorage.abort(session.stagingKey, createdUploadId).catch(() => {});
        }
        throw error;
    }
}

export async function ownedUpload(actor: ApiActor, id: string) {
    const session = await (await integrationDb()).collection<UploadSession>(IntegrationCollections.uploads).findOne({ _id: id, owner: actor.principal.owner, integrationId: actor.principal.connectionId });
    if (!session) throw new ApiError(404, 'not_found', 'Upload not found.');
    return session;
}
export function ensureUploading(session: UploadSession) {
    if (session.expiresAt <= new Date() || ['expired', 'cancelled'].includes(session.state)) throw new ApiError(410, 'upload_expired', 'Upload session expired or was cancelled.');
    if (session.state !== 'uploading') throw new ApiError(409, 'upload_busy', 'Upload is not accepting parts.', 5);
}
export async function cancelUpload(session: UploadSession, database?: Db) {
    const db = database ?? await integrationDb();
    if (session.state === 'cancelled' || session.state === 'expired') {
        await cleanupUpload(session, db);
        return uploadResponse(session);
    }
    const result = await db.collection<UploadSession>(IntegrationCollections.uploads).findOneAndUpdate({ _id: session._id, state: { $in: ['initializing', 'uploading'] }, leaseUntil: { $lte: new Date() } }, { $set: { state: 'cancelled', cleanupPending: true } }, { returnDocument: 'after' });
    if (!result) throw new ApiError(409, 'upload_busy', 'A finalized or finalizing upload cannot be cancelled.');
    await cleanupUpload(result, db);
    return uploadResponse(result);
}
/** Cancel only the rejected transfer we still own. Cleanup remains durable on provider failure. */
export async function rejectUpload(session: UploadSession, leaseOwner: string, failure: ApiError, db: Db): Promise<never> {
    const cancelled = await db.collection<UploadSession>(IntegrationCollections.uploads).findOneAndUpdate(
        { _id: session._id, state: session.state, leaseOwner },
        { $set: { state: 'cancelled', cleanupPending: true, leaseUntil: new Date(0), errorCode: failure.code }, $unset: { leaseOwner: '' } },
        { returnDocument: 'after' },
    );
    if (!cancelled) throw new ApiError(409, 'upload_busy', 'Upload state changed. Refresh its status.', 5);
    await cleanupUpload(cancelled, db).catch(() => {});
    throw new ApiError(failure.status, failure.code, `${failure.message} This upload was cancelled. Use a new Idempotency-Key for corrected data.`);
}

export async function completeUpload(session: UploadSession, database?: Db) {
    const db = database || await integrationDb(); const uploads = db.collection<UploadSession>(IntegrationCollections.uploads);
    if (session.state === 'completed') return session;
    if (session.expiresAt <= new Date() && session.state !== 'finalizing') throw new ApiError(410, 'upload_expired', 'Upload session expired.');
    const lease = randomUUID();
    const claimed = await uploads.findOneAndUpdate({ _id: session._id, state: { $in: ['uploading', 'finalizing'] }, leaseUntil: { $lte: new Date() } }, { $set: { state: 'finalizing', leaseOwner: lease, leaseUntil: new Date(Date.now() + 5 * 60_000) } }, { returnDocument: 'after' });
    if (!claimed) throw new ApiError(409, 'upload_busy', 'Upload completion is in progress or unavailable.', 5);
    // The durable session owns ingestion policy, including holds, even when a
    // client or recovery worker supplied an older copy of the session.
    session = claimed;
    let assembled = false;
    const heartbeat = setInterval(() => { void uploads.updateOne({ _id: session._id, leaseOwner: lease }, { $set: { leaseUntil: new Date(Date.now() + 5 * 60_000) } }).catch(() => {}); }, 30_000); heartbeat.unref();
    try {
        let recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ ingestionId: session._id });
        if (!recording) {
            await assertUploadAccess(session, db);
            let head = await ingestionStorage.head(session.finalKey);
            assembled = Boolean(head);
            if (!head) {
                let staging = await ingestionStorage.head(session.stagingKey);
                assembled = Boolean(staging);
                if (!staging && session.storageUploadId) {
                    await ingestionStorage.complete(session.stagingKey, session.storageUploadId, session.input.fileSize);
                    assembled = true;
                    staging = await ingestionStorage.head(session.stagingKey);
                }
                if (!staging || staging.ContentLength !== session.input.fileSize) throw new ApiError(409, 'size_mismatch', 'Uploaded file size does not match the declared size.');
                if (staging.ContentType?.split(';')[0].toLowerCase() !== session.prepared.mimeType) throw new ApiError(400, 'mime_mismatch', 'Uploaded MIME type does not match initialization.');
                session.verifiedDuration = await ingestionStorage.validate(session.stagingKey, session.prepared.mimeType, session.input.fileSize, staging.ETag);
                await uploads.updateOne({ _id: session._id, leaseOwner: lease }, { $set: { verifiedDuration: session.verifiedDuration } });
                await ingestionStorage.promote(session.stagingKey, session.finalKey, staging.ETag);
                head = await ingestionStorage.head(session.finalKey);
            }
            if (!head || head.ContentLength !== session.input.fileSize) throw new ApiError(409, 'size_mismatch', 'Final object verification failed.');
            const duration = session.verifiedDuration ?? await ingestionStorage.validate(session.finalKey, session.prepared.mimeType, session.input.fileSize);
            // Revalidate contact ownership at completion; contacts can change during transfer.
            const caller = await currentUploadCaller(session.owner, session.input, session.prepared, db);
            const current = await uploads.findOne({ _id: session._id, state: 'finalizing', leaseOwner: lease });
            if (!current) throw new ApiError(409, 'upload_busy', 'Completion lease was lost.', 5);
            await assertUploadAccess(session, db);
            const doc = { ...buildRecordingWriteData({ authSubject: session.owner, contactId: caller.contactId, contactName: caller.contactName, contactMatchSource: caller.contactMatchSource, phoneNumber: caller.phoneNumber, r2Key: session.finalKey, fileName: session.input.fileName, standardizedDisplayName: buildRecordingDisplayName(caller, session.prepared.recordedAt), fileSize: session.input.fileSize, mimeType: session.prepared.mimeType, duration, recordedAt: session.prepared.recordedAt, recordingDateKey: parseRecordingFilename(session.input.fileName).calendarDate, ...(session.bulkImportId ? { bulkImportId: session.bulkImportId } : {}), transcriptionStatus: 'pending', tags: session.input.tags, isArchived: false, isStarred: false, ingestionId: session._id, integration: { source: session.input.source, externalId: session.input.externalId, metadata: session.input.metadata, fingerprint: fingerprint(session.input) } }, new Date()), _id: new ObjectId() };
            try { await db.collection<Recording>(Collections.RECORDINGS).insertOne(doc); recording = doc; }
            catch (error) {
                if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
                recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ $or: [{ ingestionId: session._id }, ...(session.input.externalId ? [{ authSubject: session.owner, 'integration.source': session.input.source, 'integration.externalId': session.input.externalId }] : [])] });
                if (!recording || recording.integration?.fingerprint !== fingerprint(session.input) || (session.bulkImportId && recording.bulkImportId !== session.bulkImportId)) throw new ApiError(409, 'external_id_conflict', 'The source/external ID already identifies another recording or import.');
            }
        }
        if (recording.ingestionId === session._id) {
            if (!await uploads.findOne({ _id: session._id, state: 'finalizing', leaseOwner: lease })) throw new ApiError(409, 'upload_busy', 'Completion lease was lost.', 5);
            const user = await accountUpload(session.owner, session._id, recording.fileSize, recording.duration, db, recording.createdAt);
            if (!user) throw new ApiError(403, 'account_unavailable', 'Account unavailable.');
            await reconcileContact(recording, db);
            const team = await getTeamSettings(db);
            if (!session.bulkImportId && !recording.bulkImportId && !user.disabled && !user.softDelete?.isDeleted) {
                const preferences = user.transcriptionSettings;
                const automatic = team.enabled ? team.transcriptionMode === 'automatic' : preferences.autoTranscribe;
                if (automatic && !team.enabled && !automaticTranscriptionProvider(
                    preferences.defaultProvider ?? transcriptionProvider(), preferences, recording.duration, billingEnabled(),
                )) {
                    // Keep the upload usable and tell polling clients there is no work to wait for.
                    await db.collection<Recording>(Collections.RECORDINGS).updateOne({
                        _id: recording._id, authSubject: session.owner, transcriptionStatus: 'pending',
                        transcriptionQueuedJobId: { $exists: false }, processingStatus: { $exists: false },
                    }, { $set: { updatedAt: new Date(), processingStatus: {
                        stage: 'transcription', state: 'blocked', providerOutcome: 'not_started', retryAction: 'retry_transcription',
                        code: isKnownAudioDuration(recording.duration) ? 'automatic_duration_limit' : 'duration_unverified',
                    } } });
                } else if (automatic) {
                    await enqueueTranscription(session.owner, recording._id.toString(), {}, `auto:${session._id}`, true, db);
                }
            }
        } else { await releaseUpload(session.owner, session._id, db); await ingestionStorage.remove(session.finalKey); }
        const completed = await uploads.findOneAndUpdate({ _id: session._id, leaseOwner: lease }, { $set: { state: 'completed', completedAt: new Date(), recordingId: recording._id.toString(), autoQueued: true, cleanupPending: true, leaseUntil: new Date(0) }, $unset: { leaseOwner: '', errorCode: '' } }, { returnDocument: 'after' });
        if (!completed) throw new ApiError(409, 'upload_busy', 'Completion lease was lost.', 5);
        await cleanupUpload(completed, db).catch(() => {});
        return completed;
    } catch (error) {
        const failure = error instanceof ApiError ? error : new ApiError(503, 'storage_unavailable', 'Completion was interrupted. Retry this upload.', 30);
        if (assembled && ['invalid_audio', 'mime_mismatch', 'size_mismatch', 'external_id_conflict'].includes(failure.code)) {
            return rejectUpload(session, lease, failure, db);
        }
        // Missing parts can still be uploaded. Transient failures keep a durable
        // finalizing checkpoint so cron can recover even if the client disappears.
        await uploads.updateOne({ _id: session._id, leaseOwner: lease }, { $set: { state: failure.code === 'account_unavailable' ? 'cancelled' : failure.status < 500 ? 'uploading' : 'finalizing', ...(failure.code === 'account_unavailable' ? { cleanupPending: true } : {}), errorCode: failure.code, leaseUntil: new Date(Date.now() + (failure.status >= 500 ? 30_000 : 0)) }, $unset: { leaseOwner: '' } });
        throw failure;
    } finally { clearInterval(heartbeat); }
}
export async function assertUploadAccess(session: UploadSession, db: Db, requireStorage = true) {
    const sessionAuthenticated = session.mode === 'mobile' || session.mode === 'browser';
    const user = sessionAuthenticated ? await db.collection<User>(Collections.USERS).findOne({ authSubject: session.owner }) : await activeIntegration(session.owner, session.integrationId, db);
    if (!user || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending ||
        (sessionAuthenticated && user.accessRevokedAt && session.createdAt <= user.accessRevokedAt)) throw new ApiError(403, 'account_unavailable', 'Upload access was revoked.');
    if (!requireStorage) return;
    // Storage is billed when retained. Recheck an open hold before promotion
    // so a session spanning a renewal cannot use the previous window's quote.
    if (billingEnabled() && user.localBilling?.state === 'active' && !hasBlockingBillingReview(user.billingReview)
        && hasAcceptedTrialUpload(user, session._id, session.input.fileSize)) return;
    if (billingEnabled() && user.localBilling && user.billingAccount?.localUsage?.uploads[session._id]) {
        await reserveUpload(session.owner, session._id, session.input.fileSize, db);
        return;
    }
    const otherReservations = Object.entries(user.uploadReservations || {}).reduce((sum, [id, bytes]) => sum + (id === session._id ? 0 : bytes), 0);
    const access = checkStorageAccess({ ...user, storageUsed: user.storageUsed + otherReservations }, session.input.fileSize);
    if (!access.allowed) throw new ApiError(403, 'upload_access_denied', access.reason || 'New uploads are unavailable until billing is healthy.');
}
async function reconcileContact(recording: Recording, db: Db) {
    if (!recording.contactId) return;
    // Rebuildable projection, rather than an increment that can be lost/repeated.
    const [stats] = await db.collection<Recording>(Collections.RECORDINGS).aggregate<{ count: number; last: Date }>([{ $match: { authSubject: recording.authSubject, contactId: recording.contactId } }, { $group: { _id: null, count: { $sum: 1 }, last: { $max: '$recordedAt' } } }]).toArray();
    await db.collection<Contact>(Collections.CONTACTS).updateOne({ _id: recording.contactId, authSubject: recording.authSubject }, { $set: { totalRecordings: stats?.count ?? 0, lastRecordingAt: stats?.last ?? null } });
}
export async function cleanupUpload(session: UploadSession, database?: Db) {
    const db = database || await integrationDb();
    if (session.leaseUntil > new Date()) throw new ApiError(409, 'upload_busy', 'Upload transfer is still settling.', 5);
    if (session.storageUploadId) await ingestionStorage.abort(session.stagingKey, session.storageUploadId);
    if (session.stagingKey) await ingestionStorage.remove(session.stagingKey);
    if (session.state !== 'completed') {
        // Never delete a final object belonging to a persisted recording.
        if (!await db.collection<Recording>(Collections.RECORDINGS).findOne({ r2Key: session.finalKey })) await ingestionStorage.remove(session.finalKey);
        await releaseUpload(session.owner, session._id, db);
    }
    // Signed mobile PUT URLs can recreate a staging object until their signed lifetime
    // ends. Continue sweeping those keys through the expiry window.
    const sweepAgain = session.mode === 'mobile' && Date.now() < session.createdAt.getTime() + 16 * 60_000;
    await db.collection<UploadSession>(IntegrationCollections.uploads).updateOne({ _id: session._id }, { $set: { cleanupPending: sweepAgain } });
}

/** Prepare upload instructions before reserving a slot. Only return them after
 * the session is durable. Retries of a lost response keep the original identity. */
export async function registerMobileUpload<T>(owner: string, prepared: PreparedUploadContext,
    input: { fileName: string; fileSize: number; mimeType?: string; bulkImportId?: string },
    instructions: (session: UploadSession) => Promise<T>, requestKey?: string): Promise<T> {
    const db = await integrationDb(); const uploads = db.collection<UploadSession>(IntegrationCollections.uploads);
    if (input.bulkImportId !== undefined) {
        if (typeof input.bulkImportId !== 'string' || !input.bulkImportId || input.bulkImportId.length > 128 ||
            !await db.collection<{ _id: string; owner: string }>('transcription_imports').findOne({ _id: input.bulkImportId, owner })) {
            throw new ApiError(404, 'import_not_found', 'Bulk import not found for this account.');
        }
    }
    const id = randomUUID(); const key = requestKey ?? fingerprint(id);
    const metadata: UploadInput = { fileName: input.fileName, fileSize: input.fileSize, mimeType: input.mimeType, tags: [] };
    const signature = fingerprint(metadata);
    const existing = await uploads.findOne({ owner, integrationId: 'mobile', requestKey: key });
    if (existing) {
        if (existing.fingerprint !== signature || existing.bulkImportId !== input.bulkImportId) {
            throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was used for a different upload.');
        }
        if (existing.state !== 'initializing') ensureUploading(existing);
        await assertUploadAccess(existing, db, false);
        const response = await instructions(existing);
        if (existing.state === 'initializing') await initializeUpload(existing, db);
        return response;
    }
    const now = new Date();
    const session: UploadSession = { _id: id, owner, integrationId: 'mobile', requestKey: key, fingerprint: signature, input: metadata, prepared, ...(input.bulkImportId ? { bulkImportId: input.bulkImportId } : {}), mode: 'mobile', state: 'initializing', stagingKey: `_staging/${owner}/${id}`, finalKey: prepared.r2Key, createdAt: now, expiresAt: new Date(now.getTime() + SESSION_MS), leaseUntil: new Date(0), cleanupPending: false };
    const response = await instructions(session);
    try { await uploads.insertOne(session); }
    catch (error) { if (!(error instanceof MongoServerError) || error.code !== 11000) throw error; return registerMobileUpload(owner, prepared, input, instructions, requestKey); }
    await initializeUpload(session, db);
    return response;
}
