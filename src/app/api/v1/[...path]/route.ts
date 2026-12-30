import { hasUnlimitedInternalAccess } from '@/lib/billing/funding-source';
import { isBillingEnabled } from '@/lib/access-control-common';
import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { ApiError, MAX_FILE_BYTES, PART_BYTES, SESSION_MS, UploadSchema, URL_SECONDS, idempotencyKey, simpleUploadLimit } from '@/lib/integrations/contracts';
import { authenticateApi, requireScope } from '@/lib/integrations/tokens';
import { accountUsage } from '@/lib/integrations/account-usage';
import { apiHandler, apiRateLimit, apiResponse, corsHeaders, jsonBody } from '@/lib/integrations/http';
import { cancelUpload, completeUpload, createUpload, ensureUploading, ownedUpload, uploadResponse } from '@/lib/integrations/uploads';
import { ingestionStorage } from '@/lib/integrations/storage';
import { apiRecording, listRecordings, readRecordingStatusBatch, recordingResponse, RecordingStatusBatchSchema } from '@/lib/integrations/recordings';
import { getSignedR2Url } from '@/lib/r2';
import { getTeamSettings } from '@/lib/team-policy';
import { simpleUpload } from '@/lib/integrations/simple-upload';
import { recordingJobStatus, requestTranscription } from '@/lib/integrations/jobs';
import { openApiDocument } from '@/lib/integrations/openapi';
import { directUploadLengthsVerified, expectedPartLength } from '@/lib/integrations/upload-policy';
import { readAccessibleTranscript, readAccessibleTranscriptContext, RecordingSearchSchema, searchAccessibleRecordings } from '@/lib/integrations/recording-access';
import { resolveRecordingContact } from '@/lib/integrations/recording-contacts';
import { requestRecordingDeletion } from '@/lib/integrations/recording-deletions';
import { handleRecordingAction, transcriptionRequest } from '@/lib/integrations/recording-actions';
import { handlePersonal } from '@/lib/integrations/personal';
import { handleTranscription } from '@/lib/integrations/transcription';
import { createRecordingWebhook, deleteRecordingWebhook, listRecordingWebhookDeliveries, listRecordingWebhooks, replayRecordingWebhookDelivery, webhookEndpointSchema } from '@/lib/integrations/recording-webhooks';
import { recordingWebhooksSupported } from '@/lib/integrations/recording-webhook-events';
import { recordCompanyArchiveAccess } from '@/lib/company-archive-audit';

