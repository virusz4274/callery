import assert from 'node:assert/strict';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { ObjectId } from 'mongodb';
import { idempotencyKey } from '../src/lib/integrations/contracts.ts';
import { dodoFixture } from './dodo-acceptance-transport.mjs';

const fileName = 'dodo-included-recording.wav';

export async function createDodoRecordingUploader({ request, token, audio, key, name, scopes = ['recordings:upload'] }) {
  const settings = await request('/api/user/profile', { transcriptionSettings: { autoTranscribe: false } }, token, { method: 'PATCH' });
  assert.equal(settings.status, 200, 'Fixture upload must use the saved manual processing preference.');
  const credentials = await request('/api/user/api-tokens', { name: 'Acceptance Dodo storage', scopes }, token);
  assert.equal(credentials.status, 201);
  const { data: { secret } } = await credentials.json();
  assert.ok(secret, 'The fixture must authenticate through its own integration token.');
  const submit = (idempotency = key) => {
    const form = new FormData();
    form.append('metadata', JSON.stringify({ fileName: name, fileSize: audio.length, mimeType: 'audio/wav', recordedAt: '2026-11-01T12:00:00.000Z' }));
    form.append('file', new Blob([audio], { type: 'audio/wav' }), name);
    return request('/api/v1/recordings', undefined, secret, { method: 'POST', body: form, headers: { 'Idempotency-Key': idempotency } });
  };
  return { submit, secret };
}

/** Upload a real WAV against the included storage allowance. */
export async function assertDodoIncludedStorage({ db, request, subject, token, storage, audio }) {
  const endpoint = URL.parse(process.env.VOSIFT_TEST_STORAGE_ENDPOINT ?? '');
  const { client, bucket } = storage ?? {};
  assert.match(db.databaseName, /^callery_api_[a-f0-9]{32}$/);
  assert.ok(endpoint && ['127.0.0.1', 'localhost'].includes(endpoint.hostname) && endpoint.protocol === 'http:'
    && !endpoint.username && !endpoint.password && bucket && bucket === process.env.VOSIFT_TEST_STORAGE_BUCKET
    && typeof client?.send === 'function' && process.env.DODO_PAYMENTS_API_KEY === dodoFixture.apiKey
    && process.env.NEXT_PUBLIC_APP_URL === dodoFixture.appOrigin, 'Use the isolated Dodo storage fixture.');
  assert.ok(Buffer.isBuffer(audio) && audio.length > 44 && audio.subarray(0, 4).toString() === 'RIFF', 'Provide the WAV fixture bytes.');

  const users = db.collection('users'), recordings = db.collection('recordings'), uploads = db.collection('integration_uploads');
  const owner = () => users.findOne({ authSubject: subject });
  const status = async () => {
    const response = await request('/api/billing/status', undefined, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const listObjects = async () => {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
    assert.equal(Boolean(listed.IsTruncated), false);
    return (listed.Contents ?? []).map(({ Key, Size }) => ({ key: Key, bytes: Size }));
  };
  const initial = await owner(), initialStatus = await status();
  assert.equal(initial.localBilling?.customer.provider, 'dodo');
  assert.equal(initial.localBilling.state, 'active');
  assert.equal(initialStatus.usageReady, true);
  assert.deepEqual(initial.billingSettings.usage, { storage: false, transcription: false, monthlyLimitMinor: 0 });
  assert.ok(initial.storageUsed + audio.length <= initial.localBilling.allowance.storageBytes);
  assert.equal(initialStatus.postpaidOverage.unpaidMinor, 0);
  assert.deepEqual(await listObjects(), [], 'The disposable bucket must be empty before the managed upload.');

  const key = 'acceptance-dodo-included-recording';
  const requestKey = idempotencyKey(new Headers({ 'Idempotency-Key': key }));
  const uploader = await createDodoRecordingUploader({ request, token, audio, key, name: fileName });
  assert.equal((await owner()).transcriptionSettings.autoTranscribe, false);

  const submit = async () => {
    const response = await uploader.submit();
    const result = await response.json();
    assert.equal(response.status, 201, `The included upload must finish${result.error?.code ? ` (${result.error.code})` : ''}.`);
    assert.equal(result.data.state, 'completed');
    assert.equal(result.data.fileSize, audio.length);
    assert.ok(ObjectId.isValid(result.data.recordingId));
    return result.data;
  };

  const usedBytes = initial.storageUsed + audio.length;
  const checkStorage = async upload => {
    const current = await owner(), billing = await status();
    assert.deepEqual(current.localBilling, initial.localBilling);
    assert.equal(current.storageUsed, usedBytes);
    assert.equal(current.storagePeakUsed, usedBytes);
    assert.equal(current.storageAllocation, initial.storageAllocation);
    assert.equal(current.totalRecordings, initial.totalRecordings + 1);
    assert.equal(current.totalDuration, initial.totalDuration + 1);
    assert.equal(current.transcriptionUsed, initial.transcriptionUsed);
    assert.ok(current.uploadReceipts?.[upload.id] instanceof Date);
    assert.deepEqual(current.uploadReservations ?? {}, {});
    const usage = current.billingAccount.localUsage;
    assert.deepEqual(usage.uploads, {});
    const periods = Object.values(usage.periods);
    assert.equal(periods.length, 1);
    assert.equal(periods[0].contractId, initial.localBilling.contractId);
    assert.equal(periods[0].storageHeldMicros, 0);
    assert.equal(periods[0].storagePeakBytes, usedBytes);
    assert.equal(periods[0].storage.grossEarnedMicros, 0, 'Storage inside the included allowance has no retail charge.');
    assert.equal(billing.usageReady, true);
    assert.deepEqual(billing.subscription, initialStatus.subscription);
    assert.equal(billing.postpaidOverage.unpaidMinor, 0);

    const found = await recordings.find({ authSubject: subject }).toArray();
    assert.equal(found.length, 1);
    const [recording] = found;
    assert.equal(recording._id.toString(), upload.recordingId);
    assert.equal(recording.ingestionId, upload.id);
    assert.equal(recording.fileName, fileName);
    assert.equal(recording.fileSize, audio.length);
    assert.equal(recording.duration, 1);
    const sessions = await uploads.find({ owner: subject, requestKey }).toArray();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]._id, upload.id);
    assert.equal(sessions[0].state, 'completed');
    assert.equal(sessions[0].finalKey, recording.r2Key);
    assert.equal(sessions[0].cleanupPending, false);
    assert.deepEqual(await listObjects(), [{ key: recording.r2Key, bytes: audio.length }]);
    return { key: recording.r2Key, receipt: current.uploadReceipts[upload.id], completedAt: sessions[0].completedAt };
  };

  const first = await submit();
  const committed = await checkStorage(first);
  const replay = await submit();
  assert.deepEqual(replay, first, 'The same idempotency key must return the same completed recording.');
  assert.deepEqual(await checkStorage(replay), committed, 'Retry must preserve the original finalization and accounting receipt.');
  const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: committed.key }));
  assert.deepEqual(Buffer.from(await object.Body.transformToByteArray()), audio, 'The one final object must contain the uploaded WAV bytes.');
  const statement = await request('/api/billing/usage-statement', undefined, token);
  assert.equal(statement.status, 200);
  assert.deepEqual((await statement.json()).entries, [], 'Included storage must not add a paid wallet statement entry.');
  return usedBytes;
}
