import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Document } from 'mongodb';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { ExternalReference } from '@/lib/billing/providers/contract';
import type { UsageStatementEntry } from '@/lib/billing/public-types';
import { createUsageAmountAccumulator } from '@/lib/billing/usage-tariff';
import { BILLING_INDEX_GROUPS } from '@/lib/billing-runtime/account-indexes';
import { getBillingAccount, ledgerKey, type UsageSettlement } from '@/lib/billing-runtime/account-ledger';
import { fixtureUsageTariffs, MemoryBillingDatabase } from '@/test/billing-fixtures';
import { InvalidUsageStatementCursor, readUsageStatement } from './usage-statement';

const subject = 'statement-owner';
const date = new Date('2026-08-05T00:00:00.000Z');
const nextMonth = new Date('2026-09-05T00:00:00.000Z');
const scope = { provider: 'dodo', merchantAccount: 'merchant_fixture', environment: 'test' } as const;
const payment: ExternalReference<'payment'> = { ...scope, kind: 'payment', id: 'pay_fixture' };
const refund: ExternalReference<'refund'> = { ...scope, kind: 'refund', id: 'ref_fixture' };
const paidLotId = providerPurchaseReceiptId(payment, 'wallet_topup');

function walletFixture() {
    const account = getBillingAccount({});
    account.prepaidFundedMicros = 4_999_879;
    account.prepaidSpentMicros = 12_345;
    account.prepaidReservedMicros = 100;
    const verifiedLot = { id: paidLotId, source: 'dodo', reference: payment.id, kind: 'prepaid' as const,
        amountMicros: 5_000_000, creditedMicros: 0, revokedMicros: 5_000_000, reversalReceipts: [refund.id], createdAt: date };
    const otherLot = { ...verifiedLot, id: 'another-lot', reference: 'pay_another_fixture', revokedMicros: 121, reversalReceipts: ['other-ref'] };
    account.fundingLots[ledgerKey(paidLotId)] = verifiedLot;
    account.fundingLots[ledgerKey(otherLot.id)] = otherLot;
    account.walletRefundReceipts = { refund: {
        id: 'refund-operation', payment, refund, customer: { ...scope, kind: 'customer', id: 'cus_fixture' },
        principalMicros: 5_000_000, grossMinor: 550, state: 'refunded', startedAt: date, finishedAt: date,
    } };
    return account;
}

function audioReceipt(id: string, amountMicros: number, acceptedAt = date): UsageSettlement {
    return { id, acceptedAt, chargedMicros: amountMicros, consumedSeconds: 75, includedSeconds: 15,
        periodId: 'period', localContractId: 'contract' };
}

test('statement projects customer principal and wallet balances in exact micros', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const statement = await readUsageStatement(db, { authSubject: subject, billingAccount: walletFixture() });
    assert.equal(statement.currency, 'USD');
    assert.equal(statement.availableMicros, 4_987_434);
    assert.equal(statement.reservedMicros, 100);
    assert.deepEqual(statement.entries.map(({ kind, amountMicros }) => [kind, amountMicros]), [
        ['wallet_funded', 5_000_000], ['wallet_funded', 5_000_000], ['wallet_refunded', 5_000_000],
    ]);
    assert.deepEqual(statement.entries.flatMap(entry => entry.kind === 'wallet_funded' && entry.otherReversedMicros
        ? [entry.otherReversedMicros] : []), [121]);
    assert.doesNotMatch(JSON.stringify(statement), /pay_fixture|merchant_fixture|refund-operation|ref_fixture|grossMinor/);
});

test('statement cursors are bound to an account and empty statements remain available', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const user = { authSubject: subject, billingAccount: walletFixture() };
    const first = await readUsageStatement(db, user, undefined, 1);
    assert.ok(first.nextCursor);
    await assert.rejects(readUsageStatement(db, { ...user, authSubject: 'another-owner' }, first.nextCursor), InvalidUsageStatementCursor);
    await assert.rejects(readUsageStatement(db, user, 'invalid-cursor'), InvalidUsageStatementCursor);
    const next = await readUsageStatement(db, user, first.nextCursor, 1);
    assert.notEqual(next.entries[0].id, first.entries[0].id);
    assert.deepEqual(await readUsageStatement(db, { authSubject: subject }), {
        availableMicros: 0, reservedMicros: 0, currency: 'USD', entries: [],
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
        const account = walletFixture();
        account.receipts[ledgerKey(receipt.id)] = receipt;
        account.localUsage = { audio: {}, periods: { [period.id]: period }, uploads: {}, storageHeldMicros: 10 };
        const user = { authSubject: subject, billingAccount: account };
        const full = await readUsageStatement(db, user);
        assert.equal(full.entries.length, 9);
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
