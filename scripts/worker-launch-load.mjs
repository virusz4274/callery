import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoClient } from 'mongodb';

const origin = new URL(process.env.CALLERY_LAUNCH_TEST_ORIGIN || 'about:blank');
if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/'
    || ['app.getcallery.com', 'getcallery.com', 'www.getcallery.com'].includes(origin.hostname)) {
  throw new Error('Supply the isolated staging HTTPS origin in CALLERY_LAUNCH_TEST_ORIGIN.');
}
const fixturePath = process.env.CALLERY_LAUNCH_TEST_USERS;
const mongoUri = process.env.CALLERY_LAUNCH_TEST_READONLY_MONGO;
let database = '';
try { if (mongoUri) database = new URL(mongoUri).pathname.slice(1); } catch { /* print only the fixture requirement below */ }
if (!fixturePath || !/^callery_(?:launch|staging)(?:_[\w-]+)?$/.test(database)) {
  throw new Error('Supply an external fixture-user JSON file and a read-only staging MongoDB URI.');
}

const users = JSON.parse(await readFile(fixturePath, 'utf8'));
if (!Array.isArray(users) || users.length !== 50 || users.some(user => typeof user?.token !== 'string')
    || new Set(users.map(user => user.token)).size !== 50) {
  throw new Error('Provide 50 distinct authenticated staging fixtures with a token field.');
}
const duration = Number(process.env.CALLERY_LAUNCH_TEST_SECONDS || '1800');
if (!Number.isInteger(duration) || duration < 1 || duration > 3600) throw new Error('Invalid load duration.');
const runId = randomUUID();
const testAudio = Buffer.alloc(16_044);
testAudio.write('RIFF'); testAudio.writeUInt32LE(testAudio.length - 8, 4); testAudio.write('WAVEfmt ', 8);
testAudio.writeUInt32LE(16, 16); testAudio.writeUInt16LE(1, 20); testAudio.writeUInt16LE(1, 22);
testAudio.writeUInt32LE(8000, 24); testAudio.writeUInt32LE(16000, 28); testAudio.writeUInt16LE(2, 32);
testAudio.writeUInt16LE(16, 34); testAudio.write('data', 36); testAudio.writeUInt32LE(16_000, 40);

async function request(user, pathname, init = {}) {
  const response = await fetch(new URL(pathname, origin), {
    ...init, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { origin: origin.origin, authorization: `Bearer ${user.token}`, ...init.headers },
  });
  if (!response.ok) throw new Error(`Staging request failed with HTTP ${response.status}.`);
  return response.json();
}

async function upload(user, number) {
  const fileName = `synthetic-load-${runId}-${number}.wav`;
  const { data: session } = await request(user, '/api/uploads', { method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ fileName, fileSize: testAudio.length, mimeType: 'audio/wav' }),
  });
  if (session.state !== 'uploading') throw new Error('Synthetic upload was not admitted.');
  const part = `/api/uploads/${session.id}/parts/1`;
  if (session.transport === 'direct') {
    const { data } = await request(user, part, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const result = await fetch(data.url, { method: 'PUT', body: testAudio, signal: AbortSignal.timeout(30_000) });
    if (!result.ok) throw new Error('Staging R2 refused a correctly sized part.');
    await result.body?.cancel();
  } else {
    await request(user, part, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: testAudio });
  }
  const { data: completed } = await request(user, `/api/uploads/${session.id}/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  if (!completed.recordingId) throw new Error('Synthetic upload did not produce a recording.');
  await request(user, '/api/transcribe', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recordingId: completed.recordingId, provider: 'soniox' }),
  });
  return completed.recordingId;
}

const list = '/api/recordings?view=summary&limit=10';
const samples = { list: [], playback: [], search: [] };
const errors = { list: 0, playback: 0, search: 0 };
const thresholds = { list: 500, playback: 500, search: 1000 };
function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]) : null;
}

const fixtures = await Promise.all(users.map(async user => ({ user, initial: await request(user, list) })));
if (fixtures.some(fixture => !fixture.initial.recordings?.[0]?.id)
    || new Set(fixtures.map(fixture => fixture.initial.recordings[0].authSubject)).size !== 50
    || !fixtures.some(fixture => fixture.initial.totalCount >= 100_000)) {
  throw new Error('Use 50 different fixture accounts with existing audio and one archive of 100,000 recordings.');
}
const deadline = Date.now() + duration * 1000;
const traffic = fixtures.map(async ({ user, initial }, index) => {
  let turn = index;
  const paths = { list, playback: `/api/recordings/${initial.recordings[0].id}/play`, search: `${list}&search=synthetic` };
  await delay(index * 23);
  while (Date.now() < deadline) {
    const task = ['list', 'playback', 'search'][turn % 3];
    const start = performance.now();
    try {
      const response = await request(user, paths[task]);
      if (task === 'list' && (Buffer.byteLength(JSON.stringify(response)) > 100 * 1024
          || response.recordings.some(row => row.fullTranscript?.length))) throw new Error('List response exceeds its contract.');
      samples[task].push(performance.now() - start);
    } catch { errors[task]++; }
    turn++;
    await delay(1000 + index * 17);
  }
});
const uploads = Promise.allSettled(Array.from({ length: 25 }, (_, index) => upload(users[index < 16 ? 0 : index - 15], index)));
const [, results] = await Promise.all([Promise.all(traffic), uploads]);
const recordingIds = results.filter(result => result.status === 'fulfilled').map(result => result.value);
const db = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 });
let queueWait;
try {
  const jobs = await db.db(database).collection('integration_jobs').find({ recordingId: { $in: recordingIds }, kind: { $exists: false } },
    { projection: { _id: 0, recordingId: 1, createdAt: 1, firstStartedAt: 1 } }).toArray();
  const waits = new Map();
  for (const job of jobs) if (job.firstStartedAt) {
    const milliseconds = job.firstStartedAt.valueOf() - job.createdAt.valueOf();
    waits.set(job.recordingId, Math.min(milliseconds, waits.get(job.recordingId) ?? Infinity));
  }
  queueWait = { count: waits.size, p95Ms: p95([...waits.values()]) };
} catch {
  throw new Error('Could not read the synthetic queue measurements from staging MongoDB.');
} finally { await db.close(); }

const report = Object.fromEntries(Object.keys(samples).map(task => [task, {
  count: samples[task].length, errors: errors[task], p95Ms: p95(samples[task]),
}]));
const pass = recordingIds.length === 25 && queueWait.count === 25 && queueWait.p95Ms <= 120_000
  && Object.entries(report).every(([task, result]) => result.count > 0 && result.errors / (result.count + result.errors) < 0.01
    && result.p95Ms < thresholds[task]);
console.log(JSON.stringify({ duration, report, successfulUploads: recordingIds.length, queueWait, pass }, null, 2));
if (!pass) process.exitCode = 1;
