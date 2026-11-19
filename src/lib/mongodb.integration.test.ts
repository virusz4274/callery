import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoNotConnectedError } from 'mongodb';
import { createMongoRequestScope, getMongoClient, getMongoDb, isMongoRequestScoped } from './mongodb';

test('closing an unused Worker event does not allow later database work in that event', async () => {
    const event = createMongoRequestScope();
    assert.equal(await event.run(async () => isMongoRequestScoped()), true);
    await event.close();
    await assert.rejects(event.run(getMongoDb), /MongoDB request scope is closed/);
    assert.equal(isMongoRequestScoped(), false);
});

const fixtureUri = process.env.VOSIFT_TEST_MONGODB_URI;

test('Mongo Worker events isolate socket pools and leave the Node pool reusable', { skip: !fixtureUri }, async t => {
    const uri = new URL(fixtureUri!);
    uri.pathname = `/callery_mongo_scope_${randomUUID().replaceAll('-', '')}`;
    const previous = process.env.MONGODB_URI;
    process.env.MONGODB_URI = uri.href;
    t.after(() => {
        if (previous === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = previous;
    });

    const first = createMongoRequestScope(), second = createMongoRequestScope();
    t.after(async () => { await Promise.all([first.close(), second.close()]); });
    const [[firstClient, firstDb, firstDbAgain], [secondClient, secondDb]] = await Promise.all([
        first.run(() => Promise.all([getMongoClient(), getMongoDb(), getMongoDb()])),
        second.run(() => Promise.all([getMongoClient(), getMongoDb()])),
    ]);
    assert.equal(firstDb, firstDbAgain);
    assert.notEqual(firstClient, secondClient);
    assert.notEqual(firstDb, secondDb);
    assert.equal(firstDb.databaseName, secondDb.databaseName);
    assert.equal((await first.run(() => firstDb.command({ ping: 1 }))).ok, 1);

    const closing = first.close();
    assert.equal(first.close(), closing);
    await closing;
    await assert.rejects(first.run(() => firstDb.command({ ping: 1 })), MongoNotConnectedError);
    assert.equal((await second.run(() => secondDb.command({ ping: 1 }))).ok, 1);

    const nodeClient = await getMongoClient();
    t.after(async () => { await nodeClient.close(); });
    assert.notEqual(nodeClient, firstClient);
    assert.notEqual(nodeClient, secondClient);
    assert.equal(await getMongoClient(), nodeClient);
    assert.equal(await getMongoDb(), await getMongoDb());
});
