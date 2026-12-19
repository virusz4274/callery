import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import { SupportDatabase } from '@/test/support-database';
import { saveSupportMessage } from '@/lib/support-message-queue';

type State = { actor: boolean; managed: boolean; db: SupportDatabase; audit: unknown[][]; tasks: (() => Promise<void>)[]; objectId: (id: string) => ObjectId };
const symbol = Symbol.for('callery.test.support-admin');
const global = globalThis as typeof globalThis & { [symbol]: State };
const ref = `globalThis[Symbol.for('callery.test.support-admin')]`;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/actions/admin-support.ts')) {
        const source = specifier === '@/lib/admin-auth' ? `export async function requireCurrentAdmin(){if(!${ref}.actor)throw new Error('Unauthorized');return {_id:${ref}.objectId('000000000000000000000001')};}export function parseObjectId(id){return ${ref}.objectId(id);}`
            : specifier === '@/lib/mongodb' ? `export const Collections={SUPPORT_MESSAGES:'support_messages'};export async function getMongoDb(){return ${ref}.db.asDb();}`
                : specifier === '@/lib/public-site-policy' ? `export function publicSitePolicy(){return {managedEnabled:${ref}.managed};}`
                    : specifier === '@/lib/support-message-delivery' ? `export function supportDeliveryConfiguration(){return {provider:'smtp',from:'support@example.test',to:'inbox@example.test'};}`
                        : specifier === './audit-log' ? `export async function logAdminAction(...args){${ref}.audit.push(args);}`
                            : specifier === '@/lib/integrations/dispatch-wake' ? `export function wakeMaintenance(_task, fallback){${ref}.tasks.push(fallback);}` : undefined;
        if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return next(specifier, context);
} });
const actions = await import('./admin-support');
hook.deregister();

function setup() {
    const state: State = { actor: true, managed: true, db: new SupportDatabase(), audit: [], tasks: [], objectId: id => new ObjectId(id) };
    global[symbol] = state;
    return state;
}
const input = { authSubject: null, name: 'Synthetic User', email: 'user@example.test', subject: 'Synthetic request', message: 'Synthetic confidential support body.' };

test('support actions reject non-admin and self-host callers before database work', async () => {
    for (const actor of [false, true]) {
        const state = setup(); state.actor = actor; state.managed = !actor;
        const id = new ObjectId().toString();
        await assert.rejects(actions.getSupportMessages());
        await assert.rejects(actions.getSupportMessageDetail(id));
        await assert.rejects(actions.retrySupportMessage({ id, generation: null, recipient: 'inbox@example.test', acknowledgeDuplicate: true }));
        assert.equal(state.db.reads, 0); assert.equal(state.audit.length, 0); assert.equal(state.tasks.length, 0);
    }
});

test('inbox paginates without bodies and requires acknowledgement to retry uncertain delivery', async () => {
    const state = setup();
    const configuration = { provider: 'smtp' as const, from: 'support@example.test', to: 'inbox@example.test' };
    await saveSupportMessage(input, { db: state.db.asDb(), configuration });
    for (let i = 0; i < 20; i++) await saveSupportMessage({ ...input, subject: `Synthetic request ${i}` }, { db: state.db.asDb(), configuration: null });
    const first = await actions.getSupportMessages({ page: 1 });
    assert.equal(first.messages.length, 20); assert.equal(first.totalPages, 2);
    assert.equal(JSON.stringify(first).includes(input.message), false);
    const second = await actions.getSupportMessages({ page: 2 });
    assert.equal(second.messages.length, 1);
    const row = state.db.rows[0]; row.deliveryStatus = 'needs_review'; row.deliveryAttempts = 1;
    const detail = await actions.getSupportMessageDetail(row._id.toString());
    assert.equal(detail.message, input.message); assert.equal(detail.duplicateWarning, true);
    const review = await actions.getSupportMessages({ status: 'needs_review' });
    assert.equal(review.total, 1);
    const changed = await actions.retrySupportMessage({ id: detail.id, generation: detail.generation, recipient: 'old@example.test', acknowledgeDuplicate: true });
    assert.equal(changed.success, false);
    if (!changed.success) assert.match(changed.error, /recipient changed/);
    assert.equal(state.tasks.length, 0);
    assert.equal((await actions.retrySupportMessage({ id: detail.id, generation: detail.generation, recipient: detail.retryRecipient!, acknowledgeDuplicate: false })).success, false);
    assert.equal(state.audit.length, 0);
    assert.equal((await actions.retrySupportMessage({ id: detail.id, generation: detail.generation, recipient: detail.retryRecipient!, acknowledgeDuplicate: true })).success, true);
    assert.equal(row.deliveryStatus, 'pending'); assert.equal(state.audit.length, 1); assert.equal(state.tasks.length, 1);
    assert.equal(JSON.stringify(state.audit).includes(input.message), false);
    assert.equal((await actions.retrySupportMessage({ id: detail.id, generation: detail.generation, recipient: detail.retryRecipient!, acknowledgeDuplicate: true })).success, false);
    assert.equal(state.audit.length, 1);
});
