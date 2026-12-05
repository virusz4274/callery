import { ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { AdminLog, User } from '@/lib/db/types';
import { logger } from '@/lib/logger';

export type CompanyArchiveAction = 'COMPANY_RECORDING_VIEW' | 'COMPANY_RECORDING_AUDIO_LINK' | 'COMPANY_EXPORT_LINK';

/** Record an authorized cross-employee access without storing recording contents or signed links. */
export async function recordCompanyArchiveAccess(
    actor: Pick<User, '_id' | 'email' | 'authSubject' | 'role'>,
    owner: string,
    action: CompanyArchiveAction,
    targetId: string,
    details: Record<string, unknown> = {},
) {
    if (actor.role !== 'admin' || actor.authSubject === owner) return;
    try {
        const db = await getMongoDb();
        await db.collection<AdminLog>(Collections.ADMIN_LOGS).insertOne({
            _id: new ObjectId(), adminId: actor._id.toString(), adminEmail: actor.email,
            action, targetId, targetType: action === 'COMPANY_EXPORT_LINK' ? 'EXPORT' : 'RECORDING',
            details: { ...details, owner }, createdAt: new Date(),
        });
    } catch (error) {
        logger.error('Failed to log company archive access:', error);
    }
}

export async function recordCompanyArchiveAccessForSubject(
    actorSubject: string, owner: string, action: CompanyArchiveAction, targetId: string, details?: Record<string, unknown>,
) {
    if (actorSubject === owner) return;
    try {
        const db = await getMongoDb();
        const actor = await db.collection<User>(Collections.USERS).findOne({ authSubject: actorSubject, role: 'admin' }, {
            projection: { authSubject: 1, role: 1, email: 1 },
        });
        if (actor) await recordCompanyArchiveAccess(actor, owner, action, targetId, details);
    } catch (error) {
        logger.error('Failed to resolve company archive audit actor:', error);
    }
}
