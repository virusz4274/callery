import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { serverEnv } from '@/lib/config';
import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { logger } from '@/lib/logger';
import { applySonioxCallback } from '@/lib/webhooks/soniox-callback';
import { persistSonioxCallback } from '@/lib/webhooks/soniox-inbox';
import { readBoundedTranscriptionText } from '@/services/transcription/response';
import type { SonioxWebhookPayload } from '@/services/transcription/soniox/soniox-api-types';

export const runtime = 'nodejs';

function validSecret(received: string | null, expected: string): boolean {
    if (!received) return false;
    const left = Buffer.from(received), right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
}

export async function POST(request: Request) {
    const expectedSecret = serverEnv.SONIOX_WEBHOOK_SECRET;
    if (!expectedSecret) return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    if (!validSecret(request.headers.get('X-Soniox-Secret'), expectedSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let payload: SonioxWebhookPayload;
    try {
        payload = JSON.parse(await readBoundedTranscriptionText(request, 8 * 1024));
    } catch {
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    if (!payload || typeof payload.id !== 'string' || !payload.id || payload.id.length > 200
        || !['completed', 'error'].includes(payload.status)) {
        return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    payload = { id: payload.id, status: payload.status };
    const query = new URL(request.url).searchParams;
    const compactAttempt = query.get('attempt');
    try {
        if (compactAttempt) {
            if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(compactAttempt)) {
                return NextResponse.json({ error: 'Invalid attempt' }, { status: 400 });
            }
            const accepted = await persistSonioxCallback(compactAttempt, payload);
            if (accepted) wakeRecordingJobs();
            return NextResponse.json({ success: true, status: accepted ? 'received' : 'ignored_stale_attempt' });
        }
        const recordingId = query.get('recordingId');
        const authSubject = query.get('authSubject');
        const jobId = query.get('jobId');
        const attemptId = query.get('attemptId');
        if (!recordingId || !authSubject || !jobId || !attemptId) {
            return NextResponse.json({ success: true, status: 'ignored_missing_metadata' });
        }
        if (!ObjectId.isValid(recordingId)) {
            return NextResponse.json({ success: true, status: 'ignored_invalid_recording_id' });
        }
        const result = await applySonioxCallback({ recordingId, authSubject, jobId, attemptId }, payload);
        if (result.body.status && ['queued', 'error_recorded', 'needs_review', 'completed'].includes(result.body.status)) wakeRecordingJobs();
        return NextResponse.json(result.body, { status: result.httpStatus });
    } catch {
        logger.error('[Soniox Webhook] Could not persist authenticated notification');
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
}
