import { NextRequest } from 'next/server';
import { headers } from 'next/headers';
import { getSessionUser } from './auth/server';
import { verifyMobileSyncSessionToken } from './mobile-sync-session-token';
import { findUserByAuthSubject } from './db/users';
import type { SessionUser } from './auth/types';
import { credentialSurvivesRevocation } from './account-access';

async function activeIdentity(identity: SessionUser | null): Promise<SessionUser | null> {
    if (!identity) return null;
    const profile = await findUserByAuthSubject(identity.subject, { projection: {
        disabled: 1, 'softDelete.isDeleted': 1, teamInvitationPending: 1, accessRevokedAt: 1,
    } });
    return profile?.disabled || profile?.softDelete?.isDeleted || profile?.teamInvitationPending
        || !credentialSurvivesRevocation(identity.sessionCreatedAt, profile?.accessRevokedAt) ? null : identity;
}

export async function getRequestIdentity(request: NextRequest): Promise<SessionUser | null> {
    return activeIdentity(await getSessionUser(request.headers));
}

export async function getUserFromRequest(request: NextRequest): Promise<string | null> {
    const subject = (await getRequestIdentity(request))?.subject ?? null;
    // Optional account-switch guard. This header can only reject a session.
    const expected = request.headers.get('x-callery-expected-subject');
    return expected === null || expected === subject ? subject : null;
}

export async function getAuthSubjectFromSession(): Promise<string | null> {
    return (await activeIdentity(await getSessionUser(await headers())))?.subject ?? null;
}

/** Sync clients may use a short-lived sync token or the instance's own auth.
 * Check the upload credential's issue time (in milliseconds) when supplied. */
export async function getMobileSyncUserFromRequest(request: Pick<NextRequest, 'headers'>, uploadIssuedAt?: number): Promise<string | null> {
    const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    const sync = bearer ? await verifyMobileSyncSessionToken(bearer) : null;
    const identity = sync ? null : await getSessionUser(request.headers);
    const subject = sync?.authSubject ?? identity?.subject;
    if (!subject) return null;
    const user = await findUserByAuthSubject(subject);
    const issuedAt = sync ? sync.iat * 1000 : identity?.sessionCreatedAt;
    return user && !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending &&
        credentialSurvivesRevocation(issuedAt, user.accessRevokedAt) &&
        (uploadIssuedAt === undefined || credentialSurvivesRevocation(uploadIssuedAt, user.accessRevokedAt)) ? subject : null;
}
