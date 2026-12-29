import { AdminLimitsSchema, AdminUsageEditSchema, type AdminUsageEdit, validationFailure } from '@/lib/admin-validation';
import { logAdminAction } from '@/app/actions/audit-log';
import { parseObjectId, requireCurrentAdmin } from '@/lib/admin-auth';
import { User } from '@/lib/db/types';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { buildRestoreDeadline } from '@/lib/db/users/soft-delete';
import { revalidateAdminUsers } from './shared';
import { isBootstrapAdminEmail } from '@/lib/admin-bootstrap';
import { billingEnabled } from '@/lib/config';
import { getTranscriptionAllowanceUsed, grantTranscriptionPeriod } from '@/lib/transcription/quota-policy';
import { getTeamSettings, withTeamAccessLock, assertNotLastAdmin, revokeUserSessions } from '@/lib/team-policy';

export async function updateUserRoleMutation(userId: string, role: 'user' | 'admin') {
    if (!['user', 'admin'].includes(role)) throw new Error('Invalid role');
    await requireCurrentAdmin();
    return withTeamAccessLock(() => updateUserRoleUnlocked(userId, role));
}

export async function toggleUserStatusMutation(userId: string, disabled: boolean) {
    if (typeof disabled !== 'boolean') throw new Error('Invalid status');
    await requireCurrentAdmin();
    return withTeamAccessLock(() => toggleUserStatusUnlocked(userId, disabled));
}

export async function deleteUserMutation(userId: string) {
    await requireCurrentAdmin();
    return withTeamAccessLock(async () => {
        if ((await getTeamSettings()).enabled) return toggleUserStatusUnlocked(userId, true);
        return deleteUserUnlocked(userId);
    });
}

export async function restoreUserMutation(userId: string) {
    await requireCurrentAdmin();
    return withTeamAccessLock(async () => {
        if ((await getTeamSettings()).enabled) return toggleUserStatusUnlocked(userId, false);
        return restoreUserUnlocked(userId);
    });
}

async function updateUserRoleUnlocked(userId: string, role: 'user' | 'admin') {
    const admin = await requireCurrentAdmin();

    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');
    const user = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });
    if (!user) throw new Error('User not found');
    if ((await getTeamSettings()).enabled && user.teamInvitationPending) throw new Error('Employee must verify their invitation first.');
    if (role !== 'admin') {
        await assertNotLastAdmin(user, db);
        if (isBootstrapAdminEmail(user.email)) throw new Error('Remove this address from ADMIN_EMAILS before demoting this administrator.');
    }

    const updated = await db.collection<User>(Collections.USERS).updateOne(
        { _id: userObjectId, email: user.email },
        {
            $set: {
                role,
                updatedAt: new Date(),
            },
        }
    );

    if (!updated.matchedCount) throw new Error('The account changed. Reload the user list.');
    await logAdminAction(admin._id.toString(), 'USER_ROLE_UPDATE', { role }, userId, 'USER');
    revalidateAdminUsers();
}

async function toggleUserStatusUnlocked(userId: string, disabled: boolean) {
    const admin = await requireCurrentAdmin();

    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');
    const user = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });
    if (!user) throw new Error('User not found');
    if (disabled) await assertNotLastAdmin(user, db);
    // Finish revoking old credentials before enabling the account, including after partial cleanup.
    if (!disabled && user.disabled) {
        await db.collection<User>(Collections.USERS).updateOne({ _id: userObjectId }, {
            $max: { accessRevokedAt: new Date() },
        });
        await revokeUserSessions(user.authSubject, db);
    }

    await db.collection<User>(Collections.USERS).updateOne(
        { _id: userObjectId },
        {
            $set: {
                disabled,
                ...(disabled ? { accessRevokedAt: new Date(Math.max(Date.now(), user.accessRevokedAt?.getTime() ?? 0)) } : {}),
                updatedAt: new Date(),
            },
        }
    );

    if (disabled) await revokeUserSessions(user.authSubject);

    await logAdminAction(
        admin._id.toString(),
        disabled ? 'USER_BAN' : 'USER_UNBAN',
        { disabled },
        userId,
        'USER'
    );

    revalidateAdminUsers();
}

export async function updateUserLimitsMutation(
    userId: string,
    limits: { storageAllocation: number; transcriptionAllocation: number }
) {
    const admin = await requireCurrentAdmin();
    const validation = AdminLimitsSchema.safeParse(limits);
    if (!validation.success) return validationFailure(validation.error);


    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');

    const oldUser = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });

    const updated = await db.collection<User>(Collections.USERS).updateOne(
        { _id: userObjectId, localBilling: { $exists: false },
            $or: [{ planKey: { $ne: 'internal' } }, { 'billingEntitlement.source': { $ne: 'admin' } }] },
        {
            $set: {
                storageAllocation: limits.storageAllocation,
                transcriptionAllocation: limits.transcriptionAllocation,
                updatedAt: new Date(),
            },
        }
    );

    if (!updated.matchedCount) throw new Error('Account unavailable or managed by a paid contract or unlimited plan. Reload the user list.');
    await logAdminAction(
        admin._id.toString(),
        'USER_LIMITS_UPDATE',
        {
            oldStorage: oldUser?.storageAllocation,
            newStorage: limits.storageAllocation,
            oldTranscription: oldUser?.transcriptionAllocation,
            newTranscription: limits.transcriptionAllocation,
        },
        userId,
        'USER'
    );

    revalidateAdminUsers(userId);
}

