import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, HeadObjectCommand,
  ListPartsCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const Bucket = process.env.CALLERY_LAUNCH_R2_BUCKET;
const endpoint = URL.parse(process.env.R2_ENDPOINT || '');
const accessKeyId = process.env.R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
if (!Bucket || !/(?:^|-)(?:launch|staging|preview)(?:-|$)/.test(Bucket) || endpoint?.protocol !== 'https:' || !accessKeyId || !secretAccessKey) {
  throw new Error('Supply launch-only staging R2 endpoint, credentials, and CALLERY_LAUNCH_R2_BUCKET.');
}
const client = new S3Client({ endpoint: endpoint.origin, region: 'auto', credentials: { accessKeyId, secretAccessKey } });
const prefix = `callery-length-checks/${randomUUID()}`;
const multipartKey = `${prefix}/multipart`;
let uploadId;

async function signedWrite(command, bytes) {
  const url = await getSignedUrl(client, command, { expiresIn: 120, signableHeaders: new Set(['content-length']) });
  assert.ok(new URL(url).searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('content-length'), 'Expected the URL to sign content length.');
  const response = await fetch(url, { method: 'PUT', body: Buffer.alloc(bytes), redirect: 'error', signal: AbortSignal.timeout(30_000) });
  await response.body?.cancel();
  return response.ok;
}

try {
  const reservation = 8 * 1024 * 1024;
  const cases = [{ name: 'correct', size: reservation, accepted: true },
    { name: 'short', size: reservation - 1, accepted: false }, { name: 'long', size: reservation + 1, accepted: false }];
  for (const item of cases) {
    const Key = `${prefix}/${item.name}`;
    const accepted = await signedWrite(new PutObjectCommand({ Bucket, Key, ContentLength: reservation }), item.size);
    assert.equal(accepted, item.accepted, `Unexpected single PUT result for ${item.name} length.`);
    const object = await client.send(new HeadObjectCommand({ Bucket, Key })).catch(error => {
      if (error.$metadata?.httpStatusCode === 404) return null;
      throw error;
    });
    assert.equal(object?.ContentLength ?? null, item.accepted ? reservation : null, 'Unexpected persisted single PUT object.');
  }
  const created = await client.send(new CreateMultipartUploadCommand({ Bucket, Key: multipartKey }));
  uploadId = created.UploadId;
  assert.ok(uploadId, 'R2 did not create the synthetic multipart upload.');
  for (const [index, item] of cases.entries()) {
    const part = new UploadPartCommand({ Bucket, Key: multipartKey, UploadId: uploadId, PartNumber: index + 1, ContentLength: reservation });
    assert.equal(await signedWrite(part, item.size), item.accepted, `Unexpected multipart result for ${item.name} length.`);
  }
  const result = await client.send(new ListPartsCommand({ Bucket, Key: multipartKey, UploadId: uploadId }));
  assert.deepEqual(result.Parts?.map(({ PartNumber, Size }) => [PartNumber, Size]), [[1, reservation]], 'Invalid multipart bytes were persisted.');
  console.log('Staging R2 enforced signed lengths for single PUTs and multipart parts.');
} catch (error) {
  console.error(error instanceof assert.AssertionError ? error.message : 'The staging R2 verification request failed.');
  process.exitCode = 1;
} finally {
  const cleanup = await Promise.allSettled([
    ...['correct', 'short', 'long'].map(name => client.send(new DeleteObjectCommand({ Bucket, Key: `${prefix}/${name}` }))),
    ...(uploadId ? [client.send(new AbortMultipartUploadCommand({ Bucket, Key: multipartKey, UploadId: uploadId }))] : []),
  ]);
  if (cleanup.some(result => result.status === 'rejected')) {
    console.error('Staging R2 did not complete synthetic object cleanup.');
    process.exitCode = 1;
  }
  client.destroy();
}
