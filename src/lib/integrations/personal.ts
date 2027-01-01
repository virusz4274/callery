import { z } from 'zod';
import { ApiError } from './contracts';
import { jsonBody } from './http';
import { requireScope, type ApiActor } from './tokens';
import { ContactsListQuerySchema, UpdateProfileBodySchema } from '@/lib/schemas';
import { countContactsByUser, findContactById, getContactsByUser } from '@/lib/db/contacts';
import { type Contact } from '@/lib/db/types';
import { getDashboardStats } from '@/lib/db/recordings/stats';
import { isFileFolderPath, listFileFolder, readFileFolderCursor } from '@/lib/db/recordings/file-folders';
import { updateUserProfile, ProcessingPreferenceError } from '@/lib/db/users/profile';
import { findUserByAuthSubject } from '@/lib/db/users';
import { getTeamSettings } from '@/lib/team-settings';
import { createPostContactsSyncHandler } from '@/app/api/contacts/sync/handler';
import { hasStoredGoogleRefreshToken, readStoredGoogleRefreshToken } from '@/services/google/refresh-token-crypto';
import { disconnectGoogleContacts, isGoogleSyncStale, markGoogleContactsSyncFailed, prepareGoogleContactsSync,
    recoverStaleGoogleSync, runGoogleContactsSync } from '@/services/google/start-contacts-sync';
import { deleteAllNotifications, getNotifications, markAllAsRead, markAsRead } from '@/lib/notifications';
import { availableProvidersFor } from '@/lib/transcription/available-providers';
import { getExportStatusFor, retryExportFor, startExportFor } from '@/lib/export-processor/requests';
import { emailProvider } from '@/lib/config';

const id = z.string().regex(/^[a-f0-9]{24}$/i);
const invalid = () => new ApiError(400, 'invalid_query', 'Check the supplied filters or cursor.');
const missing = () => new ApiError(404, 'not_found', 'Item not found.');

function contactRow(contact: Contact) {
    const { name, phoneNumbers, email, jobTitle, company, totalRecordings, lastRecordingAt } = contact;
    return { id: contact._id.toString(), name, phoneNumbers, email, jobTitle, company, totalRecordings, lastRecordingAt };
}

function syncStatus({ googleSync }: ApiActor['user']) {
    const { lastSyncedAt, duplicatePhoneIssueCount, duplicatePhoneIssues, lastImportedCount } = googleSync;
    // A stalled attempt can be retried. Only the sync POST may reclaim it.
    const status = isGoogleSyncStale(googleSync) ? 'failed' : googleSync.status;
    return { status, lastSyncedAt, duplicatePhoneIssueCount, duplicatePhoneIssues, lastImportedCount, connected: hasStoredGoogleRefreshToken(googleSync) };
}

async function preferences(user: ApiActor['user']) {
    const { firstName, lastName, phoneNumber, email, notificationSettings, storageSettings, transcriptionSettings } = user;
    const team = await getTeamSettings();
    return {
        firstName, lastName, phoneNumber, email, activityDigest: notificationSettings.activityDigest,
        retention: team.enabled ? team.retentionPolicy : storageSettings.deletionPolicy,
        company: team.enabled,
        processing: team.enabled ? { autoTranscribe: team.transcriptionMode === 'automatic', defaultProvider: team.transcriptionProvider }
            : { autoTranscribe: transcriptionSettings.autoTranscribe, defaultProvider: transcriptionSettings.defaultProvider,
                defaultModel: transcriptionSettings.defaultModel, longRecordingProvider: transcriptionSettings.longRecordingProvider },
    };
}

