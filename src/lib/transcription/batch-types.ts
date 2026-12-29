import type { TranscriptionProviderId } from '@/services/transcription/factory';
import type { ProcessingStatus } from './processing-errors';
import type { ProviderRecordingLimits } from './long-recordings';

export type BatchStatus = 'draft' | 'running' | 'paused' | 'completed' | 'needs_review';

export interface WaitingRecording {
    id: string;
    fileName: string;
    fileSize?: number;
    displayName: string;
    duration: number;
    recordedAt: string;
    /** Calendar date from the filename, independent of the viewer's timezone. */
    dateKey: string | null;
    importId: string;
}

export interface BatchRecording extends WaitingRecording {
    status: 'pending' | 'processing' | 'completed' | 'failed';
    jobState?: 'pending' | 'running' | 'submitted' | 'completed' | 'failed' | 'needs_review';
    error?: string;
    processingStatus?: ProcessingStatus;
    processingProgress?: import('./progress').ProcessingProgress;
}

export function batchApproval(batch: Pick<BatchResponse, 'provider' | 'model' | 'recordingIds'>) {
    return { recordingIds: batch.recordingIds, provider: batch.provider, model: batch.model };
}

export interface BatchResponse {
    requiredPolicy?: { provider: TranscriptionProviderId; model: string };
    id: string;
    name: string;
    dateKey: string | null;
    recordingIds: string[];
    recordings: BatchRecording[];
    provider: TranscriptionProviderId;
    model?: string;
    status: BatchStatus;
    createdAt: string;
    updatedAt: string;
    totalDuration: number;
    completedCount: number;
    failedCount: number;
    error?: string;
}

export type BatchRecordingProgress = Pick<BatchRecording, 'id' | 'status' | 'jobState' | 'error' | 'processingStatus' | 'processingProgress'>;

export interface BatchProgress extends Pick<BatchResponse, 'id' | 'status' | 'updatedAt' | 'completedCount' | 'failedCount' | 'error'> {
    recordings: BatchRecordingProgress[];
}

export const MAX_BATCH_PROGRESS_IDS = 10;

export interface TranscriptionImport {
    _id: string;
    owner: string;
    createdAt: Date;
}

export interface BatchSelection {
    recordingIds: string[];
    name: string;
    dateKey: string | null;
    provider: TranscriptionProviderId;
    model?: string;
    /** A separate long-recording draft must still support callbacks on start. */
    forLongRecordings?: boolean;
    totalDuration: number;
}

export interface TranscriptionBatch extends BatchSelection {
    _id: string;
    owner: string;
    status: BatchStatus;
    createdAt: Date;
    updatedAt: Date;
    error?: string;
    pauseRequested?: boolean;
    materializedCount?: number;
    materializedAt?: Date;
    materialized?: boolean;
    materializationLease?: { token: string; until: Date };
    reconciledAt?: Date;
    /** Saved before reserving recordings, allowing standalone MongoDB recovery. */
    reservationUpdate?: BatchSelection;
    reservationReleasePending?: boolean;
    /** Only an explicitly approved retry may restart a batch after a worker interruption. */
    retryUpdate?: { token: string; target: 'paused' | 'running'; members: { recordingId: string; attemptId?: string }[] };
    removing?: boolean;
}

export interface BatchProvider extends ProviderRecordingLimits {
    id: TranscriptionProviderId;
    name: string;
    description: string;
    multiplier: number;
}

export interface TranscriptionWorkspace {
    waiting: WaitingRecording[];
    batches: BatchResponse[];
    providers: BatchProvider[];
    waitingNextCursor: string | null;
    batchesNextCursor: string | null;
    waitingTotal: number;
    batchesTotal: number;
}
