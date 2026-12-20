import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { NextRequest } from 'next/server';

type FixtureRecording = { authSubject: string; recordedAt: Date; duration: number; contactId?: string; contactName: string | null; phoneNumber: string };
type FixtureUser = { _id: string; authSubject: string; email: string; activityDigestAttemptDay?: string; activityDigestRetryAt?: Date; notificationSettings: { activityDigest: 'weekly' | 'monthly' } };
type DigestMatch = { authSubject: string; recordedAt: { $gte: Date; $lt: Date } };
type Fixture = {
    recordings: FixtureRecording[];
    users: FixtureUser[];
    matches: DigestMatch[];
    emails: { to: string; subject: string; html: string }[];
    database: unknown;
    sendError?: Error;
};
const key = Symbol.for('vosift.test.digest-boundaries');
const root = globalThis as typeof globalThis & { [key]: Fixture };
const prelude = `const state=()=>globalThis[Symbol.for('vosift.test.digest-boundaries')];`;
const modules: Record<string, string> = {
    '@/lib/mongodb': `export const Collections={RECORDINGS:'recordings',USERS:'users'};export async function getMongoDb(){return state().database;}`,
    '@/lib/email': `export async function sendNotificationEmail(message){state().emails.push(message);if(state().sendError)throw state().sendError;return true;}`,
    '@/lib/access-control-common': `export function checkUserAccess(){return {allowed:true};}`,
    '@/lib/logger': `export const logger={info(){},error(){}};`,
};
const hook = registerHooks({
    resolve(specifier, context, next) {
        const source = /(?:\/lib\/email\/(?:notifications|digest-worker)|\/api\/cron\/digest\/route)\.ts$/.test(context.parentURL || '') ? modules[specifier] : undefined;
        return source ? { url: `data:text/javascript,${encodeURIComponent(prelude + source)}`, shortCircuit: true } : next(specifier, context);
    },
});
const { collectDigestStats, digestWindow } = await import('./notifications');
const { processActivityDigest } = await import('./digest-worker');
const { GET } = await import('@/app/api/cron/digest/route');
after(() => hook.deregister());

type Eligibility = { $or: [unknown, unknown, { activityDigestAttemptDay: string; activityDigestRetryAt: { $lte: Date } }] };
function eligible(user: FixtureUser, filter: Eligibility) {
    const retry = filter.$or[2];
    return !user.activityDigestAttemptDay || user.activityDigestAttemptDay < retry.activityDigestAttemptDay ||
        (user.activityDigestAttemptDay === retry.activityDigestAttemptDay && user.activityDigestRetryAt && user.activityDigestRetryAt <= retry.activityDigestRetryAt.$lte);
}

function setup() {
    const fixture: Fixture = {
        recordings: [], users: [], matches: [], emails: [],
        database: { collection(name: string) {
            if (name === 'users') return {
                find: (filter: Eligibility & { 'notificationSettings.activityDigest': { $in: string[] } }) => ({ sort: () => ({ limit: (limit: number) => ({
                    toArray: async () => fixture.users.filter(user => eligible(user, filter)
                        && filter['notificationSettings.activityDigest'].$in.includes(user.notificationSettings.activityDigest)).slice(0, limit),
                }) }) }),
                findOneAndUpdate: async (filter: Eligibility & { _id: string }, update: { $set: { activityDigestAttemptDay: string } }) => {
                    const user = fixture.users.find(candidate => candidate._id === filter._id && eligible(candidate, filter));
                    if (!user) return null;
                    const previous = { ...user };
                    user.activityDigestAttemptDay = update.$set.activityDigestAttemptDay;
                    delete user.activityDigestRetryAt;
                    return previous;
                },
                updateOne: async (filter: { _id: string }, update: { $set: { activityDigestRetryAt: Date } }) => {
                    const user = fixture.users.find(candidate => candidate._id === filter._id)!;
                    user.activityDigestRetryAt = update.$set.activityDigestRetryAt;
                    return { matchedCount: 1 };
                },
            };
            assert.equal(name, 'recordings');
            return { aggregate(pipeline: { $match?: DigestMatch; $group?: { _id: unknown } }[]) {
                const match = pipeline[0].$match!;
                fixture.matches.push(structuredClone(match));
                const rows = fixture.recordings.filter(row => row.authSubject === match.authSubject
                    && row.recordedAt >= match.recordedAt.$gte && row.recordedAt < match.recordedAt.$lt);
                return { async toArray() {
                    if (pipeline[1].$group?._id === null) return rows.length ? [{ recordings: rows.length, seconds: rows.reduce((sum, row) => sum + row.duration, 0) }] : [];
                    assert.match(JSON.stringify(pipeline[2].$group?._id), /\$contactId/);
                    const contacts = new Map<string, { name: string; count: number }>();
                    for (const row of rows.sort((a, b) => +b.recordedAt - +a.recordedAt)) {
                        const name = row.contactName ?? row.phoneNumber;
                        const key = row.contactId ?? (row.phoneNumber || name);
                        const contact = contacts.get(key) ?? { name, count: 0 };
                        contact.count++;
                        contacts.set(key, contact);
                    }
                    return [...contacts.values()].sort((a, b) => b.count - a.count).slice(0, 3);
                } };
            } };
        } },
    };
    root[key] = fixture;
    return fixture;
}