// Owner and account ID always come from the checked credential, never from the client.
export async function handlePersonal(actor: ApiActor, path: string[], request: Request): Promise<unknown> {
    const { principal: { owner }, user } = actor;
    const params = new URL(request.url).searchParams;
    const route = request.method + ' ' + path.join('/');
    if (route === 'GET dashboard') {
        requireScope(actor, 'recordings:read');
        return getDashboardStats(owner);
    }
    if (route === 'GET providers') {
        requireScope(actor, 'recordings:read');
        return { providers: await availableProvidersFor(owner) };
    }
    if (route === 'GET preferences' || route === 'POST preferences') {
        requireScope(actor, 'account:settings');
        if (request.method === 'GET') return preferences(user);
        const changes = await jsonBody(request, UpdateProfileBodySchema);
        if (changes.storageSettings) requireScope(actor, 'recordings:delete');
        if (changes.transcriptionSettings) requireScope(actor, 'recordings:transcribe');
        try {
            const updated = await updateUserProfile(owner, changes);
            if (!updated) throw missing();
            return preferences(updated);
        } catch (error) {
            if (error instanceof ProcessingPreferenceError) throw new ApiError(409, 'policy_conflict', 'Check current account policy and providers.');
            throw error;
        }
    }
    if (route === 'GET contacts') {
        requireScope(actor, 'contacts:read');
        const query = ContactsListQuerySchema.safeParse(Object.fromEntries(params));
        if (!query.success) throw invalid();
        const { limit, skip, search } = query.data;
        const [rows, totalCount] = await Promise.all([
            getContactsByUser(owner, { limit, skip, search }), countContactsByUser(owner, search),
        ]);
        return { contacts: rows.map(contactRow), totalCount, sync: syncStatus(user) };
    }
    if (request.method === 'GET' && path[0] === 'contacts' && path.length === 2) {
        requireScope(actor, 'contacts:read');
        if (!id.safeParse(path[1]).success) throw invalid();
        const row = await findContactById(owner, path[1]);
        if (!row || row.authSubject !== owner) throw missing();
        return contactRow(row);
    }
    if (route === 'POST contacts/sync' || route === 'POST contacts/disconnect') {
        requireScope(actor, 'contacts:sync');
        if (path[1] === 'disconnect') {
            await disconnectGoogleContacts(owner);
        } else {
            const response = await createPostContactsSyncHandler({
                getAuthSubjectFromSession: async () => owner, findUserByAuthSubject, readStoredGoogleRefreshToken,
                prepareGoogleContactsSync, runGoogleContactsSync, markGoogleContactsSyncFailed, recoverStaleGoogleSync,
            })();
            if (!response.ok) throw new ApiError(response.status, 'sync_unavailable', 'Review Google Contacts access and retry.');
        }
        return { success: true };
    }
    if (route === 'GET files') {
        requireScope(actor, 'recordings:read');
        const folders = params.getAll('folder');
        const raw = params.get('cursor');
        const cursor = raw ? readFileFolderCursor(raw, folders) : null;
        if (!isFileFolderPath(folders) || (raw !== null && !cursor)) throw invalid();
        return listFileFolder(owner, folders, cursor, 50);
    }
    if (route === 'GET notifications') {
        requireScope(actor, 'notifications:manage');
        const cursor = params.get('cursor') ?? undefined;
        try { return await getNotifications(user._id, { cursor }); }
        catch (error) {
            if (error instanceof Error && error.message === 'Invalid notification cursor.') throw invalid();
            throw error;
        }
    }
    if (route === 'POST notifications/read') {
        requireScope(actor, 'notifications:manage');
        const body = await jsonBody(request, z.union([z.object({ id }).strict(), z.object({ all: z.literal(true) }).strict()]));
        if ('all' in body) await markAllAsRead(user._id);
        else await markAsRead(body.id, user._id);
        return { success: true };
    }
    if (route === 'POST notifications/clear') {
        requireScope(actor, 'notifications:manage');
        await jsonBody(request, z.object({ confirm: z.literal(true) }).strict());
        await deleteAllNotifications(user._id);
        return { success: true };
    }
    if (route === 'GET exports' || route === 'POST exports') {
        requireScope(actor, 'archive:export');
        requireScope(actor, 'recordings:read');
        requireScope(actor, 'recordings:download');
        if (request.method === 'GET') return { job: await getExportStatusFor(owner) };
        const { jobId } = await jsonBody(request, z.object({ jobId: id.optional() }).strict());
        const result = jobId ? await retryExportFor(owner, jobId) : await startExportFor(owner);
        if (!result.success) throw new ApiError(409, 'export_unavailable', 'An export cannot be started at this time.');
        return { ...result, emailAvailable: Boolean(user.email) && emailProvider() !== 'none' };
    }
    throw missing();
}