export async function updateUserUsageMutation(
    userId: string,
    usage: AdminUsageEdit
) {
    const admin = await requireCurrentAdmin();
    const validation = AdminUsageEditSchema.safeParse(usage);
    if (!validation.success) return validationFailure(validation.error);

    const db = await getMongoDb();
    const { storageUsed, transcriptionUsed } = validation.data;
    const _id = parseObjectId(userId, 'userId');
    const now = new Date();
    const current = transcriptionUsed && billingEnabled() ? await db.collection<User>(Collections.USERS).findOne({ _id }) : null;
    const period = current && grantTranscriptionPeriod(current, now);
    if (period && current && getTranscriptionAllowanceUsed(current, now) !== transcriptionUsed?.expected) {
        throw new Error('Usage changed. Reload the user list.');
    }
    const updated = await db.collection<User>(Collections.USERS).updateOne({
        _id, localBilling: { $exists: false },
        ...(storageUsed && { storageUsed: storageUsed.expected }),
        ...(transcriptionUsed && { transcriptionUsed: period && current ? current.transcriptionUsed : transcriptionUsed.expected }),
        ...(current && { billingEntitlement: current.billingEntitlement ?? { $exists: false },
            grantTranscriptionStart: current.grantTranscriptionStart ?? { $exists: false } }),
    }, { $set: {
        ...(storageUsed && { storageUsed: storageUsed.value }),
        ...(transcriptionUsed && { transcriptionUsed: transcriptionUsed.value }),
        ...(period && { grantTranscriptionStart: period.start }),
        updatedAt: now,
    } });

    if (!updated.matchedCount) throw new Error('Usage changed, the account is unavailable or a paid contract applies. Reload the user list.');
    await logAdminAction(admin._id.toString(), 'USER_USAGE_UPDATE', {
        ...(storageUsed && { oldStorageUsed: storageUsed.expected, newStorageUsed: storageUsed.value }),
        ...(transcriptionUsed && { oldTranscriptionUsed: transcriptionUsed.expected, newTranscriptionUsed: transcriptionUsed.value }),
    }, userId, 'USER');

    revalidateAdminUsers(userId);
}

async function deleteUserUnlocked(userId: string) {
    const admin = await requireCurrentAdmin();

    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');
    const user = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });

    if (!user) {
        throw new Error('User not found');
    }

    if (user.softDelete?.isDeleted) {
        throw new Error('User is already scheduled for deletion');
    }

    await assertNotLastAdmin(user, db);

    const now = new Date();
    const restoreUntil = buildRestoreDeadline(now);

    await db.collection<User>(Collections.USERS).updateOne(
        { _id: userObjectId },
        {
            $set: {
                disabled: true,
                accessRevokedAt: new Date(Math.max(now.getTime(), user.accessRevokedAt?.getTime() ?? 0)),
                softDelete: {
                    isDeleted: true,
                    deletedAt: now,
                    restoreUntil,
                    previousDisabled: user.disabled || false,
                    deletedByAdminId: admin._id.toString(),
                },
                updatedAt: now,
            },
        }
    );

    await revokeUserSessions(user.authSubject, db);

    await logAdminAction(
        admin._id.toString(),
        'USER_SOFT_DELETE',
        {
            deletedUserEmail: user.email,
            deletedUserId: userId,
            restoreUntil: restoreUntil.toISOString(),
        },
        userId,
        'USER'
    );

    revalidateAdminUsers();
}

async function restoreUserUnlocked(userId: string) {
    const admin = await requireCurrentAdmin();
    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');

    const user = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });
    if (!user) {
        throw new Error('User not found');
    }

    if (!user.softDelete?.isDeleted) {
        throw new Error('User is not deleted');
    }

    const now = new Date();
    if (now >= user.softDelete.restoreUntil) {
        throw new Error('The restore window has expired. This account cannot be restored.');
    }

    // Fence credentials left by a partial cleanup before restoring access.
    // Keeping the account deleted until this finishes makes retries fail closed.
    await db.collection<User>(Collections.USERS).updateOne({ _id: userObjectId }, {
        $max: { accessRevokedAt: now },
    });
    await revokeUserSessions(user.authSubject, db);

    const restored = await db.collection<User>(Collections.USERS).updateOne(
        { _id: userObjectId, softDelete: user.softDelete },
        {
            $set: {
                disabled: user.softDelete.previousDisabled,
                updatedAt: now,
            },
            $unset: {
                softDelete: '',
            },
        }
    );

    if (!restored.matchedCount) throw new Error('Account changed during restore. Refresh and try again.');
    await logAdminAction(
        admin._id.toString(),
        'USER_RESTORE',
        {
            restoredUserEmail: user.email,
            restoredUserId: userId,
        },
        userId,
        'USER'
    );

    revalidateAdminUsers(userId);
}