test('monthly windows cover exactly the previous UTC calendar month across leap and year rollovers', () => {
    for (const [run, since, until, days] of [
        ['2028-03-01T08:00:00.000Z', '2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z', 29],
        ['2026-03-01T23:59:59.999Z', '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', 28],
        ['2027-01-01T08:00:00.000Z', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 31],
    ] as const) {
        const now = new Date(run);
        const window = digestWindow('monthly', now)!;
        assert.equal(window.period, 'monthly');
        assert.equal(window.since.toISOString(), since);
        assert.equal(window.until.toISOString(), until);
        assert.equal((window.until.getTime() - window.since.getTime()) / 86_400_000, days);
        assert.equal(now.toISOString(), run);
    }
});

test('weekly windows share an 08:00 UTC Monday cutoff across delayed and early dispatch', () => {
    const now = new Date('2026-11-09T08:12:34.567Z');
    const window = digestWindow('weekly', now)!;
    assert.equal(window.period, 'weekly');
    assert.equal(window.since.toISOString(), '2026-11-02T08:00:00.000Z');
    assert.equal(window.until.toISOString(), '2026-11-09T08:00:00.000Z');
    assert.equal(digestWindow('weekly', new Date('2026-11-09T07:59:59Z')), null);
    assert.notEqual(window.until, now);
    assert.equal(digestWindow('weekly', new Date('2026-11-10T08:00:00.000Z')), null);
    assert.equal(digestWindow('monthly', new Date('2026-11-02T08:00:00.000Z')), null);
    assert.equal(digestWindow('monthly', new Date('2026-03-01T00:00:00+05:30')), null);
    assert.equal(digestWindow('off', now), null);
});

test('both digest aggregates include the start and exclude the end, future calls and other owners', async () => {
    const fixture = setup();
    const since = new Date('2026-01-01T00:00:00.000Z');
    const until = new Date('2026-02-01T00:00:00.000Z');
    fixture.recordings = [
        { authSubject: 'owner', recordedAt: new Date(since.getTime() - 1), duration: 900, contactName: 'Too old', phoneNumber: '' },
        { authSubject: 'owner', recordedAt: since, duration: 60, contactName: 'Ada', phoneNumber: '' },
        { authSubject: 'owner', recordedAt: new Date('2026-01-15T10:00:00.000Z'), duration: 61.2, contactName: 'Ada', phoneNumber: '' },
        { authSubject: 'owner', recordedAt: new Date(until.getTime() - 1), duration: 30, contactName: null, phoneNumber: '123' },
        { authSubject: 'owner', recordedAt: until, duration: 900, contactName: 'Next month', phoneNumber: '' },
        { authSubject: 'owner', recordedAt: new Date('2027-01-01T00:00:00.000Z'), duration: 900, contactName: 'Future', phoneNumber: '' },
        { authSubject: 'another-owner', recordedAt: new Date('2026-01-15T10:00:00.000Z'), duration: 900, contactName: 'Private contact', phoneNumber: '' },
    ];
    assert.deepEqual(await collectDigestStats('owner', since, until), {
        recordings: 3, seconds: 151, topContacts: [{ name: 'Ada', count: 2 }, { name: '123', count: 1 }],
    });
    assert.deepEqual(fixture.matches, Array.from({ length: 2 }, () => ({ authSubject: 'owner', recordedAt: { $gte: since, $lt: until } })));
    assert.deepEqual(await collectDigestStats('another-owner', since, until), {
        recordings: 1, seconds: 900, topContacts: [{ name: 'Private contact', count: 1 }],
    });
    assert.deepEqual(await collectDigestStats('empty-owner', since, until), { recordings: 0, seconds: 0, topContacts: [] });
});

