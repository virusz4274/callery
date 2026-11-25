'use server';
import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { startManualTranscription, type ManualTranscriptionOptions } from '@/lib/transcription/manual';

export async function transcribeRecordingAction(recordingId: string, options?: ManualTranscriptionOptions) {
    const subject = await getAuthSubjectFromSession();
    if (!subject) return { error: 'Unauthorized' };
    const result = await startManualTranscription(subject, recordingId, options);
    if (result.success) wakeRecordingJobs();
    return result;
}
