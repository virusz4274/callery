import { API_TOKEN_PREFIX, MAX_FILE_BYTES, PART_BYTES, SCOPES, simpleUploadLimit } from './contracts';
import { publicEnv } from '@/lib/public-env';
import { PERSONAL_API_SCOPES, SCOPE_LABELS } from './shared';
import { MAX_SEGMENT_CHANGES } from '@/lib/transcript-edit-limits';

export function openApiDocument() {
    const managed = publicEnv.NEXT_PUBLIC_ENABLE_BILLING;
    const scopes = SCOPES.filter(scope => scope !== 'account:usage' || managed);
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const json = (schema: unknown) => ({ 'application/json': { schema } });
    const response = (schema: unknown, description = 'Success') => ({ description, content: json({ type: 'object', required: ['success', 'data', 'requestId'], properties: { success: { const: true }, data: schema, requestId: { type: 'string' } } }) });
    const operation = (summary: string, scope: string | null, schema: unknown, body?: unknown, status = '200') => ({
        summary, ...(scope ? {
            security: [{ apiToken: [] }, { oauth2: scope === 'authenticated' ? [] : scope.split(' or ')[0].split(' and ') }],
            'x-required-scope': scope,
        } : { security: [] }),
        responses: { [status]: response(schema), default: { description: 'Error (400, 401, 402, 403, 404, 409, 410, 413, 415, 429, 500, 501, 503)', content: json(ref('Error')) } },
        ...(body ? { requestBody: { required: true, content: json(body) } } : {}),
    });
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
    const deletion = operation('Request permanent deletion of an owned recording', 'recordings:delete', ref('RecordingDeletion'), undefined, '202');
    const string = { type: 'string' };
    const boolean = { type: 'boolean' };
    const instant = { type: 'string', format: 'date-time' };
    const dateBoundary = { anyOf: [{ type: 'string', format: 'date' }, instant] };
    const object = { type: 'object' };
    const array = (items: unknown) => ({ type: 'array', items });
    const fields = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
    const input = (properties: Record<string, unknown>, required: string[] = []) => ({ ...fields(properties, required), additionalProperties: false });
    const query = (name: string, schema: unknown = string) => ({ name, in: 'query', schema });
    const ok = fields({ success: { const: true } }, ['success']);
    const transcribe = 'recordings:read and recordings:transcribe';
    const edit = 'recordings:read and recordings:edit';
    const share = 'recordings:read and recordings:download and recordings:share';
    const exportScopes = 'archive:export and recordings:read and recordings:download';
    const bulkImportId = { type: 'string', format: 'uuid', description: 'Owned held import created via POST /transcription/imports.' };
    const provider = { enum: ['soniox', 'elevenlabs', 'gemini', 'openai_compat'] };
    const revision = { type: 'string', pattern: '^[a-f0-9]{64}$' };
    const edits = { expectedRevision: revision, expectedVersion: nonnegativeInteger };
    const replacement = input(edits, ['expectedRevision', 'expectedVersion']);
    const draft = {
        name: { ...string, minLength: 1, maxLength: 120 }, provider, model: string, reviewedMultiplier: { type: 'number', exclusiveMinimum: 0 },
        recordingIds: { ...array(contactId), minItems: 1, maxItems: 1000, uniqueItems: true }, forLongRecordings: { const: true },
    };
    const processingSettings = { autoTranscribe: boolean, defaultProvider: provider, defaultModel: string, longRecordingProvider: { enum: ['none', 'elevenlabs', 'soniox'] } };
    const activityDigest = { enum: ['off', 'weekly', 'monthly'] };
    const retention = { enum: ['never', '3m', '6m', '1y'] };
    const profile = { firstName: string, lastName: string, phoneNumber: string };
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
        bulkImportId,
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
            '/dashboard': { get: operation('Read personal recording statistics', 'recordings:read',
                fields({ totalRecordings: nonnegativeInteger, newThisMonth: nonnegativeInteger, unknownCallers: nonnegativeInteger, avgDuration: { type: 'number' } })) },
            '/files': { get: { ...operation('Browse owned active files by caller, year and month', 'recordings:read',
                fields({ items: array(object), folders: array(object), folderExists: boolean, nextCursor: { type: ['string', 'null'] } })),
                parameters: [{ ...query('folder', { ...array(string), maxItems: 3 }), style: 'form', explode: true }, query('cursor')] } },
            '/providers': { get: operation('List available processing providers and limits', 'recordings:read', fields({ providers: array(object) })) },
            '/preferences': {
                get: operation('Read profile and effective preferences', 'account:settings', ref('Preferences')),
                post: operation('Update preferences. Processing also requires recordings:transcribe and retention requires recordings:delete.',
                    'account:settings', ref('Preferences'), input({ ...profile, timezone: string, transcriptionSettings: input(processingSettings),
                        storageSettings: input({ deletionPolicy: retention }), notificationSettings: input({ activityDigest }) })),
            },
            '/contacts': { get: { ...operation('Search the personal contacts directory', 'contacts:read',
                fields({ contacts: array(ref('PersonalContact')), totalCount: nonnegativeInteger, sync: object })),
                parameters: [query('search'), query('skip', nonnegativeInteger), query('limit', { type: 'integer', minimum: 1, maximum: 100, default: 20 })] } },
            '/contacts/{id}': { parameters: [id], get: operation('Read one personal contact', 'contacts:read', ref('PersonalContact')) },
            '/contacts/sync': { post: operation('Sync previously connected Google Contacts', 'contacts:sync', ok) },
            '/contacts/disconnect': { post: operation('Disconnect Google Contacts', 'contacts:sync', ok) },
            '/notifications': { get: { ...operation('List notifications', 'notifications:manage',
                fields({ notifications: array(object), unreadCount: nonnegativeInteger, nextCursor: { type: ['string', 'null'] } })), parameters: [query('cursor')] } },
            '/notifications/read': { post: operation('Mark one or all notifications as read', 'notifications:manage', ok, {
                oneOf: [input({ id: contactId }, ['id']), input({ all: { const: true } }, ['all'])],
            }) },
            '/notifications/clear': { post: operation('Clear notification history', 'notifications:manage', ok, input({ confirm: { const: true } }, ['confirm'])) },
            '/exports': {
                get: operation('Inspect the current export and temporary archive download links', exportScopes, fields({ job: { type: ['object', 'null'] } })),
                post: operation('Request a personal export or retry the supplied job', exportScopes,
                    fields({ success: { const: true }, jobId: contactId, cached: { type: 'boolean' }, emailAvailable: { type: 'boolean' } },
                        ['success', 'jobId', 'emailAvailable']), input({ jobId: contactId })),
            },
            '/transcription/imports': { post: operation('Create a held import without automatic processing', 'recordings:upload',
                fields({ importId: bulkImportId, mode: { const: 'held' } }, ['importId', 'mode']), input({})) },
            '/transcription/progress': { get: { ...operation('Read progress for up to ten batches', 'recordings:read', fields({ batches: array(object) })),
                parameters: [{ ...query('id', { ...array(string), minItems: 1, maxItems: 10 }), required: true, style: 'form', explode: true }] } },
            '/transcription/workspace': { get: { ...operation('List held recordings and transcription batches', 'recordings:read',
                fields({ waiting: array(object), batches: array(object), providers: array(object), waitingTotal: nonnegativeInteger,
                    batchesTotal: nonnegativeInteger, waitingNextCursor: { type: ['string', 'null'] }, batchesNextCursor: { type: ['string', 'null'] } })),
                parameters: [query('waitingAfter'), query('batchesAfter')] } },
            '/transcription/batches': { post: operation('Save a draft batch without starting processing', transcribe, fields({ batch: object }), input(draft, ['recordingIds'])) },
            '/transcription/batches/{id}': { parameters: [id], post: operation('Update a batch. Review and approve the exact ordered selection before starting, resuming or retrying.',
                transcribe, fields({ batch: object, success: boolean }), { oneOf: [
                    input({ ...draft, action: { enum: ['edit', 'remove', 'pause', 'exclude_deleted', 'adopt_policy'] } }, ['action']),
                    input({ ...draft, action: { enum: ['start', 'resume', 'retry'] }, approveProcessing: { const: true }, acknowledgeProviderOutcome: boolean },
                        ['action', 'approveProcessing', 'provider', 'model', 'recordingIds', 'reviewedMultiplier']),
                ] }) },
            '/transcription/indexing': { post: operation('Check search indexing or approve a bounded job', transcribe,
                fields({ status: object, queued: nonnegativeInteger, alreadyReady: nonnegativeInteger, needsReview: nonnegativeInteger }),
                { ...input({ scope: input({ ...organization, contactId, startDate: string, endDate: string }), approvedMaximum: { type: 'integer', minimum: 1, maximum: 100 },
                    approveProcessing: { const: true } }, ['scope']), dependentRequired: { approvedMaximum: ['approveProcessing'], approveProcessing: ['approvedMaximum'] } }) },
            '/uploads': { post: { ...startUpload('Initialize or recover resumable upload', ref('UploadInput')), parameters: [idem] } },
            '/uploads/{id}': { parameters: [id], get: operation('Read session and storage-confirmed uploaded parts', 'recordings:upload', ref('UploadSession')), delete: operation('Cancel unfinished upload', 'recordings:upload', ref('UploadSession')) },
            '/uploads/{id}/parts': { parameters: [id], post: operation('Get fresh signed PUT URLs for parts', 'recordings:upload', { type: 'object', properties: { parts: { type: 'array', items: { type: 'object', properties: { partNumber: { type: 'integer' }, method: { const: 'PUT' }, url: { type: 'string', format: 'uri' }, size: { type: 'integer' }, expiresAt: { type: 'string', format: 'date-time' }, headers: { type: 'object' } } } } } }, { type: 'object', additionalProperties: false, required: ['partNumbers'], properties: { partNumbers: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'integer', minimum: 1, maximum: Math.ceil(MAX_FILE_BYTES / PART_BYTES) } } } }) },
            '/uploads/{id}/complete': { parameters: [id], post: operation('Verify and finalize recording; safe to retry', 'recordings:upload', ref('UploadSession')) },
            '/recordings': {
                get: { ...operation('List accessible recordings', 'recordings:read or company:recordings:read', { type: 'object', properties: { recordings: { type: 'array', items: ref('Recording') }, page: { type: 'integer' }, limit: { type: 'integer' }, totalCount: { type: 'integer' }, totalPages: { type: 'integer' } } }), parameters: [
                    ...['page', 'limit', 'search', 'source', 'externalId', 'startDate', 'endDate'].map(name => ({ name, in: 'query', schema: name === 'page' || name === 'limit' ? { type: 'integer', minimum: 1, maximum: name === 'limit' ? 100 : 100000 } : { type: 'string' } })),
                    { name: 'contactId', in: 'query', schema: contactId },
                    query('sort', { enum: ['newest', 'oldest', 'longest', 'shortest'] }), query('needsTranscription', boolean),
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
            '/recordings/{id}/organize': { parameters: [id], post: operation('Update stars, archive state and tags', edit, ref('RecordingDetail'),
                { ...input({ isStarred: boolean, isArchived: boolean, tags: organization.tags, expectedTags: organization.tags }),
                    anyOf: [{ required: ['isStarred'] }, { required: ['isArchived'] }, { required: ['tags'] }],
                    dependentRequired: { tags: ['expectedTags'], expectedTags: ['tags'] } }) },
            '/recordings/{id}/shares': { parameters: [id],
                get: operation('List public links for your recording', share, fields({ shares: array(ref('Share')) })),
                post: operation('Create a public recording link with a future expiration', share, ref('Share'), input({ expiresAt: instant }, ['expiresAt'])) },
            '/recordings/{id}/shares/{shareId}': { parameters: [id, { ...id, name: 'shareId' }],
                delete: operation('Revoke a public recording link', 'recordings:read and recordings:share', fields({ revoked: { const: true } })) },
            '/recordings/{id}/editor': { parameters: [id], get: operation('Read edit revision, version and original corrected segments', edit,
                fields({ revision: { type: ['string', 'null'] }, version: nonnegativeInteger, originalTexts: { ...object, additionalProperties: string } })) },
            '/recordings/{id}/transcript/refresh': { parameters: [id], post: operation('Refresh stale AI outputs, search or resume interrupted work',
                edit + ' and recordings:transcribe', fields({ message: string }), input({ expectedRevision: revision, mode: { enum: ['search', 'all', 'resume'] } },
                    ['expectedRevision', 'mode'])) },
            '/recordings/{id}/transcript': { parameters: [id],
                post: operation('Correct text and speaker aliases without starting AI processing', edit, ref('RecordingDetail'),
                    input({ ...edits, speakerNames: { ...object, additionalProperties: { ...string, maxLength: 100 } },
                        changes: { ...array({ ...input({ index: nonnegativeInteger, text: { ...string, minLength: 1 }, reset: { const: true } }, ['index']),
                            oneOf: [{ required: ['text'] }, { required: ['reset'] }] }), maxItems: MAX_SEGMENT_CHANGES } }, replacement.required)),
                get: { ...operation('Read a bounded transcript page; stale cursors return 409 transcript_changed', 'recordings:read or company:recordings:read', ref('TranscriptPage')), parameters: [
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
            '/recordings/{id}/transcribe': { parameters: [id], post: operation('Queue transcription. Reprocessing also requires recordings:read and recordings:edit.',
                'recordings:transcribe', fields({ jobId: string, recordingId: string, state: { const: 'queued' } }, ['jobId', 'recordingId', 'state']),
                { ...input({ provider, model: { ...string, minLength: 1, maxLength: 120 }, reprocess: { const: true }, replaceTranscriptEdits: replacement,
                    acknowledgeProviderOutcome: { ...boolean, description: 'Explicitly confirm that an uncertain previous provider outcome has been reviewed before retrying.' } }),
                    dependentRequired: { reprocess: ['replaceTranscriptEdits'], replaceTranscriptEdits: ['reprocess'] } }, '202') },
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
        components: { securitySchemes: { apiToken: { type: 'http', scheme: 'bearer', bearerFormat: `${API_TOKEN_PREFIX}...`, description: `Available scopes: ${scopes.join(', ')}` }, oauth2: { type: 'oauth2', flows: { authorizationCode: {
            authorizationUrl: '/api/auth/oauth2/authorize', tokenUrl: '/api/auth/oauth2/token', scopes: {
                'recordings:read': 'Read personal recordings and transcripts', 'recordings:upload': 'Upload recordings',
                'recordings:download': 'Download personal audio', 'recordings:transcribe': 'Request transcription', offline_access: 'Refresh this connection',
                ...Object.fromEntries(PERSONAL_API_SCOPES.map(scope => [scope, SCOPE_LABELS[scope]])),
                ...(managed && { 'account:usage': 'Read personal plan and usage' }),
            },
        } } } }, schemas: {
            Capabilities: { type: 'object', required: ['apiVersion', 'authentication', 'uploadModes', 'maxFileSize', 'simpleUploadMaxFileSize', 'partSize', 'uploadSessionSeconds', 'signedUrlSeconds', 'formats', 'maxTranscriptionFileSize', 'notifications'], properties: { apiVersion: { const: 'v1' }, authentication: { const: 'api-token' }, authenticationMethods: { type: 'array', items: { enum: ['api-token', 'oauth2'] } }, mcpEndpoint: { const: '/mcp/v1' }, uploadModes: { type: 'array', items: { enum: ['direct-multipart', 'multipart-form'] } }, maxFileSize: { type: 'integer', minimum: 1, maximum: MAX_FILE_BYTES }, simpleUploadMaxFileSize: { type: 'integer', maximum: 25 * 1024 ** 2 }, partSize: { const: PART_BYTES }, uploadSessionSeconds: { const: 86400 }, signedUrlSeconds: { const: 900 }, formats: { type: 'array', items: { enum: ['mp3', 'wav', 'm4a', 'mp4', 'webm'] } }, maxTranscriptionFileSize: { const: 2 * 1024 ** 3 }, notifications: { const: 'polling' }, recordingStatusBatchSize: { const: 100 }, outboundWebhooks: { type: 'boolean', description: 'Whether this runtime supports registering and dispatching signed recording webhooks.' } } },
            Share: fields({ id: contactId, url: { ...string, format: 'uri' }, createdAt: instant, expiresAt: instant, revokedAt: instant,
                status: { enum: ['active', 'expired', 'revoked'] } }, ['id', 'url', 'createdAt', 'expiresAt', 'status']),
            Preferences: fields({ ...profile, email: string, activityDigest, retention, company: boolean, processing: fields(processingSettings) }),
            PersonalContact: fields({ id: contactId, name: string, phoneNumbers: array(string), email: { type: ['string', 'null'] },
                jobTitle: { type: ['string', 'null'] }, company: { type: ['string', 'null'] }, totalRecordings: nonnegativeInteger, lastRecordingAt: { ...instant, type: ['string', 'null'] } }),
            AccountCapabilities: { type: 'object', required: ['user', 'scopes', 'expiresAt', 'storageUsed', 'storageAllocation', 'processing', 'retention'], properties: {
                company: boolean,
                user: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' } } },
                scopes: { type: 'array', items: { enum: scopes } }, expiresAt: { type: ['string', 'null'], format: 'date-time' },
                storageUsed: { type: 'number' }, storageAllocation: { type: 'number' },
                storageUnlimited: { type: 'boolean', description: 'When true, storageAllocation does not limit archive size. Upload limits still apply.' },
                processing: { type: 'object', properties: { mode: { enum: ['off', 'automatic', 'manual'] }, provider: { type: 'string' } } },
                retention: { type: 'string' },
                ...(managed && { plan: {
                    type: 'object', description: 'Only with account:usage. Storage is in bytes and transcription in weighted seconds.',
                    required: ['name', 'status', 'transcriptionUsed', 'transcriptionReserved', 'transcriptionAllocation', 'storageAllowance'],
                    properties: {
                        name: { type: 'string' }, status: { enum: ['active', 'trial', 'ending', 'expired', 'attention'] },
                        accessUntil: { type: 'string', format: 'date-time' },
                        transcriptionUsed: nonnegativeInteger, transcriptionReserved: nonnegativeInteger,
                        transcriptionAllocation: nonnegativeInteger, storageAllowance: nonnegativeInteger,
                    },
                } }),
            } },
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
                startDate: dateBoundary, endDate: { ...dateBoundary, description: 'Inclusive date or timestamp. A date alone includes the full UTC day.' },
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
                type: 'object', required: ['summary', 'transcript', 'languageCode', 'transcriptionProvider', 'transcriptionModel'], properties: {
                    transcriptRevision: { type: ['string', 'null'] }, transcriptVersion: nonnegativeInteger, transcriptRefreshPending: boolean,
                    summary: { type: ['string', 'null'] }, transcript: { type: ['array', 'null'], items: ref('TranscriptSegment') },
                    languageCode: { type: ['string', 'null'] }, transcriptionProvider: { type: ['string', 'null'] }, transcriptionModel: { type: ['string', 'null'] },
                    processing: { type: ['object', 'null'], required: ['state', 'error'], description: 'Active or latest processing job, or null if no job exists.',
                        properties: { state: { type: 'string', enum: ['pending', 'running', 'submitted', 'completed', 'failed', 'needs_review'] },
                            error: { type: ['string', 'null'] }, processingStatus: ref('ProcessingStatus') } },
                },
            }] },
            UploadSession: { type: 'object', required: ['id', 'state', 'fileSize', 'partSize', 'partCount', 'expiresAt', 'recordingId'], properties: {
                bulkImportId,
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
