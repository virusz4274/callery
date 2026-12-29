import { API_TOKEN_PREFIX, MAX_FILE_BYTES, PART_BYTES, SCOPES, simpleUploadLimit } from './contracts';

export function openApiDocument() {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const json = (schema: unknown) => ({ 'application/json': { schema } });
    const response = (schema: unknown, description = 'Success') => ({ description, content: json({ type: 'object', required: ['success', 'data', 'requestId'], properties: { success: { const: true }, data: schema, requestId: { type: 'string' } } }) });
    const operation = (summary: string, scope: string | null, schema: unknown, body?: unknown, status = '200') => ({ summary, ...(scope ? { security: [{ apiToken: [] }, { oauth2: [] }], 'x-required-scope': scope } : { security: [] }), responses: { [status]: response(schema), default: { description: 'Error (400, 401, 402, 403, 404, 409, 410, 413, 415, 429, 500, 501, 503)', content: json(ref('Error')) } }, ...(body ? { requestBody: { required: true, content: json(body) } } : {}) });
    const startUpload = (summary: string, body?: unknown) => operation(summary, 'recordings:upload', ref('UploadSession'), body, '201');
    const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
    const idem = { name: 'Idempotency-Key', in: 'header', required: true, description: 'Reuse the same key for retries. Keys are retained for at least seven days.', schema: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[!-~]+$' } };
    const organization = {
        archiveState: { type: 'string', enum: ['active', 'archived', 'all'], default: 'active' },
        isStarred: { type: 'boolean', description: 'Filter starred or unstarred recordings.' },
        tags: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 64 }, description: 'All tags must match, ignoring case and surrounding whitespace. Use repeated tags query parameters for GET requests.' },
    };
    const transcriptMetadata = {
        speakerNames: { type: 'object', additionalProperties: { type: 'string' }, description: 'User-assigned names keyed by diarized speaker ID; never inferred from name mentions.' },
        derivedContentStale: { type: 'object', properties: { summary: { type: 'boolean' }, transliteration: { type: 'boolean' }, embedding: { type: 'boolean' } }, description: 'AI outputs awaiting refresh after transcript correction. A stale summary is returned as null.' },
    };
    const nonnegativeInteger = { type: 'integer', minimum: 0 };
    const contactId = { type: 'string', pattern: '^[a-fA-F0-9]{24}$' };
    const deliveryId = { name: 'deliveryId', in: 'path', required: true, schema: { type: 'string' } };
    const tokenOnly = (summary: string, scope: string, schema: unknown, body?: unknown, status = '200') => ({
        ...operation(summary, scope, schema, body, status), security: [{ apiToken: [] }], 'x-required-scope': scope,
    });
    const deletion = tokenOnly('Request permanent deletion of an owned recording', 'recordings:delete', ref('RecordingDeletion'), undefined, '202');
    const transcriptionStatus = { type: 'string', enum: ['pending', 'processing', 'completed', 'failed'] };
    const transcriptFragment = { type: 'object', required: ['segmentIndex', 'from', 'to', 'text', 'speakerId', 'speakerLabel', 'url'], properties: {
        segmentIndex: nonnegativeInteger, from: nonnegativeInteger, to: nonnegativeInteger, text: { type: 'string' },
        speakerId: { type: 'string' }, speakerLabel: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, url: { type: 'string', format: 'uri' },
    } };
    const recording = { type: 'object', required: ['id', 'fileName', 'fileSize', 'recordedAt', 'transcriptionStatus', 'processingProgress', 'source', 'externalId', 'metadata'], properties: {
        id: { type: 'string' }, url: { type: 'string', format: 'uri', description: 'Authenticated Callery app link. Opening it requires access.' },
        contactId: { type: ['string', 'null'] }, contactName: { type: ['string', 'null'] }, phoneNumber: { type: 'string' },
        fileName: { type: 'string' }, displayName: { type: 'string' }, fileSize: { type: 'integer' }, mimeType: { type: 'string' }, duration: { type: 'integer' },
        recordedAt: { type: 'string', format: 'date-time' }, createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' },
        transcriptionStatus, processingStatus: ref('ProcessingStatus'), processingProgress: ref('ProcessingProgress'),
        tags: { type: 'array', items: { type: 'string' } }, isArchived: { type: 'boolean' }, isStarred: { type: 'boolean' },
        source: { type: ['string', 'null'] }, externalId: { type: ['string', 'null'] }, metadata: { type: 'object' }, ...transcriptMetadata,
    } };
    const upload = { type: 'object', additionalProperties: false, required: ['fileName', 'fileSize'], dependentRequired: { externalId: ['source'] }, properties: {
        fileName: { type: 'string', minLength: 1, maxLength: 255 }, fileSize: { type: 'integer', minimum: 1, maximum: MAX_FILE_BYTES },
        mimeType: { type: 'string', minLength: 1, maxLength: 127 }, recordedAt: { type: 'string', format: 'date-time', description: 'ISO timestamp with timezone.' },
        contactId: { ...contactId, type: ['string', 'null'] }, contactName: { type: ['string', 'null'], maxLength: 200 }, phoneNumber: { type: 'string', maxLength: 40 },
        tags: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 64 } },
        source: { type: 'string', minLength: 1, maxLength: 100 }, externalId: { type: 'string', minLength: 1, maxLength: 255, description: 'Unique per owner and source.' },
        metadata: { type: 'object', propertyNames: { maxLength: 100 }, description: 'JSON object of up to 16 KiB and five nesting levels.' },
    } };
    return {
        openapi: '3.1.0', info: { title: 'Callery Recording API', version: '1.0.0', description: 'Use your instance URL and a named API token from Settings → Integrations. Uploads follow account/company processing policy. Retrieve results by polling, in batches, or with signed outbound events where supported. Upload/read tokens may trigger account-configured automatic transcription; transcription scope controls explicit requests.' }, servers: [{ url: '/api/v1' }],
        paths: {
            '/capabilities': { get: operation('Discover API limits and upload modes', null, ref('Capabilities')) },
            '/me': { get: operation('Read token permissions and effective account policy', 'authenticated', ref('AccountCapabilities')) },
            '/uploads': { post: { ...startUpload('Initialize or recover resumable upload', ref('UploadInput')), parameters: [idem] } },
            '/uploads/{id}': { parameters: [id], get: operation('Read session and storage-confirmed uploaded parts', 'recordings:upload', ref('UploadSession')), delete: operation('Cancel unfinished upload', 'recordings:upload', ref('UploadSession')) },
            '/uploads/{id}/parts': { parameters: [id], post: operation('Get fresh signed PUT URLs for parts', 'recordings:upload', { type: 'object', properties: { parts: { type: 'array', items: { type: 'object', properties: { partNumber: { type: 'integer' }, method: { const: 'PUT' }, url: { type: 'string', format: 'uri' }, size: { type: 'integer' }, expiresAt: { type: 'string', format: 'date-time' }, headers: { type: 'object' } } } } } }, { type: 'object', additionalProperties: false, required: ['partNumbers'], properties: { partNumbers: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'integer', minimum: 1, maximum: Math.ceil(MAX_FILE_BYTES / PART_BYTES) } } } }) },
            '/uploads/{id}/complete': { parameters: [id], post: operation('Verify and finalize recording; safe to retry', 'recordings:upload', ref('UploadSession')) },
            '/recordings': {
                get: { ...operation('List accessible recordings', 'recordings:read or company:recordings:read', { type: 'object', properties: { recordings: { type: 'array', items: ref('Recording') }, page: { type: 'integer' }, limit: { type: 'integer' }, totalCount: { type: 'integer' }, totalPages: { type: 'integer' } } }), parameters: [
                    ...['page', 'limit', 'search', 'source', 'externalId', 'startDate', 'endDate'].map(name => ({ name, in: 'query', schema: name === 'page' || name === 'limit' ? { type: 'integer', minimum: 1, maximum: name === 'limit' ? 100 : 100000 } : { type: 'string' } })),
                    { name: 'contactId', in: 'query', schema: contactId },
                    ...Object.entries(organization).map(([name, schema]) => ({ name, in: 'query', schema, ...(name === 'tags' ? { style: 'form', explode: true } : {}) })),
                ] },
                post: { ...startUpload('Upload one file through the server'), parameters: [idem], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['metadata', 'file'], properties: { metadata: { type: 'string', description: 'UploadInput serialized as JSON. This field MUST precede file.' }, file: { type: 'string', format: 'binary', description: `Maximum ${simpleUploadLimit()} bytes; runtime body limits may be lower.` } } } } } } },
            },
            '/recordings/search': { post: operation('Search personal recordings by meaning and keywords, with evidence and index coverage', 'recordings:read', ref('RecordingSearchResult'), ref('RecordingSearchInput')) },
            '/recordings/status': { post: operation('Read processing status for up to 100 accessible recording IDs', 'recordings:read or company:recordings:read',
                ref('RecordingStatusBatch'), { type: 'object', additionalProperties: false, required: ['recordingIds'], properties: {
                    recordingIds: { type: 'array', minItems: 1, maxItems: 100, items: contactId },
                } }) },
            '/recordings/contacts/resolve': { get: { ...operation('Resolve a linked personal recording contact by name', 'recordings:read', ref('RecordingContactResolution')), parameters: [
                { name: 'name', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } },
            ] } },
            '/recordings/{id}/transcript': { parameters: [id], get: { ...operation('Read a bounded transcript page; stale cursors return 409 transcript_changed', 'recordings:read or company:recordings:read', ref('TranscriptPage')), parameters: [
                { name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 1024 } },
                { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
                { name: 'revision', in: 'query', schema: { type: 'string', maxLength: 128 } },
            ] } },
            '/recordings/{id}/transcript/context': { parameters: [id], get: { ...operation('Read a short window around a transcript match in an owned recording', 'recordings:read', ref('TranscriptContext')), parameters: [
                { name: 'segmentIndex', in: 'query', required: true, schema: nonnegativeInteger },
                { name: 'offset', in: 'query', schema: nonnegativeInteger, description: 'UTF-16 offset within the anchor segment, as returned by search.' },
                { name: 'revision', in: 'query', schema: { type: 'string', minLength: 1, maxLength: 128 }, description: 'Expected transcript revision. A stale revision returns 409 transcript_changed.' },
            ] } },
            '/recordings/{id}': { parameters: [id], get: operation('Read recording and available transcript', 'recordings:read or company:recordings:read', ref('RecordingDetail')),
                delete: { ...deletion, responses: { ...deletion.responses, '200': response(ref('RecordingDeletion'), 'No recording remains under this owner and ID') } } },
            '/recordings/{id}/download': { parameters: [id], get: operation('Create a five-minute playback/download URL', 'recordings:download or company:recordings:download', { type: 'object', properties: { url: { type: 'string', format: 'uri' }, expiresAt: { type: 'string', format: 'date-time' } } }) },
            '/recordings/{id}/transcribe': { parameters: [id], post: operation('Queue transcription of an owned recording', 'recordings:transcribe', { type: 'object', required: ['jobId', 'recordingId', 'state'], properties: { jobId: { type: 'string' }, recordingId: { type: 'string' }, state: { const: 'queued' } } }, { type: 'object', additionalProperties: false, properties: { provider: { enum: ['soniox', 'elevenlabs', 'gemini', 'openai_compat'] }, model: { type: 'string', minLength: 1, maxLength: 120 }, acknowledgeProviderOutcome: { type: 'boolean', description: 'Explicitly confirm that an uncertain previous provider outcome has been reviewed before retrying.' } } }, '202') },
            '/webhooks': {
                get: tokenOnly('List outbound webhooks', 'webhooks:manage', { type: 'array', items: ref('RecordingWebhook') }),
                post: tokenOnly('Create a webhook with a one-time signing secret', 'webhooks:manage', { allOf: [ref('RecordingWebhook'), {
                    type: 'object', required: ['signingSecret'], properties: { signingSecret: { type: 'string' } },
                }] }, { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string', format: 'uri' } } }, '201'),
            },
            '/webhooks/{id}': { parameters: [id], delete: tokenOnly('Disable an outbound webhook', 'webhooks:manage',
                { type: 'object', properties: { deleted: { const: true } } }) },
            '/webhooks/{id}/deliveries': { parameters: [id], get: tokenOnly('List recent deliveries', 'webhooks:manage',
                { type: 'array', items: ref('RecordingWebhookDelivery') }) },
            '/webhooks/{id}/deliveries/{deliveryId}/replay': { parameters: [id, deliveryId],
                post: tokenOnly('Queue a retained delivery for replay with the same event ID', 'webhooks:manage', ref('RecordingWebhookDelivery'), undefined, '202') },
            '/openapi.json': { get: { summary: 'OpenAPI contract', security: [], responses: { '200': { description: 'OpenAPI 3.1 document', content: json({ type: 'object' }) } } } },
        },
        components: { securitySchemes: { apiToken: { type: 'http', scheme: 'bearer', bearerFormat: `${API_TOKEN_PREFIX}...`, description: `Available scopes: ${SCOPES.join(', ')}` }, oauth2: { type: 'oauth2', flows: { authorizationCode: {
            authorizationUrl: '/api/auth/oauth2/authorize', tokenUrl: '/api/auth/oauth2/token', scopes: {
                'recordings:read': 'Read personal recordings and transcripts', 'recordings:upload': 'Upload recordings',
                'recordings:download': 'Download personal audio', 'recordings:transcribe': 'Request transcription', offline_access: 'Refresh this connection',
            },
        } } } }, schemas: {
            Capabilities: { type: 'object', required: ['apiVersion', 'authentication', 'uploadModes', 'maxFileSize', 'simpleUploadMaxFileSize', 'partSize', 'uploadSessionSeconds', 'signedUrlSeconds', 'formats', 'maxTranscriptionFileSize', 'notifications'], properties: { apiVersion: { const: 'v1' }, authentication: { const: 'api-token' }, authenticationMethods: { type: 'array', items: { enum: ['api-token', 'oauth2'] } }, mcpEndpoint: { const: '/mcp/v1' }, uploadModes: { type: 'array', items: { enum: ['direct-multipart', 'multipart-form'] } }, maxFileSize: { type: 'integer', minimum: 1, maximum: MAX_FILE_BYTES }, simpleUploadMaxFileSize: { type: 'integer', maximum: 25 * 1024 ** 2 }, partSize: { const: PART_BYTES }, uploadSessionSeconds: { const: 86400 }, signedUrlSeconds: { const: 900 }, formats: { type: 'array', items: { enum: ['mp3', 'wav', 'm4a', 'mp4', 'webm'] } }, maxTranscriptionFileSize: { const: 2 * 1024 ** 3 }, notifications: { const: 'polling' }, recordingStatusBatchSize: { const: 100 }, outboundWebhooks: { type: 'boolean', description: 'Whether this runtime supports registering and dispatching signed recording webhooks.' } } },
            AccountCapabilities: { type: 'object', required: ['user', 'scopes', 'expiresAt', 'storageUsed', 'storageAllocation', 'processing', 'retention'], properties: { user: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' } } }, scopes: { type: 'array', items: { enum: [...SCOPES] } }, expiresAt: { type: ['string', 'null'], format: 'date-time' }, storageUsed: { type: 'number' }, storageAllocation: { type: 'number' }, storageUnlimited: { type: 'boolean', description: 'When true, storageAllocation does not limit archive size. Upload limits still apply.' }, processing: { type: 'object', properties: { mode: { enum: ['off', 'automatic', 'manual'] }, provider: { type: 'string' } } }, retention: { type: 'string' } } },
            UploadInput: upload, Recording: recording,
            ProcessingProgress: { type: 'object', required: ['transcriptAvailable', 'enrichmentState'], properties: {
                transcriptAvailable: { type: 'boolean', description: 'An earlier transcript may remain available during a retry.' },
                enrichmentState: { type: 'string', enum: ['not_started', 'pending', 'running', 'blocked', 'failed', 'needs_review', 'completed'] },
            } },
            ProcessingStatus: { type: 'object', required: ['stage', 'state'], properties: {
                stage: { type: 'string', enum: ['transcription', 'summary', 'transliteration', 'embedding', 'completed'] },
                state: { type: 'string', enum: ['running', 'blocked', 'failed', 'needs_review', 'completed'] },
                code: { type: 'string' },
                retryAction: { type: 'string', enum: ['retry_transcription', 'resume_enrichment', 'review_provider', 'contact_admin', 'none'],
                    description: 'Review uncertain provider outcomes before retrying. Resuming enrichment uses the saved transcript.' },
                providerOutcome: { type: 'string', enum: ['not_started', 'responded', 'unknown'] },
            } },
            RecordingDeletion: { type: 'object', required: ['id', 'state'], properties: { id: contactId, state: { enum: ['pending', 'deleted'] } } },
            RecordingStatusBatch: { type: 'object', required: ['recordings'], properties: { recordings: { type: 'array', maxItems: 100, items: {
                type: 'object', required: ['id', 'found'], properties: {
                    id: contactId, found: { type: 'boolean' }, updatedAt: { type: 'string', format: 'date-time' },
                    transcriptionStatus, processingStatus: { anyOf: [ref('ProcessingStatus'), { type: 'null' }] },
                    processingProgress: ref('ProcessingProgress'),
                    summaryAvailable: { type: 'boolean' }, deletionPending: { type: 'boolean' },
                },
            } } } },
            RecordingWebhook: { type: 'object', required: ['id', 'url', 'createdAt'], properties: {
                id: { type: 'string' }, url: { type: 'string', format: 'uri' }, createdAt: { type: 'string', format: 'date-time' },
            } },
            RecordingWebhookDelivery: { type: 'object', properties: {
                id: { type: 'string' }, state: { enum: ['pending', 'delivered', 'failed'] }, attempts: nonnegativeInteger,
                nextAttemptAt: { type: ['string', 'null'], format: 'date-time' }, lastAttemptAt: { type: ['string', 'null'], format: 'date-time' },
                lastHttpStatus: { type: ['integer', 'null'] }, lastOutcome: { type: ['string', 'null'] },
                expiresAt: { type: 'string', format: 'date-time' }, event: { type: 'object', properties: {
                    id: { type: 'string' }, type: { enum: ['recording.processing_completed', 'recording.processing_failed', 'recording.deleted'] },
                    occurredAt: { type: 'string', format: 'date-time' }, recordingId: contactId, status: { enum: ['completed', 'failed', 'needs_review', 'deleted'] },
                } },
            } },
            RecordingSearchInput: { type: 'object', additionalProperties: false, required: ['query'], properties: {
                expectedMode: { type: 'string', enum: ['vector', 'fallback'], description: 'Use the first page’s mode on subsequent pages to preserve the ranking.' },
                query: { type: 'string', minLength: 1, maxLength: 2000 }, page: { type: 'integer', minimum: 1, maximum: 100000, default: 1 },
                pageSize: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, contactId: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
                startDate: { type: 'string', format: 'date' }, endDate: { type: 'string', format: 'date', description: 'Inclusive UTC date; must not precede startDate.' },
                ...organization,
            } },
            SearchEvidence: { type: 'object', required: ['text', 'segmentIndex', 'transcriptRevision', 'url'], properties: {
                text: { type: 'string' }, segmentIndex: { type: 'integer' }, transcriptRevision: { type: 'string', description: 'Expected revision for indexed evidence. Omit the context revision parameter when this value is empty.' },
                sources: { type: 'array', items: { type: 'object', required: ['segmentIndex', 'from', 'to'],
                    properties: { segmentIndex: nonnegativeInteger, from: nonnegativeInteger, to: nonnegativeInteger } } },
                offset: { ...nonnegativeInteger, description: 'UTF-16 position of the match within the anchor segment.' },
                start: { type: 'number' }, end: { type: 'number' }, url: { type: 'string', format: 'uri' },
            } },
            RecordingSearchResult: { type: 'object', required: ['recordings', 'page', 'pageSize', 'totalCount', 'hasMore', 'mode', 'coverage'], properties: {
                recordings: { type: 'array', items: { allOf: [ref('Recording'), { type: 'object', properties: { summary: { type: ['string', 'null'] }, matches: { type: 'array', items: ref('SearchEvidence') } } }] } },
                page: { type: 'integer' }, pageSize: { type: 'integer' }, totalCount: { type: 'integer', description: 'Semantic result counts describe the bounded ranked window, not exhaustive semantic coverage.' },
                hasMore: { type: 'boolean' }, mode: { enum: ['vector', 'fallback'] }, fallbackReason: { type: 'string' }, resultLimit: { type: 'integer' },
                coverage: { type: 'object', properties: Object.fromEntries(['ready', 'pending', 'failed', 'total'].map(name => [name, { type: 'integer' }])) },
            } },
            TranscriptPage: { type: 'object', required: ['recordingId', 'url', 'revision', 'transcriptionStatus', 'speakerNames', 'derivedContentStale', 'totalSegments', 'segments', 'nextCursor'], description: 'At most 16000 UTF-16 text characters and limit fragments per page. A large segment can continue in the next page. Timestamps exist only when supplied by transcription.', properties: {
                ...transcriptMetadata,
                recordingId: { type: 'string' }, url: { type: 'string', format: 'uri' }, revision: { type: 'string' }, transcriptionStatus, totalSegments: nonnegativeInteger, nextCursor: { type: ['string', 'null'] },
                segments: { type: 'array', maxItems: 100, items: transcriptFragment },
            } },
            TranscriptContext: { type: 'object', required: ['recordingId', 'url', 'revision', 'anchorSegmentIndex', 'anchorOffset', 'segments', 'truncated'], properties: {
                recordingId: { type: 'string' }, url: { type: 'string', format: 'uri' }, revision: { type: 'string' },
                anchorSegmentIndex: nonnegativeInteger, anchorOffset: nonnegativeInteger, segments: { type: 'array', maxItems: 7, items: transcriptFragment },
                truncated: { type: 'boolean', description: 'Some text within the requested context window was omitted to respect the response limit.' },
            } },
            RecordingContactResolution: { type: 'object', required: ['status', 'contacts', 'hasMore'], properties: {
                status: { enum: ['matched', 'ambiguous', 'not_found'] }, hasMore: { type: 'boolean' },
                contacts: { type: 'array', maxItems: 5, items: { type: 'object', required: ['contactId', 'name', 'lastRecordedAt'], properties: {
                    contactId, name: { type: 'string' }, lastRecordedAt: { type: 'string', format: 'date-time' },
                } } },
            } },
            TranscriptSegment: { type: 'object', additionalProperties: false, required: ['text', 'speakerId', 'words'], properties: {
                text: { type: 'string' }, speakerId: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, transliteratedText: { type: 'string' },
                words: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, speakerId: { type: 'string' }, confidence: { type: 'number' } } } },
            } },
            RecordingDetail: { allOf: [ref('Recording'), {
                type: 'object', required: ['summary', 'transcript', 'languageCode', 'transcriptionProvider', 'transcriptionModel', 'processing'], properties: {
                    summary: { type: ['string', 'null'] }, transcript: { type: ['array', 'null'], items: ref('TranscriptSegment') },
                    languageCode: { type: ['string', 'null'] }, transcriptionProvider: { type: ['string', 'null'] }, transcriptionModel: { type: ['string', 'null'] },
                    processing: { type: ['object', 'null'], required: ['state', 'error'], description: 'Active or latest processing job, or null if no job exists.',
                        properties: { state: { type: 'string', enum: ['pending', 'running', 'submitted', 'completed', 'failed', 'needs_review'] },
                            error: { type: ['string', 'null'] }, processingStatus: ref('ProcessingStatus') } },
                },
            }] },
            UploadSession: { type: 'object', required: ['id', 'state', 'fileSize', 'partSize', 'partCount', 'expiresAt', 'recordingId'], properties: {
                id: { type: 'string' }, state: { type: 'string', enum: ['initializing', 'uploading', 'finalizing', 'completed', 'cancelled', 'expired'] },
                fileSize: { type: 'integer' }, partSize: { const: PART_BYTES }, partCount: { type: 'integer' }, expiresAt: { type: 'string', format: 'date-time' },
                recordingId: { type: ['string', 'null'] }, errorCode: { type: 'string' },
                parts: { type: 'array', items: { type: 'object', required: ['partNumber', 'etag', 'size'],
                    properties: { partNumber: { type: 'integer' }, etag: { type: 'string' }, size: { type: 'integer' } } } },
            } },
            Error: { type: 'object', required: ['success', 'error', 'requestId'], properties: { success: { const: false }, requestId: { type: 'string' }, error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
        } },
    };
}
