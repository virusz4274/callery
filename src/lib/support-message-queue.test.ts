import test from 'node:test';
import assert from 'node:assert/strict';
import { SupportDatabase } from '@/test/support-database';
import { saveSupportMessage, processSupportMessages, retrySupportDelivery, SUPPORT_DELIVERY_WINDOW_MS, SUPPORT_MAX_ATTEMPTS, SUPPORT_RETRY_DELAYS_MS } from './support-message-queue';
import { SupportDeliveryError, classifySmtpDeliveryError } from './support-message-delivery';
import type { SupportDelivery } from './db/support-messages';
import { supportInboxItem } from './support-inbox';

const input = { authSubject: null, name: 'Synthetic User', email: 'user@example.test', subject: 'Synthetic support request', message: 'Synthetic support message only.' };
const smtp = { provider: 'smtp' as const, from: 'Callery <support@example.test>', to: 'inbox@example.test' };
const resend = { ...smtp, provider: 'resend' as const };
async function fixture(configuration: { provider: 'smtp' | 'resend'; from: string; to: string } = smtp) {
    const state = new SupportDatabase();
    let time = new Date('2030-01-01T00:00:00Z');
    const message = await saveSupportMessage(input, { db: state.asDb(), configuration, now: time });
    const dependencies = { db: state.asDb(), configuration, now: () => new Date(time), enabled: true };
    return { state, message, dependencies, advance: (ms: number) => { time = new Date(+time + ms); } };
}

test('disabled-email requests stay skipped until an administrator queues delivery', async () => {
    const f = await fixture();
    const skipped = await saveSupportMessage(input, { db: f.state.asDb(), configuration: null });
    assert.equal(supportInboxItem(skipped).canRetry, true);
    assert.equal(supportInboxItem(skipped).duplicateWarning, false);
    let sent = 0;
    const worker = { ...f.dependencies, send: async () => { sent++; return {}; } };
    await processSupportMessages(10, worker);
    assert.equal(sent, 1);
    assert.equal(f.state.rows.find(row => row._id.equals(skipped._id))!.deliveryStatus, 'skipped');
    await retrySupportDelivery({ id: skipped._id.toString(), generation: null, acknowledgeDuplicate: false },
        { ...f.dependencies, now: f.dependencies.now() });
    await processSupportMessages(10, worker);
    assert.equal(sent, 2);
});

test('competing immediate and cron workers submit once and preserve the immutable payload', async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const submissions: SupportDelivery[] = [];
    const dependencies = { ...f.dependencies, send: async (delivery: SupportDelivery) => { submissions.push(delivery); await gate; return { id: 'synthetic-id' }; } };
    const first = processSupportMessages(1, dependencies);
    const second = processSupportMessages(1, dependencies);
    release();
    await Promise.all([first, second]);
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0], f.message.delivery);
    assert.equal(f.state.rows[0].deliveryStatus, 'sent');
    assert.equal(f.state.rows[0].deliveryAttempts, 1);
});

test('definite transient rejection follows due time and stops after five submissions', async () => {
    const f = await fixture();
    let sent = 0;
    const dependencies = { ...f.dependencies, send: async () => { sent++; throw new SupportDeliveryError('temporary_rejection', 'not_accepted', true); } };
    for (let attempt = 1; attempt <= SUPPORT_MAX_ATTEMPTS; attempt++) {
        await processSupportMessages(1, dependencies);
        assert.equal(sent, attempt);
        assert.equal(f.state.rows[0].deliveryAttempts, attempt);
        if (attempt < SUPPORT_MAX_ATTEMPTS) {
            await processSupportMessages(1, dependencies);
            assert.equal(sent, attempt);
            f.advance(SUPPORT_RETRY_DELAYS_MS[attempt - 1]);
        }
    }
    assert.equal(f.state.rows[0].deliveryStatus, 'failed');
    await processSupportMessages(1, dependencies);
    assert.equal(sent, 5);
});

test('uncertain SMTP failure or abandoned submission requires review without resending', async () => {
    for (const abandoned of [false, true]) {
        const f = await fixture();
        if (abandoned) Object.assign(f.state.rows[0], { deliveryStatus: 'sending', leaseUntil: new Date(0), deliveryAttempts: 1,
            delivery: { ...f.message.delivery, firstSubmittedAt: f.dependencies.now() } });
        let sent = 0;
        await processSupportMessages(1, { ...f.dependencies, send: async () => { sent++; throw new Error('Synthetic timeout containing private data'); } });
        assert.equal(sent, abandoned ? 0 : 1);
        assert.equal(f.state.rows[0].deliveryStatus, 'needs_review');
        assert.equal(f.state.rows[0].lastDeliveryError, 'delivery_unknown');
    }
});

