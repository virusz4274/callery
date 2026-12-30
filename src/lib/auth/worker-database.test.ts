import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db } from 'mongodb';
import { createMongoRequestScope } from '@/lib/mongodb';
import { createAuth } from './server';
import { workerAuthDatabase } from './worker-database';

test('Worker auth reuses completed setup while queries use each event’s own MongoDB handle', async () => {
    async function request() {
        const scope = createMongoRequestScope();
        const indexes: string[] = [];
        const reads: string[] = [];
        const db = {
            databaseName: 'auth_fixture',
            collection(name: string) {
                return {
                    async createIndex(_keys: unknown, options: { name: string }) {
                        indexes.push(options.name);
                        return options.name;
                    },
                    aggregate() {
                        reads.push(name);
                        return { toArray: async () => name === 'oauthResource' ? [{ _id: new ObjectId() }] : [] };
                    },
                    async findOneAndUpdate(_filter: unknown, update: { $set: { allowedScopes: string[] } }) {
                        assert.equal(name, 'oauthResource');
                        assert.ok(update.$set.allowedScopes.includes('recordings:read'));
                        return { _id: new ObjectId(), ...update.$set };
                    },
                };
            },
        } as unknown as Db;
        try {
            await scope.run(async () => {
                const { adapter } = await createAuth(db).$context;
                await adapter.findOne({ model: 'user', where: [{ field: 'email', value: 'test@example.invalid' }] });
            });
            return { indexes, reads };
        } finally {
            await scope.close();
        }
    }

    const first = await request();
    assert.ok(first.indexes.length > 0);
    assert.deepEqual(first.reads, ['oauthResource', 'oauthResource', 'user']);
    const second = await request();
    assert.deepEqual(second.indexes, []);
    assert.deepEqual(second.reads, ['user']);
    assert.deepEqual(first.reads, ['oauthResource', 'oauthResource', 'user']);
});

test('unfinished and failed index builds never suppress work in another Worker event', async () => {
    let attempts = 0;
    const fresh = () => workerAuthDatabase({
        databaseName: 'retry_fixture',
        collection: () => ({
            async createIndex() {
                if (++attempts === 1) throw new Error('fixture failure');
                return 'fixture_index';
            },
        }),
    } as unknown as Db).collection('user');
    const build = () => fresh().createIndex({ email: 1 }, { name: 'fixture_index' });
    await assert.rejects(build(), /fixture failure/);
    await Promise.all([build(), build()]);
    assert.equal(attempts, 3);
    assert.equal(await build(), 'fixture_index');
    assert.equal(attempts, 3);
    await fresh().createIndex({ email: 1 }, { name: 'fixture_index', unique: true });
    assert.equal(attempts, 4);
});
