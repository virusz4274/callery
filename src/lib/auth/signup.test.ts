import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { INITIAL_SYSTEM_SETTINGS_ID } from '@/lib/db/system-settings-singleton';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { createAuth } from './server';
import { checkAuthEmailConfiguration } from './email-policy';

test('email signup checks availability before account lookup and keeps recipient outcomes private', async t => {
    const saved = { ...process.env };
    t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    });
    Object.assign(process.env, {
        EMAIL_PROVIDER: 'resend', NEXT_PUBLIC_ENABLE_BILLING: 'true',
        MONGODB_URI: 'mongodb://127.0.0.1:1/auth-fixture', ADMIN_EMAILS: '',
    });

    // Run Better Auth and its real Mongo adapter against in-memory rows.
    const memory = new MemoryBillingDatabase();
    const db = { collection(name: string) {
        const rows = memory.collection(name);
        return {
            createIndex: async () => 'fixture',
            aggregate: ([{ $match }]: { $match: Record<string, unknown> }[]) => rows.find($match),
            findOne: rows.findOne.bind(rows),
            insertOne: (row: Record<string, unknown>) => rows.insertOne({ _id: new ObjectId(), ...row }),
        };
    } } as unknown as Db;
    t.mock.method(MongoClient.prototype, 'connect', async function (this: MongoClient) { return this; });
    t.mock.method(MongoClient.prototype, 'db', () => db);
    const errors = t.mock.method(console, 'error', () => {});
    const delivered: string[] = [];
    let reject = true;
    const auth = createAuth(db, async ({ to }) => {
        if (reject) throw new Error('private provider failure for ' + to);
        delivered.push(to);
    });
    const origin = process.env.NEXT_PUBLIC_APP_URL!;
    const email = 'signup@example.invalid';
    const signup = { name: 'Test Signup', email, password: 'SignupFixture123!' };
    const post = (path = '/sign-up/email', data: Record<string, string> = signup) =>
        auth.handler(new Request(`${origin}/api/auth${path}`, {
            method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
        }));

    const settings = memory.collection(Collections.SYSTEM_SETTINGS);
    const planId = new ObjectId();
    const users = memory.collection('user');
    const missing = await post();
    assert.equal(missing.status, 503);
    assert.match((await missing.json()).message, /temporarily unavailable/);
    await settings.insertOne({ _id: INITIAL_SYSTEM_SETTINGS_ID, defaultPlanId: planId, allowSignups: false });
    assert.equal((await post()).status, 403);
    settings.values[0].allowSignups = true;
    assert.equal((await post()).status, 503, 'a missing onboarding plan blocks creation');
    assert.equal(users.values.length, 0);
    const trial = INSTALLATION_PLANS.find(plan => plan.key === 'free-trial')!;
    await memory.collection(Collections.PLANS).insertOne({ _id: planId, ...trial });

    // Missing provider settings must fail for every address before creating
    // credentials. No network is needed or permitted for these checks.
    delete process.env.RESEND_API_KEY;
    const configuredAuth = createAuth(db);
    for (const path of ['/sign-up/email', '/send-verification-email', '/request-password-reset']) {
        const unavailable = await configuredAuth.handler(new Request(`${origin}/api/auth${path}`, {
            method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(signup),
        }));
        assert.equal(unavailable.status, 503);
        assert.match((await unavailable.json()).message, /Email delivery is temporarily unavailable/);
    }
    assert.equal(users.values.length, 0);

    const expectGenericSignup = async (input = signup) => {
        const result = await post('/sign-up/email', input);
        assert.equal(result.status, 200, await result.clone().text());
        assert.equal(result.headers.get('set-cookie'), null);
        assert.equal((await result.json()).token, null);
    };
    await expectGenericSignup();
    assert.equal(users.values.length, 1);
    assert.equal(users.values[0].emailVerified, false);
    assert.equal(memory.collection('account').values.length, 1);
    await expectGenericSignup();
    settings.values[0].allowSignups = false;
    assert.equal((await post()).status, 403, 'closed registration gives duplicates the same error');
    settings.values[0].team = { enabled: true };
    await expectGenericSignup({ ...signup, email: 'uninvited@example.invalid' });
    assert.equal(users.values.length, 1);
    assert.deepEqual(delivered, []);

    const resend = async (address: string) => {
        const response = await post('/send-verification-email', { email: address });
        assert.equal(response.status, 200);
        return response.json();
    };
    assert.deepEqual(await resend(email), await resend('unknown@example.invalid'));
    const log = JSON.stringify(errors.mock.calls.map(call => call.arguments));
    assert.match(log, /Email delivery failed/);
    assert.doesNotMatch(log, /private provider failure|signup@example/);
    reject = false;
    await resend(email);
    assert.deepEqual(delivered, [email]);
});

test('auth email requests detect missing provider configuration without sending mail', t => {
    t.mock.method(console, 'error', () => {});
    const saved = { ...process.env };
    t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    });
    process.env.EMAIL_PROVIDER = 'resend';
    delete process.env.RESEND_API_KEY;
    assert.throws(checkAuthEmailConfiguration, /temporarily unavailable/);
    process.env.RESEND_API_KEY = 'fixture';
    assert.doesNotThrow(checkAuthEmailConfiguration);
    process.env.EMAIL_PROVIDER = 'smtp';
    assert.doesNotThrow(checkAuthEmailConfiguration);
    delete process.env.SMTP_PASS;
    assert.throws(checkAuthEmailConfiguration, /temporarily unavailable/);
    delete process.env.SMTP_USER;
    assert.doesNotThrow(checkAuthEmailConfiguration);
    delete process.env.SMTP_HOST;
    assert.throws(checkAuthEmailConfiguration, /temporarily unavailable/);
    process.env.EMAIL_PROVIDER = 'none';
    assert.doesNotThrow(checkAuthEmailConfiguration);
});
