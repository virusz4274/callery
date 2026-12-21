import { ObjectId, type Db } from 'mongodb';
import { Collections, getMongoDb } from './mongodb';
import { getTeamSettings } from './team-policy';
import { getRequiredSystemSettings } from './db/users';
import { isBootstrapAdminEmail } from './admin-bootstrap';
import { isInvitationPending } from './team-config';

export interface TeamInvitation {
    _id: ObjectId;
    email: string;
    expiresAt: Date;
    status: 'pending' | 'accepted' | 'revoked';
    inviter: string;
    createdAt: Date;
    updatedAt: Date;
    acceptedBy?: string;
}

export class InvitationRequiredError extends Error {}

export async function assertSignupAllowed(email: string, existingSubject?: string): Promise<void> {
    const settings = await getRequiredSystemSettings();
    if (!settings.team?.enabled) {
        if (!settings.allowSignups) throw new Error('New signups are currently disabled.');
        return;
    }
    if (isBootstrapAdminEmail(email)) return;
    const db = await getMongoDb();
    const invite = await db.collection<TeamInvitation>(Collections.TEAM_INVITATIONS).findOne({ email: email.trim().toLowerCase() });
    if (!isInvitationPending(invite) && !(existingSubject && invite?.status === 'accepted' && invite.acceptedBy === existingSubject)) throw new InvitationRequiredError('Ask your company administrator for a current invitation.');
}

export async function acceptTeamInvitation(email: string, subject: string): Promise<void> {
    if (!(await getTeamSettings()).enabled || isBootstrapAdminEmail(email)) return;
    const db = await getMongoDb();
    const accepted = await db.collection<TeamInvitation>(Collections.TEAM_INVITATIONS).findOneAndUpdate({
        email: email.trim().toLowerCase(),
        $or: [
            { status: 'pending', expiresAt: { $gt: new Date() } },
            { status: 'accepted', acceptedBy: subject },
        ],
    }, { $set: { status: 'accepted', acceptedBy: subject, updatedAt: new Date() } });
    if (!accepted) throw new Error('Your invitation expired or was revoked. Ask the administrator to resend it.');
}

/** Delivery must succeed before extending signup eligibility. Never replace a concurrent acceptance or revocation. */
export async function deliverTeamInvitation(db: Db, email: string, inviter: string, send: () => Promise<boolean>) {
    const rows = db.collection<TeamInvitation>(Collections.TEAM_INVITATIONS);
    const previous = await rows.findOne({ email });
    if (previous?.status === 'accepted') throw new Error('This invitation was already accepted. Reload the user list.');
    if (!await send()) throw new Error('Email delivery is unavailable. Configure SMTP or Resend and resend the invitation.');
    const now = new Date();
    const fields = { status: 'pending' as const, expiresAt: new Date(now.getTime() + 7 * 86400_000), inviter, updatedAt: now };
    if (!previous) {
        // The unique email index rejects simultaneous first invitations.
        await rows.insertOne({ _id: new ObjectId(), email, ...fields, createdAt: now });
        return;
    }
    const result = await rows.updateOne({ _id: previous._id, status: previous.status, updatedAt: previous.updatedAt },
        { $set: fields, $unset: { acceptedBy: '' } });
    if (!result.matchedCount) throw new Error('Invitation changed during delivery. Reload the user list to check its status.');
}

export async function revokePendingInvitation(db: Db, id: ObjectId) {
    const result = await db.collection<TeamInvitation>(Collections.TEAM_INVITATIONS).updateOne(
        { _id: id, status: 'pending' }, { $set: { status: 'revoked', updatedAt: new Date() } });
    if (!result.matchedCount) throw new Error('Invitation is no longer pending. Reload the user list to check access.');
}
