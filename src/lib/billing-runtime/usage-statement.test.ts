import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Document } from 'mongodb';
import type { UsageStatementEntry } from '@/lib/billing/public-types';
import { createUsageAmountAccumulator } from '@/lib/billing/usage-tariff';
import { BILLING_INDEX_GROUPS } from '@/lib/billing-runtime/account-indexes';
import { getBillingAccount, ledgerKey, type UsageSettlement } from '@/lib/billing-runtime/account-ledger';
import { fixtureUsageTariffs, MemoryBillingDatabase } from '@/test/billing-fixtures';
import { InvalidUsageStatementCursor, readUsageStatement } from './usage-statement';

const subject = 'statement-owner';
const date = new Date('2026-08-05T00:00:00.000Z');
const nextMonth = new Date('2026-09-05T00:00:00.000Z');
function statementFixture() {
    const account = getBillingAccount({});
    for (const receipt of [audioReceipt('first-audio', 121), audioReceipt('second-audio', 87)]) {
        account.receipts[ledgerKey(receipt.id)] = receipt;
    }
    return account;
}

function audioReceipt(id: string, amountMicros: number, acceptedAt = date): UsageSettlement {
    return { id, acceptedAt, chargedMicros: amountMicros, consumedSeconds: 75, includedSeconds: 15,
        periodId: 'period', localContractId: 'contract' };
}

test('statement shows delivered usage in integer microdollars', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const statement = await readUsageStatement(db, { authSubject: subject, billingAccount: statementFixture() });
    assert.equal(statement.currency, 'USD');
    assert.equal(statement.outstandingMicros, 0);
    assert.equal(statement.reservedMicros, 0);
    assert.deepEqual(statement.entries.map(row => row.kind === 'transcription' && [row.weightedSeconds, row.includedSeconds]), [[75, 15], [75, 15]]);
    assert.deepEqual(statement.entries.map(({ kind, amountMicros }) => [kind, amountMicros]).sort(), [
        ['transcription', 121], ['transcription', 87],
    ]);
});

test('statement cursors are bound to an account and empty statements remain available', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const user = { authSubject: subject, billingAccount: statementFixture() };
    const first = await readUsageStatement(db, user, undefined, 1);
    assert.ok(first.nextCursor);
    await assert.rejects(readUsageStatement(db, { ...user, authSubject: 'another-owner' }, first.nextCursor), InvalidUsageStatementCursor);
    await assert.rejects(readUsageStatement(db, user, 'invalid-cursor'), InvalidUsageStatementCursor);
    const next = await readUsageStatement(db, user, first.nextCursor, 1);
    assert.notEqual(next.entries[0].id, first.entries[0].id);
    assert.deepEqual(await readUsageStatement(db, { authSubject: subject }), {
        outstandingMicros: 0, reservedMicros: 0, currency: 'USD', entries: [],
    });
});

test('Mongo statement pages merge dated archives and survive hot ledger compaction', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 15_000 });
    const db = client.db(`vt_statement_${randomUUID().replaceAll('-', '')}`);
    try {
        const archive = db.collection<Document & { _id: string }>('billing_financial_archive');
        const receipts = db.collection<Document & { _id: string }>('billing_usage_receipts');
        for (const group of BILLING_INDEX_GROUPS.filter(group => [archive.collectionName, receipts.collectionName].includes(group.collection))) {
            await db.collection(group.collection).createIndexes(group.indexes);
        }
        const at = new Date('2026-07-05'), tariffs = fixtureUsageTariffs();
        const period = { id: 'period', contractId: 'contract', start: date, end: nextMonth,
            storage: { ...createUsageAmountAccumulator(tariffs.storage), grossEarnedMicros: 123_456 },
            transcription: createUsageAmountAccumulator(tariffs.transcription), includedSeconds: 0, consumedSeconds: 0,
            storagePeakBytes: 98_765, allowance: { storageBytes: 0, transcriptionSeconds: 0 } };
        const release = { id: 'release', state: 'released', acceptedAt: date, heldMicros: 67, consumedSeconds: 15 };
        const receipt = audioReceipt('hot-receipt', 12_801);
        const sameTime = [audioReceipt('same-date-1', 11_001), audioReceipt('same-date-2', 10_001)];
        const older = audioReceipt('older', 44, at);
        const otherOwner = audioReceipt('someone-else', 1_997);
        await receipts.insertMany([
            ...[receipt, ...sameTime, older].map(value => ({ ...value, _id: ledgerKey(value.id), authSubject: subject })),
            { ...otherOwner, _id: ledgerKey(otherOwner.id), authSubject: 'other-owner' },
            { ...audioReceipt('included-quota', 14_621), _id: ledgerKey('included-quota'), authSubject: subject, localContractId: undefined },
        ]);
        await archive.insertMany([
            { _id: ledgerKey(`${subject}:local-period:${period.id}`), authSubject: subject, kind: 'local-period', data: period },
            { _id: ledgerKey(`${subject}:local-audio:${release.id}`), authSubject: subject, kind: 'local-audio', data: release },
            { _id: ledgerKey('other-storage'), authSubject: 'other-owner', kind: 'local-period', data: period },
        ]);
        const account = statementFixture();
        account.receipts[ledgerKey(receipt.id)] = receipt;
        account.localUsage = { audio: {}, periods: { [period.id]: period }, uploads: {} };
        const user = { authSubject: subject, billingAccount: account };
        const full = await readUsageStatement(db, user);
        assert.equal(full.entries.length, 8);
        assert.deepEqual(full.entries.filter(line => line.kind === 'storage').map(line => [line.date, line.periodEnd, line.amountMicros]),
            [[date.toISOString(), nextMonth.toISOString(), 123_456]]);
        assert.deepEqual(full.entries.flatMap(line => line.kind === 'transcription_released' ? [[line.amountMicros, line.weightedSeconds]] : []), [[67, 15]]);

        const first = await readUsageStatement(db, user, undefined, 2);
        const taken: UsageStatementEntry[] = first.entries.slice();
        const cursor = first.nextCursor;
        assert.ok(cursor);
        // The next page can see rows now archived and should not include later activity above the cursor.
        delete account.receipts[ledgerKey(receipt.id)];
        delete account.localUsage.periods[period.id];
        const newest = audioReceipt('newest', 70, nextMonth);
        await receipts.insertOne({ ...newest, _id: ledgerKey(newest.id), authSubject: subject });
        let after: string | undefined = cursor;
        let pageCount = 1;
        while (after && pageCount < 10) {
            const page = await readUsageStatement(db, user, after, 2);
            taken.push(...page.entries);
            after = page.nextCursor;
            pageCount++;
        }
        assert.equal(after, undefined);
        assert.deepEqual(taken, full.entries);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
