import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { Collections } from './mongodb';
import { deliverTeamInvitation, revokePendingInvitation } from './team-invitations';

test('a failed resend leaves a revoked invitation unchanged', async () => {
    const db = new MemoryBillingDatabase().asDb(), rows = db.collection(Collections.TEAM_INVITATIONS);
    const original = { _id: new ObjectId(), email: 'employee@example.test', status: 'revoked', updatedAt: new Date(0) };
    await rows.insertOne(original);
    await assert.rejects(deliverTeamInvitation(db, original.email, 'admin', async () => false), /unavailable/);
    await assert.rejects(deliverTeamInvitation(db, original.email, 'admin', async () => { throw new Error('Rejected'); }), /Rejected/);
    assert.deepEqual(await rows.findOne({}), original);
    await deliverTeamInvitation(db, original.email, 'admin', async () => true);
    assert.equal((await rows.findOne({}))?.status, 'pending');
});

test('acceptance wins against both resend and stale revocation', async () => {
    const db = new MemoryBillingDatabase().asDb(), rows = db.collection(Collections.TEAM_INVITATIONS);
    const email = 'member@example.test';
    await deliverTeamInvitation(db, email, 'admin', async () => true);
    const invitation = await rows.findOne({ email });
    assert.ok(invitation);
    await assert.rejects(deliverTeamInvitation(db, email, 'admin', async () => {
        await rows.updateOne({ email }, { $set: { status: 'accepted', acceptedBy: 'member' } });
        return true;
    }), /changed/);
    await assert.rejects(revokePendingInvitation(db, invitation._id), /no longer pending/);
    assert.equal((await rows.findOne({ email }))?.status, 'accepted');
});
