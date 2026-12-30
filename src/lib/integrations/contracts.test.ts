import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, UploadSchema, TokenSchema, fingerprint, idempotencyKey } from './contracts';
import { newCredential, tokenIsActive, tokenResponse, type ApiToken } from './tokens';
import { recordingResponse } from './recordings';
import { transcriptContext, transcriptPage } from './recording-access';
import { uploadResponse, type UploadSession } from './uploads';
import type { recordingJobStatus } from './jobs';
import { ObjectId } from 'mongodb';
import type { Recording, User } from '@/lib/db/types';
import { openApiDocument } from './openapi';
import { jsonBody, apiHandler } from './http';
import { Readable } from 'node:stream';
import { getStorageClient } from '@/lib/r2';
import { ingestionStorage } from './storage';

test('upload metadata requires timezone and source for external IDs, and bounds metadata', () => {
    const base = { fileName: 'call.wav', fileSize: 44 };
    assert.ok(UploadSchema.safeParse({ ...base, recordedAt: '2026-10-09T12:00:00+05:30', source: 'crm', externalId: 'abc', metadata: { deal: 42 } }).success);
    for (const invalid of [{ fileSize: 1.5 }, { recordedAt: '2026-10-09T12:00:00' }, { externalId: 'abc' }, { metadata: { huge: 'x'.repeat(17000) } }, { metadata: { a: { b: { c: { d: { e: {} } } } } } }, { owner: 'other' }]) assert.equal(UploadSchema.safeParse({ ...base, ...invalid }).success, false);
    assert.equal(TokenSchema.safeParse({ name: 'CRM', scopes: ['admin'] }).success, false);
});
test('idempotency fingerprints ignore JSON field order but include values', () => {
    assert.equal(fingerprint({ b: 2, a: { y: 1, x: 2 } }), fingerprint({ a: { x: 2, y: 1 }, b: 2 }));
    assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
    assert.throws(() => idempotencyKey(new Headers()), ApiError);
    assert.match(idempotencyKey(new Headers({ 'Idempotency-Key': 'one-upload' })), /^[a-f\d]{64}$/);
});
test('credentials are random, non-recoverable through DTOs, and obey account revocation', () => {
    const one = newCredential(); const two = newCredential();
    assert.match(one.secret, /^callery_[A-Za-z0-9_-]{43}$/); assert.notEqual(one.secret, two.secret);
    assert.equal(one.prefix, one.secret.slice(0, 16));
    assert.notEqual(one.hash, one.secret);
    const now = new Date(); const token: ApiToken = { _id: 'token', owner: 'owner', integrationId: 'client', name: 'Sync', hash: one.hash, prefix: one.prefix, scopes: ['recordings:upload'], createdAt: now, credentialIssuedAt: now, expiresAt: new Date(now.getTime() + 1000) };
    const user = { authSubject: 'owner' } as User;
    assert.ok(tokenIsActive(token, user, now));
    assert.equal(tokenIsActive(token, null, now), false);
    for (const fields of [{ disabled: true }, { teamInvitationPending: true }, { softDelete: { isDeleted: true } }, { accessRevokedAt: now }]) assert.equal(tokenIsActive(token, { ...user, ...fields } as User, now), false);
    assert.equal(tokenIsActive({ ...token, revokedAt: now }, user, now), false);
    assert.equal(tokenIsActive(token, user, new Date(now.getTime() + 2000)), false);
    const json = JSON.stringify(tokenResponse(token)); assert.ok(!json.includes(one.hash)); assert.ok(!json.includes(one.secret)); assert.ok(!json.includes('integrationId'));
});
test('recording DTO excludes secrets and omits transcripts from lists', () => {
    const date = new Date();
    const recording = { _id: new ObjectId(), authSubject: 'private-owner', r2Key: 'private/key', summaryEmbedding: [1], externalTranscriptionId: 'provider-private', fileName: 'a.wav', recordedAt: date, createdAt: date, updatedAt: date, fullTranscript: [{ text: 'hello' }] } as unknown as Recording;
    const list = JSON.stringify(recordingResponse(recording));
    for (const field of ['authSubject', 'r2Key', 'summaryEmbedding', 'externalTranscriptionId', 'hello']) assert.ok(!list.includes(field), field);
    assert.ok(JSON.stringify(recordingResponse(recording, true)).includes('hello'));
});
test('bounded JSON and typed errors provide actionable status without leaking internals', async () => {
    const invalid = await apiHandler(async () => { await jsonBody(new Request('https://app.test/api', { method: 'POST', body: '{oops' }), UploadSchema); return new Response(); });
    assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error.code, 'invalid_json');
    const huge = await apiHandler(async () => { await jsonBody(new Request('https://app.test/api', { method: 'POST', body: 'x'.repeat(65537) }), UploadSchema); return new Response(); });
    assert.equal(huge.status, 413);
    const limit = await apiHandler(async () => { throw new ApiError(429, 'rate_limited', 'Retry later', 3); });
    assert.equal(limit.headers.get('Retry-After'), '3'); assert.equal(limit.headers.get('Cache-Control'), 'no-store'); assert.ok(limit.headers.get('X-Request-Id'));
});
test('OpenAPI documents every implemented public operation and valid schema references', () => {
    const document = openApiDocument(); assert.equal(document.openapi, '3.1.0');
    for (const path of ['/capabilities', '/me', '/uploads', '/uploads/{id}', '/uploads/{id}/parts', '/uploads/{id}/complete', '/recordings', '/recordings/search', '/recordings/status', '/recordings/contacts/resolve', '/recordings/{id}', '/recordings/{id}/transcript', '/recordings/{id}/transcript/context', '/recordings/{id}/download', '/recordings/{id}/transcribe', '/webhooks', '/webhooks/{id}/deliveries', '/webhooks/{id}/deliveries/{deliveryId}/replay', '/openapi.json']) assert.ok(path in document.paths, path);
    assert.ok('x-required-scope' in document.paths['/recordings/{id}'].delete);
    assert.equal(document.paths['/recordings/{id}'].delete['x-required-scope'], 'recordings:delete');
    assert.deepEqual(document.paths['/recordings/{id}'].delete.security, [{ apiToken: [] }, { oauth2: ['recordings:delete'] }]);
    for (const path of ['/recordings/{id}/organize', '/recordings/{id}/editor', '/recordings/{id}/transcript/refresh',
        '/recordings/{id}/shares', '/recordings/{id}/shares/{shareId}', '/contacts', '/contacts/{id}', '/contacts/sync',
        '/contacts/disconnect', '/files', '/preferences', '/providers', '/notifications', '/notifications/read',
        '/notifications/clear', '/exports', '/transcription/workspace', '/transcription/imports', '/transcription/batches',
        '/transcription/batches/{id}', '/transcription/progress', '/transcription/indexing']) assert.ok(path in document.paths, path);
    for (const path of Object.values(document.paths)) {
        for (const operation of Object.values(path)) {
            if (!('security' in operation)) continue;
            for (const requirement of operation.security) {
                if ('oauth2' in requirement) for (const scope of requirement.oauth2 ?? []) {
                    assert.ok(scope in document.components.securitySchemes.oauth2.flows.authorizationCode.scopes, scope);
                }
            }
        }
    }
    assert.equal(document.paths['/webhooks'].post['x-required-scope'], 'webhooks:manage');
    for (const path of ['/recordings/{id}/transcript/context', '/recordings/contacts/resolve'] as const) {
        const operation = document.paths[path].get;
        assert.ok('x-required-scope' in operation);
        assert.equal(operation['x-required-scope'], 'recordings:read');
    }
    assert.ok(document.paths['/recordings'].get.parameters.some(parameter => parameter.name === 'contactId'));
    const serialized = JSON.stringify(document);
    for (const match of serialized.matchAll(/#\/components\/schemas\/([^"\s]+)/g)) assert.ok(match[1] in document.components.schemas, match[1]);
    assert.equal(document.components.schemas.TranscriptSegment.additionalProperties, false);
    assert.equal('source' in document.components.schemas.TranscriptSegment.properties, false);
    assert.ok(document.paths['/recordings'].get.parameters.some(parameter => parameter.name === 'tags' && 'explode' in parameter && parameter.explode));
    assert.ok('archiveState' in document.components.schemas.RecordingSearchInput.properties);
    assert.equal(document.components.securitySchemes.apiToken.bearerFormat, 'callery_...');
});

test('OpenAPI describes CRM upload inputs and the resumable session returned to a client', () => {
    const { UploadInput, UploadSession: sessionSchema } = openApiDocument().components.schemas;
    const input = UploadSchema.parse({ fileName: 'fixture.wav', fileSize: 16044, mimeType: 'audio/wav',
        recordedAt: '2026-10-09T12:00:00+05:30', contactId: null, contactName: 'Synthetic caller', phoneNumber: '+12025550123',
        bulkImportId: '00000000-0000-4000-8000-000000000001',
        source: 'fixture-crm', externalId: 'call-42', metadata: { dealId: 'deal-42' }, tags: ['sales'] });
    assert.deepEqual(Object.keys(UploadInput.properties).sort(), Object.keys(input).sort());
    assert.deepEqual(UploadInput.dependentRequired.externalId, ['source']);
    const session = { _id: 'fixture', state: 'uploading', input, expiresAt: new Date(0) } as UploadSession;
    assert.deepEqual(sessionSchema.required.toSorted(), Object.keys(uploadResponse(session)).sort());
    assert.equal(uploadResponse({ ...session, bulkImportId: input.bulkImportId }).bulkImportId, input.bulkImportId);
    const part = { partNumber: 1, etag: 'fixture-etag', size: input.fileSize };
    const result = uploadResponse(session, [part]);
    assert.equal(result.recordingId, null);
    assert.ok(sessionSchema.properties.recordingId.type.includes('null'));
    assert.deepEqual(sessionSchema.properties.parts.items.required.toSorted(), Object.keys(part).sort());
});

test('OpenAPI covers recording, job and transcript fields when a transcript survives a failed enrichment', () => {
    const schemas = openApiDocument().components.schemas;
    const date = new Date(0);
    const recording: Recording = {
        _id: new ObjectId(), authSubject: 'fixture', r2Key: 'fixture', recordedAt: date, createdAt: date, updatedAt: date,
        contactId: null, contactName: null, phoneNumber: 'Unknown', normalizedPhoneNumber: '', tags: [], isArchived: false, isStarred: false,
        fileName: 'fixture.wav', fileSize: 16044, standardizedDisplayName: 'Synthetic call', mimeType: 'audio/wav', duration: 1,
        integration: { source: 'fixture-crm', externalId: 'call-42', metadata: { dealId: 'deal-42' }, fingerprint: 'private' },
        transcriptionStatus: 'failed', transcriptionEnrichmentPending: true,
        processingStatus: { stage: 'summary', state: 'failed', code: 'provider_quota', retryAction: 'resume_enrichment', providerOutcome: 'responded' },
        fullTranscript: [{ text: 'Synthetic text', speakerId: 's1', start: 0, end: 1, words: [] }],
    };
    const list = recordingResponse(recording);
    assert.deepEqual(Object.keys(schemas.Recording.properties).sort(), Object.keys(list).sort());
    assert.ok(list.processingStatus?.retryAction);
    assert.deepEqual(Object.keys(schemas.ProcessingStatus.properties).sort(), Object.keys(list.processingStatus).sort());
    assert.ok(schemas.ProcessingStatus.properties.retryAction.enum.includes(list.processingStatus.retryAction));
    assert.ok(schemas.ProcessingProgress.properties.enrichmentState.enum.includes(list.processingProgress.enrichmentState));
    const batch = schemas.RecordingStatusBatch.properties.recordings.items.properties;
    assert.deepEqual(batch.processingProgress, schemas.Recording.properties.processingProgress);
    assert.deepEqual(batch.processingStatus.anyOf, [schemas.Recording.properties.processingStatus, { type: 'null' }]);

    const processing: NonNullable<Awaited<ReturnType<typeof recordingJobStatus>>> = {
        state: 'failed', error: 'Fixture error', processingStatus: recording.processingStatus,
    };
    const detail = { ...recordingResponse(recording, true), processing };
    const fields = schemas.RecordingDetail.allOf[1];
    assert.ok('properties' in fields);
    assert.deepEqual(Object.keys({ ...schemas.Recording.properties, ...fields.properties }).sort(), Object.keys(detail).sort());
    assert.deepEqual(fields.properties.processing.properties.processingStatus, schemas.Recording.properties.processingStatus);
    assert.ok(fields.properties.processing.type.includes('null'));
    const page = transcriptPage(recording, {});
    const context = transcriptContext(recording, { segmentIndex: 0 });
    assert.deepEqual(Object.keys(schemas.TranscriptPage.properties).sort(), Object.keys(page).sort());
    assert.deepEqual(Object.keys(schemas.TranscriptContext.properties).sort(), Object.keys(context).sort());
    assert.deepEqual(Object.keys(schemas.TranscriptPage.properties.segments.items.properties).sort(), Object.keys(page.segments[0]).sort());
});

test('audio validation distinguishes an interrupted storage read from invalid content', async t => {
    const client = getStorageClient();
    const send = t.mock.method(client, 'send', async () => ({ Body: Readable.from((async function* () {
        yield Buffer.from('RIFF'); throw new Error('connection interrupted');
    })()) }));
    await assert.rejects(ingestionStorage.validate('test', 'audio/wav', 100), (error: unknown) => error instanceof ApiError && error.status === 503);
    send.mock.mockImplementation(async () => ({ Body: Readable.from(Buffer.from('invalid audio')) }));
    await assert.rejects(ingestionStorage.validate('test', 'audio/wav', 13), (error: unknown) => error instanceof ApiError && error.status === 400);
});