test('Resend retries retain the same key and payload and never outlive its 24-hour window', async () => {
    const f = await fixture(resend);
    const sent: SupportDelivery[] = [];
    const dependencies = { ...f.dependencies, send: async (delivery: SupportDelivery) => { sent.push(delivery); throw new Error('Synthetic uncertain response'); } };
    await processSupportMessages(1, dependencies);
    f.advance(60_000);
    await processSupportMessages(1, dependencies);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].key, sent[1].key);
    assert.equal(sent[0].html, sent[1].html);
    f.state.rows[0].deliveryStatus = 'sending'; f.state.rows[0].leaseUntil = new Date(0);
    f.advance(SUPPORT_DELIVERY_WINDOW_MS);
    await processSupportMessages(1, dependencies);
    assert.equal(sent.length, 2);
    assert.equal(f.state.rows[0].deliveryStatus, 'needs_review');
});

test('configuration changes hold mail; expired or replaced workers cannot publish outcomes', async () => {
    const changed = await fixture();
    await processSupportMessages(1, { ...changed.dependencies, configuration: { ...smtp, to: 'changed@example.test' }, send: async () => { throw new Error('Must not send'); } });
    assert.equal(changed.state.rows[0].lastDeliveryError, 'configuration_changed');
    for (const takeover of [true, false]) {
        const f = await fixture();
        await processSupportMessages(1, { ...f.dependencies, send: async () => {
            if (takeover) f.state.rows[0].leaseOwner = 'replacement-worker'; else f.advance(3 * 60_000);
            return { id: 'late-result' };
        } });
        assert.equal(f.state.rows[0].deliveryStatus, 'sending');
        assert.equal(f.state.rows[0].emailedAt, undefined);
    }
});

test('uncertain delivery retry requires acknowledgement and concurrent retries create one generation', async () => {
    const f = await fixture();
    await processSupportMessages(1, {
        ...f.dependencies, send: async () => { throw new SupportDeliveryError('delivery_unknown', 'unknown', false); },
    });
    const request = { id: f.message._id.toString(), generation: f.message.delivery!.generation, acknowledgeDuplicate: false };
    const dependencies = { ...f.dependencies, now: f.dependencies.now() };
    await assert.rejects(retrySupportDelivery(request, dependencies), /Acknowledge/);
    const results = await Promise.allSettled([retrySupportDelivery({ ...request, acknowledgeDuplicate: true }, dependencies),
        retrySupportDelivery({ ...request, acknowledgeDuplicate: true }, dependencies)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(f.state.rows[0].deliveryHistory?.length, 1);
    assert.equal(f.state.rows[0].deliveryAttempts, 0);
    assert.equal(f.state.rows[0].deliveryStatus, 'pending');
    assert.equal(f.state.rows[0].delivery?.to, smtp.to);
});

test('raw errors stay out of the inbox and SMTP failures classify conservatively', async () => {
    const f = await fixture();
    const item = supportInboxItem({ ...f.message, deliveryStatus: 'needs_review', lastDeliveryError: 'token=private-fixture' });
    assert.equal(item.duplicateWarning, true);
    assert.equal(JSON.stringify(item).includes('private-fixture'), false);
    assert.equal(classifySmtpDeliveryError({ code: 'ETIMEDOUT', command: 'DATA' }).outcome, 'unknown');
    assert.equal(classifySmtpDeliveryError({ code: 'ECONNECTION', command: 'DATA' }).outcome, 'unknown');
    assert.equal(classifySmtpDeliveryError({ code: 'ECONNREFUSED', command: 'CONN' }).retryable, true);
    assert.equal(classifySmtpDeliveryError({ responseCode: 550 }).retryable, false);
    assert.equal(classifySmtpDeliveryError({ responseCode: 451 }).retryable, true);
});

test('later rejections cannot erase uncertainty about an earlier Resend submission', async () => {
    const f = await fixture(resend);
    const failures = [new Error('timeout'), new SupportDeliveryError('temporary_rejection', 'not_accepted', true),
        new SupportDeliveryError('permanent_rejection', 'not_accepted', false)];
    for (const [index, error] of failures.entries()) {
        await processSupportMessages(1, { ...f.dependencies, send: async () => { throw error; } });
        f.advance(SUPPORT_RETRY_DELAYS_MS[index]);
    }
    const row = f.state.rows[0];
    assert.equal(row.deliveryStatus, 'needs_review');
    assert.equal(supportInboxItem(row).duplicateWarning, true);
    await assert.rejects(retrySupportDelivery({ id: row._id.toString(), generation: row.delivery!.generation, acknowledgeDuplicate: false },
        { db: f.state.asDb(), configuration: resend }), /Acknowledge/);
});
