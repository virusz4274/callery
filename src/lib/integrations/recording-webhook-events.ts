import { createHash } from 'node:crypto';
import { workerBindings } from '@/lib/worker-bindings';

export const RECORDING_WEBHOOKS = 'recording_webhooks';
export const RECORDING_WEBHOOK_DELIVERIES = 'recording_webhook_deliveries';

export interface RecordingWebhookEvent {
    id: string;
    type: 'recording.processing_completed' | 'recording.processing_failed' | 'recording.deleted';
    occurredAt: string;
    recordingId: string;
    status: 'completed' | 'failed' | 'needs_review' | 'deleted';
}

// Workers do not have the socket address pinning used for customer destinations.
export function recordingWebhooksSupported(): boolean {
    return workerBindings() === undefined;
}

export function recordingWebhookEvent(owner: string, recordingId: string, status: RecordingWebhookEvent['status'],
    identity: string[], occurredAt = new Date()): RecordingWebhookEvent {
    const id = createHash('sha256').update(JSON.stringify([owner, recordingId, status, ...identity])).digest('hex');
    return {
        id,
        type: status === 'deleted' ? 'recording.deleted' : status === 'completed' ? 'recording.processing_completed' : 'recording.processing_failed',
        occurredAt: occurredAt.toISOString(), recordingId, status,
    };
}

/** The outcome is persisted in the same update as the terminal job state. */
export function recordingWebhookOutcome(job: { _id: string; owner: string; recordingId: string; kind?: string; attemptId?: string; attemptHistory?: unknown[] },
    status: 'completed' | 'failed' | 'needs_review', occurredAt = new Date()) {
    if (!recordingWebhooksSupported() || job.kind === 'search_index') return {};
    const event = recordingWebhookEvent(job.owner, job.recordingId, status,
        [job._id, job.attemptId ?? `before-admission:${job.attemptHistory?.length ?? 0}`], occurredAt);
    return { $addToSet: { webhookEvents: event } };
}
