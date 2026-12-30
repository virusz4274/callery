'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getRecordingForActor } from '@/lib/team-policy';
import { toRecordingResponse } from '@/lib/db/converters';
import { transcriptEditor, saveTranscriptCorrections, RefreshSchema, refreshCorrectedTranscript } from '@/lib/transcript-edit-service';
import { TranscriptCorrectionSchema, type TranscriptCorrectionInput } from '@/lib/transcript-corrections';

async function editableRecording(id: string, expectedActor: string) {
    if (!/^[a-f\d]{24}$/i.test(id)) throw new Error('Recording not found.');
    const actor = await getAuthSubjectFromSession();
    if (!actor || actor !== expectedActor) throw new Error('The signed-in account changed. Reload before editing.');
    const recording = await getRecordingForActor(id, actor);
    if (!recording) throw new Error('Recording not found or editing access was removed.');
    return { actor, recording };
}

export async function getTranscriptEditorAction(id: string, expectedActor: string) {
    try {
        const { recording } = await editableRecording(id, expectedActor);
        return { success: true as const, ...transcriptEditor(recording) };
    } catch (error) { return { success: false as const, error: error instanceof Error ? error.message : 'Transcript editing is unavailable.' }; }
}

export async function saveTranscriptCorrectionsAction(id: string, raw: TranscriptCorrectionInput) {
    try {
        const input = TranscriptCorrectionSchema.parse(raw);
        const { recording } = await editableRecording(id, input.expectedActor);
        const updated = await saveTranscriptCorrections(recording, input);
        revalidatePath('/recordings'); revalidatePath('/files');
        return { success: true as const, recording: toRecordingResponse(updated) };
    } catch (error) {
        return { success: false as const, error: error instanceof z.ZodError ? 'Check the corrected text and speaker names.' : error instanceof Error ? error.message : 'Corrections could not be saved.' };
    }
}

export async function refreshCorrectedTranscriptAction(id: string, raw: z.input<typeof RefreshSchema>) {
    try {
        const input = RefreshSchema.parse(raw);
        const { recording } = await editableRecording(id, input.expectedActor);
        return await refreshCorrectedTranscript(recording, input);
    } catch (error) { return { success: false as const, error: error instanceof z.ZodError ? 'Choose valid refresh options.' : error instanceof Error ? error.message : 'AI refresh could not be queued.' }; }
}
