import { ObjectId, type Db } from 'mongodb';
import { revokeOwnerOAuth } from './integrations/oauth-state';

/**
 * Call only after persisting disabled/accessRevokedAt on the account. Each step
 * is retryable; a restore must finish all steps before enabling the account.
 */
export async function revokeAccountCredentials(db: Db, owner: string, revokedAt: Date): Promise<void> {
    const userIds: (string | ObjectId)[] = [owner];
    if (ObjectId.isValid(owner)) userIds.push(new ObjectId(owner));
    await db.collection('session').deleteMany({ userId: { $in: userIds } });
    await revokeOwnerOAuth(db, owner);
    await db.collection('integration_tokens').updateMany({ owner, revokedAt: { $exists: false } }, { $set: { revokedAt } });
    await db.collection('recording_shares').updateMany({ owner, revokedAt: { $exists: false } }, { $set: { revokedAt } });
    await db.collection('integration_uploads').updateMany({ owner, state: { $in: ['initializing', 'uploading'] } }, {
        $set: { state: 'cancelled', cleanupPending: true },
    });
}
