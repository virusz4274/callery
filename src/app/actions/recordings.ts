'use server';

import { logger } from '@/lib/logger';

import { ObjectId } from 'mongodb';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getOwnedRecordingStatuses, getRecordingsForList, countRecordingsByUser, updateRecording } from '@/lib/db/recordings';
import { getSignedR2Url } from '@/lib/r2';
import { getRecordingForActor, getRecordingPlaybackForActor, getRecordingStatusForActor } from '@/lib/team-policy';
import { deleteRecordings } from './delete-recordings';
import { toRecordingListResponse, toRecordingResponse } from '@/lib/db/converters';
import { isAtlasUnavailableError, searchRecordingsByAtlas } from '@/lib/db/search';
import { revalidatePath } from 'next/cache';
import { GetRecordingsOptionsSchema, RecordingIdSchema, UpdateRecordingSchema, GetRecordingsOptionsInput } from '@/lib/schemas';
import type { UpdateRecordingInput } from '@/lib/db/types';
import { recordCompanyArchiveAccess } from '@/lib/company-archive-audit';

// Re-export specific input type if needed by client, or just use the schema inferred type
export type GetRecordingsOptions = GetRecordingsOptionsInput;

function revalidateRecordingPages() {
    revalidatePath('/recordings');
    revalidatePath('/files');
}

export async function getRecordingsAction(options: GetRecordingsOptions = {}) {
    // 1. Validate Input
    const parseResult = GetRecordingsOptionsSchema.safeParse(options);
    if (!parseResult.success) {
        logger.error('Validation failed for getRecordingsAction:', parseResult.error);
        return { error: 'Invalid parameters' };
    }
    const validatedOptions = parseResult.data;

    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) {
        return { error: 'Unauthorized' };
    }

    try {
        const limit = validatedOptions.limit || 100;
        const page = validatedOptions.page || 1;
        const skip = (page - 1) * limit;

        const query = { ...validatedOptions, limit, skip };
        const search = validatedOptions.search?.trim();
        if (search && !/^[+\d][\d\s\-().]*$/.test(search)) {
            try {
                const result = await searchRecordingsByAtlas(search, authSubject, query, true);
                if (result.totalCount) return { recordings: result.results.map(toRecordingListResponse), totalCount: result.totalCount, page, limit };
            } catch (error) {
                if (!isAtlasUnavailableError(error)) throw error;
            }
        }
        const [recordings, totalCount] = await Promise.all([getRecordingsForList(authSubject, query), countRecordingsByUser(authSubject, validatedOptions)]);

        return {
            recordings,
            totalCount,
            page,
            limit
        };
    } catch (error) {
        logger.error('Error fetching recordings:', error);
        return { error: 'Failed to fetch recordings' };
    }
}

export async function getRecordingStatusesAction(ids: string[]) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) throw new Error('Unauthorized');
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || !ObjectId.isValid(id))) throw new Error('Invalid recording IDs');
    return ids.length ? getOwnedRecordingStatuses(authSubject, [...new Set(ids)]) : [];
}

export async function getRecordingStatusAction(id: string) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) throw new Error('Unauthorized');
    const status = await getRecordingStatusForActor(id, authSubject);
    if (!status) throw new Error('Recording not found');
    return status;
}

export async function deleteRecordingAction(id: string) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) {
        return { success: false, error: 'Unauthorized' };
    }

    const parseResult = RecordingIdSchema.safeParse(id);
    if (!parseResult.success) {
        return { success: false, error: 'Invalid recording ID' };
    }

    try {
        const result = await deleteRecordings([parseResult.data]);
        if (!result.success) return { success: false, error: result.message };
        revalidateRecordingPages();
        return { success: true };
    } catch (error) {
        logger.error('Error deleting recording:', error);
        return { success: false, error: 'Failed to delete recording' };
    }
}

export async function updateRecordingAction(id: string, data: { isStarred?: boolean; isArchived?: boolean; tags?: string[] }, expectedActor?: string) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) {
        return { success: false, error: 'Unauthorized' };
    }

    if (expectedActor && expectedActor !== authSubject) return { success: false, error: 'The signed-in account changed. Reload before updating recordings.' };

    const idParse = RecordingIdSchema.safeParse(id);
    if (!idParse.success) {
        return { success: false, error: 'Invalid recording ID' };
    }

    const dataParse = UpdateRecordingSchema.safeParse(data);
    if (!dataParse.success) {
        return { success: false, error: 'Invalid update data' };
    }

    try {
        const { contactId, ...rest } = dataParse.data;
        const updateData: UpdateRecordingInput = {
            ...rest,
            ...(contactId ? { contactId: new ObjectId(contactId) } : {}),
        };

        const accessible = await getRecordingForActor(idParse.data, authSubject);
        if (!accessible) return { success: false, error: 'Recording not found' };
        const recording = await updateRecording(idParse.data, accessible.authSubject, updateData);

        if (!recording) {
            return { success: false, error: 'Recording not found' };
        }

        revalidateRecordingPages();
        return { success: true, recording: toRecordingResponse(recording) };
    } catch (error) {
        logger.error('Error updating recording:', error);
        return { success: false, error: 'Failed to update recording' };
    }
}

export async function getPlaybackUrlAction(id: string) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) {
        return { error: 'Unauthorized' };
    }

    const parseResult = RecordingIdSchema.safeParse(id);
    if (!parseResult.success) {
        return { error: 'Invalid recording ID' };
    }

    try {
        const recording = await getRecordingPlaybackForActor(parseResult.data, authSubject);
        if (!recording) {
            return { error: 'Recording not found' };
        }

        const playbackUrl = await getSignedR2Url(recording.r2Key, recording.lifetime);
        if (recording.companyAdmin) {
            await recordCompanyArchiveAccess(recording.companyAdmin, recording.authSubject, 'COMPANY_RECORDING_AUDIO_LINK', parseResult.data, { channel: 'browser' });
        }
        return { playbackUrl };
    } catch (error) {
        logger.error('Error generating playback URL:', error);
        return { error: 'Failed to generate playback URL' };
    }
}

export async function getRecordingDetailsAction(id: string) {
    const authSubject = await getAuthSubjectFromSession();
    if (!authSubject) {
        return { error: 'Unauthorized' };
    }

    const parseResult = RecordingIdSchema.safeParse(id);
    if (!parseResult.success) {
        return { error: 'Invalid recording ID' };
    }

    try {
        const recording = await getRecordingForActor(parseResult.data, authSubject, 'browser');
        if (!recording) {
            return { error: 'Recording not found' };
        }

        return { recording: toRecordingResponse(recording) };
    } catch (error) {
        logger.error('Error fetching recording details:', error);
        return { error: 'Failed to fetch recording details' };
    }
}
