import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { getBillingAccount } from '@/lib/stripe/ledger';
import { readStripeMigrationBaseline } from './stripe-migration-reader';

async function fixture() {
    const memory = new MemoryBillingDatabase();
    const user = userFixture({ planKey: 'standard', stripeCustomerId: 'cus_fixture_source', stripeSubscriptionId: 'sub_fixture_source',
        billingEntitlement: { source: 'subscription', grantedAt: new Date('2026-01-01') },
        billingPaidBasePeriod: { customerId: 'cus_fixture_source', subscriptionId: 'sub_fixture_source', customerGeneration: 0,
            basePriceId: 'price_fixture', invoiceId: 'inv_fixture', start: new Date('2026-01-01'), end: new Date('2027-01-01') },
    });
    const account = getBillingAccount(user);
    Object.assign(account, { prepaidFundedMicros: 4_000_000, prepaidSpentMicros: 500_000, prepaidReservedMicros: 100_000 });
    account.fundingLots.original = { id: 'lot_fixture', reference: 'grant_fixture_original', source: 'stripe', kind: 'prepaid',
        amountMicros: 5_000_000, creditedMicros: 0, spentMicros: 500_000, revokedMicros: 1_000_000, costMicros: 0, reservedCostMicros: 0, createdAt: new Date('2026-02-01') };
    user.billingAccount = account;
    await memory.collection('users').insertOne(user as never);
    await memory.collection('billing_prepaid_topups').insertOne({ _id: 'topup_fixture', authSubject: user.authSubject,
        customerId: user.stripeCustomerId, creditGrantId: 'grant_fixture_original', paymentIntentId: 'pay_fixture', amountMinor: 500, state: 'complete' });
    await memory.collection('billing_grant_transfers').insertOne({ _id: 'transfer_fixture', authSubject: user.authSubject, customerId: user.stripeCustomerId,
        originalGrantId: 'grant_fixture_original', fromGrantId: 'grant_fixture_original', replacementGrantId: 'grant_fixture_replacement', originalLotId: 'lot_fixture', state: 'ready' });
    return { memory, user };
}

test('migration baseline counts grant lineage once and does not subtract pending meters from the local wallet again', async () => {
    const { memory, user } = await fixture();
    await memory.collection('usage_events').insertOne({ _id: 'meter_fixture', authSubject: user.authSubject, state: 'accepted', value: 1 });
    const snapshot = await readStripeMigrationBaseline(memory.asDb(), user.authSubject);
    assert.ok('wallet' in snapshot);
    assert.equal(snapshot.wallet.observedSpendableMicros, 3_400_000);
    assert.equal(snapshot.wallet.externalCreditsCountedAsPrincipalMicros, 0);
    assert.equal(snapshot.wallet.lots[0].externalCreditEvidence.length, 2);
    assert.equal(snapshot.paidCoverage?.end, '2027-01-01T00:00:00.000Z');
    assert.equal(snapshot.checkpoints.pendingMeters, 1);
    assert.ok(snapshot.blockers.includes('provider_settlement_verification_required'));
    assert.equal(snapshot.migrationAllowed, false);
    assert.doesNotMatch(JSON.stringify(snapshot), /cus_fixture|sub_fixture|grant_fixture|pay_fixture|owner@example.test/);
    assert.deepEqual(await readStripeMigrationBaseline(memory.asDb(), user.authSubject), snapshot);
});

test('a source wallet with duplicate economic deposits is unsuited for migration', async () => {
    const { memory, user } = await fixture();
    const account = memory.user().billingAccount!;
    account.fundingLots.duplicate = { ...account.fundingLots.original, id: 'another_lot' };
    account.prepaidFundedMicros *= 2;
    account.prepaidSpentMicros *= 2;
    const snapshot = await readStripeMigrationBaseline(memory.asDb(), user.authSubject);
    assert.ok('wallet' in snapshot);
    assert.equal(snapshot.wallet.observedSpendableMicros, null);
    assert.ok(snapshot.blockers.includes('wallet_provenance_mismatch'));
    assert.equal(snapshot.migrationAllowed, false);
});

test('preparation stores an immutable review and leaves money, access and renewal untouched across retries', async () => {
    const { prepareStripeMigration } = await import('./migration-staging');
    const { memory, user } = await fixture();
    const snapshot = await readStripeMigrationBaseline(memory.asDb(), user.authSubject);
    assert.ok('wallet' in snapshot);
    const input = { subject: user.authSubject, expectedCheckpointId: snapshot.checkpointId, proposedCutoverAt: new Date('2026-07-01') };
    const reviewed = await prepareStripeMigration(memory.asDb(), input);
    assert.equal(reviewed.migrationAllowed, false);
    assert.ok(reviewed.readinessBlockers.includes('source_final_settlement_not_independently_verified'));
    assert.ok(reviewed.readinessBlockers.includes('destination_entitlement_handoff_not_approved'));
    assert.ok(reviewed.readinessBlockers.includes('proposed_cutover_precedes_paid_coverage_end'));
    assert.deepEqual(await prepareStripeMigration(memory.asDb(), input), reviewed);
    assert.equal(memory.collection('billing_migration_reviews').values.length, 1);
    assert.equal(memory.collection('billing_migration_staging').values[0].revision, 1);
    assert.deepEqual(memory.user(), user);
});

test('an active review lease or changed source snapshot prevents staging a stale balance', async () => {
    const { prepareStripeMigration } = await import('./migration-staging');
    const { memory, user } = await fixture();
    const snapshot = await readStripeMigrationBaseline(memory.asDb(), user.authSubject);
    assert.ok('wallet' in snapshot);
    const input = { subject: user.authSubject, expectedCheckpointId: snapshot.checkpointId, proposedCutoverAt: new Date('2027-01-01') };
    await memory.collection('billing_migration_staging').insertOne({ _id: snapshot.accountKey, version: 1, revision: 0,
        lease: { token: 'another-review', until: new Date(Date.now() + 60_000) } });
    await assert.rejects(prepareStripeMigration(memory.asDb(), input), /Another migration review/);
    memory.user().billingAccount!.prepaidReservedMicros += 50_000;
    await assert.rejects(prepareStripeMigration(memory.asDb(), input), /Review a fresh dry-run checkpoint/);
    assert.deepEqual(memory.collection('billing_migration_reviews').values, []);
});

test('a standalone Mongo staging lease resumes after the immutable review is committed', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const { randomUUID } = await import('node:crypto');
    const { MongoClient } = await import('mongodb');
    const { prepareStripeMigration } = await import('./migration-staging');
    const { user } = await fixture();
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_migration_${randomUUID().replaceAll('-', '')}`);
    try {
        await db.collection('users').insertOne(user);
        const baseline = await readStripeMigrationBaseline(db, user.authSubject);
        assert.ok('wallet' in baseline);
        const input = { subject: user.authSubject, expectedCheckpointId: baseline.checkpointId, proposedCutoverAt: new Date('2027-01-01') };
        const prepared = await prepareStripeMigration(db, input);
        await db.collection<{ _id: string }>('billing_migration_staging').updateOne({ _id: baseline.accountKey }, {
            $unset: { currentCheckpointId: '' }, $set: { state: 'unreviewed', lease: { token: 'expired-worker', until: new Date(0) } },
        });
        assert.deepEqual(await prepareStripeMigration(db, input), prepared);
        assert.equal(await db.collection('billing_migration_reviews').countDocuments(), 1);
        assert.deepEqual(await readStripeMigrationBaseline(db, user.authSubject), baseline);
    } finally { await db.dropDatabase(); await client.close(); }
});