test('digest cron passes the closed monthly period through to totals and contact counts', async t => {
    const fixture = setup();
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2028-03-01T08:00:00.000Z') });
    const originalSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 'digest-fixture-secret';
    t.after(() => { if (originalSecret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = originalSecret; });
    fixture.users = [
        { _id: 'monthly-id', authSubject: 'monthly-owner', email: 'monthly@example.test', notificationSettings: { activityDigest: 'monthly' } },
        { _id: 'weekly-id', authSubject: 'weekly-owner', email: 'weekly@example.test', notificationSettings: { activityDigest: 'weekly' } },
    ];
    fixture.recordings = [
        { authSubject: 'monthly-owner', recordedAt: new Date('2028-02-01T00:00:00.000Z'), duration: 60, contactName: 'Previous month', phoneNumber: '' },
        { authSubject: 'monthly-owner', recordedAt: new Date('2028-02-29T23:59:59.999Z'), duration: 60, contactName: 'Previous month', phoneNumber: '' },
        { authSubject: 'monthly-owner', recordedAt: new Date('2028-03-01T01:00:00.000Z'), duration: 600, contactName: 'Current month', phoneNumber: '' },
    ];
    const response = await GET(new NextRequest('https://app.example.test/api/cron/digest', { headers: { authorization: 'Bearer digest-fixture-secret' } }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, sent: 1, skipped: 0 });
    const duplicate = await GET(new NextRequest('https://app.example.test/api/cron/digest', { headers: { authorization: 'Bearer digest-fixture-secret' } }));
    assert.deepEqual(await duplicate.json(), { success: true, sent: 0, skipped: 0 });
    assert.equal(fixture.emails.length, 1);
    assert.equal(fixture.emails[0].to, 'monthly@example.test');
    assert.match(fixture.emails[0].html, /<strong>2<\/strong> recordings/);
    assert.doesNotMatch(fixture.emails[0].html, /Current month/);
    assert.deepEqual(fixture.matches, Array.from({ length: 2 }, () => ({
        authSubject: 'monthly-owner', recordedAt: { $gte: new Date('2028-02-01T00:00:00.000Z'), $lt: new Date('2028-03-01T00:00:00.000Z') },
    })));
});

test('contact identity keeps namesakes separate and uses a linked caller’s latest name', async () => {
    const fixture = setup();
    fixture.recordings = ['a', 'b', 'a'].map((contactId, i) => ({
        authSubject: 'owner', contactId, contactName: i === 0 ? 'Former' : 'Alex',
        recordedAt: new Date(i), phoneNumber: '', duration: 60,
    }));
    const stats = await collectDigestStats('owner', new Date(0), new Date(3));
    assert.deepEqual(stats.topContacts, [{ name: 'Alex', count: 2 }, { name: 'Alex', count: 1 }]);
});

test('confirmed digest rejection retries once while an ambiguous send stays claimed', async () => {
    const start = new Date('2026-11-09T08:00:00Z');
    for (const definite of [true, false]) {
        const f = setup();
        f.users = [{ _id: '1', authSubject: 'owner', email: 'owner@example.test', notificationSettings: { activityDigest: 'weekly' } }];
        f.recordings = [{ authSubject: 'owner', recordedAt: new Date(+start - 1), duration: 1, phoneNumber: '', contactName: 'Caller' }];
        f.sendError = definite ? Object.assign(new Error('Rejected'), { responseCode: 550 }) : new Error('Timeout');
        const first = await processActivityDigest(start);
        assert.equal(first.failed, 1);
        assert.equal(first.skipped, 0);
        assert.equal(first.retryScheduled, Number(definite));
        assert.equal(first.uncertain, Number(!definite));
        await processActivityDigest(start);
        assert.equal(f.emails.length, 1);
        await processActivityDigest(new Date(+start + 600_000));
        await processActivityDigest(new Date(+start + 1200_000));
        assert.equal(f.emails.length, definite ? 2 : 1);
    }
});

test('a later batch continues the same Monday window without repeating delivered mail', async () => {
    const f = setup();
    const start = new Date('2026-11-09T08:00:00Z');
    f.users = ['a', 'b', 'c'].map(id => ({ _id: id, authSubject: id, email: id + '@example.test', notificationSettings: { activityDigest: 'weekly' } }));
    f.recordings = f.users.map(user => ({ authSubject: user.authSubject, recordedAt: new Date(+start - 1), duration: 1, phoneNumber: '', contactName: 'Caller' }));
    assert.equal((await processActivityDigest(start, 2)).more, true);
    assert.equal((await processActivityDigest(new Date(+start + 600_000), 2)).more, false);
    assert.deepEqual(f.emails.map(message => message.to), f.users.map(user => user.email));
    assert.ok(f.matches.every(match => +match.recordedAt.$lt === +start));
});

test('the last Monday batch schedules a single in-window wake only for definite refusals', async () => {
    const now = new Date('2026-11-09T23:08:00Z');
    for (const definite of [true, false]) {
        const f = setup();
        f.users = ['a', 'b'].map(id => ({ _id: id, authSubject: id, email: id + '@example.test', notificationSettings: { activityDigest: 'weekly' } }));
        f.recordings = f.users.map(user => ({ authSubject: user.authSubject, recordedAt: new Date('2026-11-08'), duration: 1, phoneNumber: '', contactName: 'Caller' }));
        f.sendError = definite ? Object.assign(new Error('Rejected'), { responseCode: 550 }) : new Error('Timeout');
        const wakes: number[] = [];
        const schedule = async (delay: number) => { wakes.push(delay); };
        const result = await processActivityDigest(now, 20, schedule);
        assert.equal(result.more, false);
        assert.equal(result.retryScheduled, definite ? 2 : 0);
        assert.deepEqual(wakes, definite ? [600] : []);
        const second = await processActivityDigest(new Date(+now + 600_000), 20, schedule);
        assert.equal(second.retryScheduled, 0);
        assert.equal(f.emails.length, definite ? 4 : 2);
        assert.equal(wakes.length, Number(definite));
    }
});
