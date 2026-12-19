'use server';

import { logger } from '@/lib/logger';

import { getMongoDb } from '@/lib/mongodb';
import { deleteSelectedRecording } from '@/lib/integrations/recording-deletions';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { assertRecordingDeletionAllowed, getRecordingForActor } from '@/lib/team-policy';
import { findUserByAuthSubject } from '@/lib/db/users';
import { revalidatePath } from 'next/cache';

/**
 * Delete recordings from MongoDB and R2.
 */
export async function deleteRecordings(
  recordingIds: string[]
): Promise<{ success: boolean; message: string }> {
  const authSubject = await getAuthSubjectFromSession();

  if (!authSubject) {
    return { success: false, message: 'Not authenticated' };
  }

  if (!Array.isArray(recordingIds) || recordingIds.length === 0 || recordingIds.length > 100) {
    return { success: false, message: 'No recordings specified' };
  }

  try {
    await assertRecordingDeletionAllowed(authSubject);
    const actor = await findUserByAuthSubject(authSubject);
    if (!actor) return { success: false, message: 'Account unavailable.' };
    const db = await getMongoDb();
    const ids = new Set(recordingIds.map(id => id.toLowerCase()));
    let deleted = 0, pending = 0, busy = 0;
    for (const id of ids) {
      try {
        const recording = await getRecordingForActor(id, authSubject);
        if (!recording) continue;
        const state = await deleteSelectedRecording(db, recording, {
          channel: 'browser', actorId: actor._id.toString(), actorEmail: actor.email,
        });
        if (state === 'deleted') deleted++;
        if (state === 'pending') pending++;
        if (state === 'busy') busy++;
      } catch {
        logger.error('Could not complete recording deletion');
      }
    }
    revalidatePath('/admin/recordings');
    revalidatePath('/recordings');
    revalidatePath('/files');
    const failed = ids.size - deleted - pending - busy;
    return {
      success: deleted === ids.size,
      message: [
        `${deleted} recording(s) deleted.`,
        pending && `${pending} pending automatic cleanup.`,
        busy && `${busy} still uploading. Retry after upload finishes.`,
        failed && `${failed} unavailable or failed. Refresh and retry.`,
      ].filter(Boolean).join(' '),
    };
  } catch {
    logger.error('Could not prepare recording deletion');
    return { success: false, message: 'Unable to delete recordings. Check your permissions and try again.' };
  }
}