export const runtime = 'nodejs';
export const maxDuration = 300;
type Context = { params: Promise<{ path: string[] }> };
async function dispatch(request: NextRequest, context: Context) {
    return apiHandler(async requestId => {
        const path = (await context.params).path; const method = request.method;
        if (method === 'GET' && path.join('/') === 'openapi.json') return Response.json(openApiDocument(), { headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
        if (method === 'GET' && path.join('/') === 'capabilities') return apiResponse({ apiVersion: 'v1', authentication: 'api-token', authenticationMethods: ['api-token', 'oauth2'], mcpEndpoint: '/mcp/v1', uploadModes: [...(directUploadLengthsVerified() ? ['direct-multipart'] : []), 'multipart-form'], maxFileSize: directUploadLengthsVerified() ? MAX_FILE_BYTES : simpleUploadLimit(), simpleUploadMaxFileSize: simpleUploadLimit(), partSize: PART_BYTES, uploadSessionSeconds: SESSION_MS / 1000, signedUrlSeconds: URL_SECONDS, formats: ['mp3', 'wav', 'm4a', 'mp4', 'webm'], maxTranscriptionFileSize: 2 * 1024 ** 3, notifications: 'polling', recordingStatusBatchSize: 100, outboundWebhooks: recordingWebhooksSupported() }, 200, requestId);
        const actor = await authenticateApi(request.headers);
        await apiRateLimit(actor, method === 'POST' && (path.join('/') === 'uploads' || path.join('/') === 'recordings'));
        const respond = (data: unknown, status = 200) => apiResponse(data, status, requestId);
        if (path.join('/') === 'me' && method === 'GET') {
            const team = await getTeamSettings();
            return respond({
                user: { id: actor.user._id.toString(), name: actor.user.name, role: actor.user.role },
                company: team.enabled,
                scopes: actor.principal.scopes, expiresAt: actor.principal.expiresAt?.toISOString() ?? null,
                storageUsed: actor.user.storageUsed, storageAllocation: actor.user.storageAllocation,
                storageUnlimited: hasUnlimitedInternalAccess(actor.user, isBillingEnabled()),
                processing: team.enabled ? { mode: team.transcriptionMode, provider: team.transcriptionProvider }
                    : { mode: actor.user.transcriptionSettings.autoTranscribe ? 'automatic' : 'manual', provider: actor.user.transcriptionSettings.defaultProvider },
                retention: team.enabled ? team.retentionPolicy : actor.user.storageSettings.deletionPolicy,
                plan: accountUsage(actor),
            });
        }
        if (path[0] === 'transcription') return respond(await handleTranscription(actor, path.slice(1), request));
        if (['dashboard', 'contacts', 'files', 'preferences', 'providers', 'notifications', 'exports'].includes(path[0])) {
            return respond(await handlePersonal(actor, path, request));
        }
        if (path[0] === 'webhooks') {
            requireScope(actor, 'webhooks:manage');
            if (path.length === 1 && method === 'GET') return respond(await listRecordingWebhooks(actor));
            if (path.length === 1 && method === 'POST') return respond(await createRecordingWebhook(actor, await jsonBody(request, webhookEndpointSchema)), 201);
            if (path.length === 2 && method === 'DELETE') return respond(await deleteRecordingWebhook(actor, path[1]));
            if (path.length === 3 && path[2] === 'deliveries' && method === 'GET') return respond(await listRecordingWebhookDeliveries(actor, path[1]));
            if (path.length === 5 && path[2] === 'deliveries' && path[4] === 'replay' && method === 'POST') {
                return respond(await replayRecordingWebhookDelivery(actor, path[1], path[3]), 202);
            }
        }
        if (path[0] === 'uploads') {
            requireScope(actor, 'recordings:upload');
            if (path.length === 1 && method === 'POST') {
                const session = await createUpload(actor, await jsonBody(request, UploadSchema), idempotencyKey(request.headers));
                return respond(uploadResponse(session), 201);
            }
            if (path.length >= 2) {
                const session = await ownedUpload(actor, path[1]);
                if (path.length === 2 && method === 'GET') {
                    const parts = session.state === 'uploading' && session.storageUploadId ? await ingestionStorage.parts(session.stagingKey, session.storageUploadId) : undefined;
                    return respond(uploadResponse(session, parts));
                }
                if (path.length === 2 && method === 'DELETE') return respond(await cancelUpload(session));
                if (path.length === 3 && path[2] === 'parts' && method === 'POST') {
                    ensureUploading(session);
                    if (!directUploadLengthsVerified()) throw new ApiError(503, 'direct_upload_unverified', 'Use bounded multipart-form uploads until this bucket passes signed-length verification.');
                    if (session.mode !== 'direct' || !session.storageUploadId) throw new ApiError(409, 'invalid_upload_mode', 'This session does not accept direct-upload parts.');
                    const body = await jsonBody(request, z.object({ partNumbers: z.array(z.number().int().min(1).max(Math.ceil(session.input.fileSize / PART_BYTES))).min(1).max(50) }).strict());
                    return respond({ parts: await Promise.all([...new Set(body.partNumbers)].map(async partNumber => ({ partNumber, method: 'PUT', url: await ingestionStorage.sign(session.stagingKey, session.storageUploadId!, partNumber, expectedPartLength(session.input.fileSize, partNumber)), size: expectedPartLength(session.input.fileSize, partNumber), expiresAt: new Date(Date.now() + URL_SECONDS * 1000).toISOString(), headers: {} }))) });
                }
                if (path.length === 3 && path[2] === 'complete' && method === 'POST') {
                    const result = await completeUpload(session);
                    wakeRecordingJobs();
                    return respond(uploadResponse(result));
                }
            }
        }
        if (path[0] === 'recordings') {
            if (path.length === 2 && path[1] === 'search' && method === 'POST') return respond(await searchAccessibleRecordings(actor, await jsonBody(request, RecordingSearchSchema)));
            if (path.length === 2 && path[1] === 'status' && method === 'POST') return respond(await readRecordingStatusBatch(actor, await jsonBody(request, RecordingStatusBatchSchema)));
            if (path.length === 3 && path[1] === 'contacts' && path[2] === 'resolve' && method === 'GET') {
                return respond(await resolveRecordingContact(actor, Object.fromEntries(request.nextUrl.searchParams)));
            }
            if (path.length === 3 && path[2] === 'transcript' && method === 'GET') return respond(await readAccessibleTranscript(actor, path[1], Object.fromEntries(request.nextUrl.searchParams)));
            if (path.length === 4 && path[2] === 'transcript' && path[3] === 'context' && method === 'GET') {
                const query = Object.fromEntries(request.nextUrl.searchParams);
                const { segmentIndex, offset, ...other } = query;
                return respond(await readAccessibleTranscriptContext(actor, path[1], {
                    ...other,
                    segmentIndex: /^\d+$/.test(segmentIndex ?? '') ? Number(segmentIndex) : segmentIndex,
                    offset: /^\d+$/.test(offset ?? '') ? Number(offset) : offset,
                }));
            }
            if (path.length === 1 && method === 'GET') return respond(await listRecordings(actor, request.nextUrl.searchParams));
            if (path.length === 1 && method === 'POST') {
                requireScope(actor, 'recordings:upload');
                const result = await simpleUpload(request, actor, idempotencyKey(request.headers));
                wakeRecordingJobs();
                return respond(uploadResponse(result), 201);
            }
            if (path.length === 2 && method === 'GET') {
                const recording = await apiRecording(actor, path[1], 'read');
                const processing = await recordingJobStatus(recording.authSubject, recording._id.toHexString());
                await recordCompanyArchiveAccess(actor.user, recording.authSubject, 'COMPANY_RECORDING_VIEW', path[1], { channel: 'integration' });
                return respond({ ...recordingResponse(recording, true), processing });
            }
            if (path.length === 2 && method === 'DELETE') {
                const deletion = await requestRecordingDeletion(actor, path[1]);
                return respond(deletion, deletion.state === 'pending' ? 202 : 200);
            }
            if (path.length === 3 && path[2] === 'download' && method === 'GET') {
                const recording = await apiRecording(actor, path[1], 'download');
                const url = await getSignedR2Url(recording.r2Key, 300);
                await recordCompanyArchiveAccess(actor.user, recording.authSubject, 'COMPANY_RECORDING_AUDIO_LINK', path[1], { channel: 'integration' });
                return respond({ url, expiresAt: new Date(Date.now() + 300_000).toISOString() });
            }
            if (path.length === 3 && path[2] === 'transcribe' && method === 'POST') {
                const recording = await apiRecording(actor, path[1], 'transcribe');
                const { reprocess, options } = await transcriptionRequest(actor, recording, request);
                const result = await requestTranscription(actor.principal.owner, recording, options, reprocess);
                wakeRecordingJobs();
                return respond(result, 202);
            }
            if (path.length >= 3) return respond(await handleRecordingAction(actor, path.slice(1), request));
        }
        throw new ApiError(404, 'not_found', 'API endpoint not found.');
    });
}
export const GET = dispatch;
export const POST = dispatch;
export const DELETE = dispatch;
export async function OPTIONS() { return new Response(null, { status: 204, headers: { ...corsHeaders, 'Cache-Control': 'no-store' } }); }
