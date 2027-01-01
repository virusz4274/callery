import { ObjectId, type Db } from 'mongodb';
import { createLocalJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';
import { getAuth } from '@/lib/auth/server';
import { getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { ApiError } from './contracts';
import { authUserIds, currentOAuthConnection, oauthAccountActive, OAUTH_CONNECTIONS, personalOAuthScopes, type OAuthConnection } from './oauth-state';
import type { ApiActor } from './tokens';
import { integrationResource, type IntegrationResource } from './oauth-resource';
export { integrationResource, integrationOAuthChallenge } from './oauth-resource';

const invalidAuthorization = () => new ApiError(401, 'unauthorized', 'OAuth authorization expired, revoked, or invalid.');

export async function authenticateOAuth(secret: string, db: Db, resource: IntegrationResource): Promise<ApiActor> {
    const auth = await getAuth();
    const keySet = createLocalJWKSet(await auth.api.getJwks());
    const audience = integrationResource(resource);
    const issuer = `${getConfiguredPublicAppOrigin()}/api/auth`;
    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(secret, keySet, { issuer, audience, typ: 'at+jwt',
            requiredClaims: ['sub', 'iat', 'exp', 'jti', 'client_id', 'sid', 'callery_connection'] }));
    } catch (error) {
        // Let provider and key configuration failures reach the API's server-error handler.
        if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKInvalid || error instanceof errors.JWKSInvalid) throw error;
        throw invalidAuthorization();
    }
    if (!payload.sub || typeof payload.jti !== 'string' || typeof payload.callery_connection !== 'string' ||
        typeof payload.client_id !== 'string' || typeof payload.scope !== 'string' || typeof payload.sid !== 'string' ||
        !ObjectId.isValid(payload.sid) || payload.cnf) throw invalidAuthorization();
    const connection = await currentOAuthConnection(db, payload.sub, payload.callery_connection);
    const user = await db.collection<User>('users').findOne({ authSubject: payload.sub });
    if (!connection || connection.clientId !== payload.client_id || !connection.resources.includes(audience) ||
        !oauthAccountActive(user, connection.createdAt)) throw invalidAuthorization();
    const granted = payload.scope.split(' ');
    if (granted.some(scope => !connection.scopes.includes(scope))) throw invalidAuthorization();
    const session = await db.collection('session').findOne({ _id: new ObjectId(payload.sid), userId: { $in: authUserIds(payload.sub) }, expiresAt: { $gt: new Date() } });
    if (!session) throw invalidAuthorization();
    const scopes = personalOAuthScopes(granted), expiresAt = new Date(payload.exp! * 1000);
    await db.collection<OAuthConnection>(OAUTH_CONNECTIONS).updateOne({ _id: connection._id }, { $set: { lastUsedAt: new Date() } });
    return { user, principal: { kind: 'oauth', owner: connection.owner, connectionId: connection._id,
        credentialId: payload.jti, scopes, offlineAccess: granted.includes('offline_access'), issuedAt: connection.createdAt, expiresAt } };
}

export async function listOAuthConnections(owner: string) {
    return (await (await getMongoDb()).collection<OAuthConnection>(OAUTH_CONNECTIONS).find({ owner }).sort({ createdAt: -1 }).limit(100).toArray()).map(row => ({
        id: row._id, name: row.name, scopes: row.scopes, resources: row.resources, createdAt: row.createdAt.toISOString(), lastUsedAt: row.lastUsedAt?.toISOString() ?? null, revokedAt: row.revokedAt?.toISOString() ?? null,
    }));
}

export async function revokeOAuthConnection(owner: string, id: string) {
    const db = await getMongoDb(), now = new Date();
    const row = await db.collection<OAuthConnection>(OAUTH_CONNECTIONS).findOneAndUpdate({ _id: id, owner, revokedAt: { $exists: false } }, { $set: { revokedAt: now } }, { returnDocument: 'after' });
    if (!row) throw new ApiError(404, 'not_found', 'Active connection not found.');
    await db.collection('oauthConsent').deleteOne({ _id: new ObjectId(row.consentId), clientId: row.clientId, userId: { $in: authUserIds(owner) } });
    for (const name of ['oauthAccessToken', 'oauthRefreshToken']) await db.collection(name).updateMany({ userId: { $in: authUserIds(owner) }, clientId: row.clientId }, { $set: { revoked: now } });
    await db.collection('integration_uploads').updateMany({ owner, integrationId: id, state: { $in: ['initializing', 'uploading'] } }, { $set: { state: 'cancelled', cleanupPending: true } });
}
