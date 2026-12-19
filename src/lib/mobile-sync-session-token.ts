import { SignJWT, jwtVerify, type JWTPayload } from 'jose';

import { featureSigningKey } from '@/lib/signing-key';

const audience = 'callery:sync';
const tokenLifetime = '24h';

function getTokenSigningKey() {
    return featureSigningKey('MOBILE_SYNC_SESSION_SECRET', 'sync');
}

export interface MobileSyncSessionPayload extends JWTPayload {
    authSubject: string;
    iat: number;
    exp: number;
}

export async function createMobileSyncSessionToken(authSubject: string): Promise<string> {
    return new SignJWT({ authSubject })
        .setProtectedHeader({ alg: 'HS256' })
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(tokenLifetime)
        .sign(getTokenSigningKey());
}

export async function verifyMobileSyncSessionToken(token: string): Promise<MobileSyncSessionPayload | null> {
    try {
        const { payload } = await jwtVerify(token, getTokenSigningKey(), {
            algorithms: ['HS256'], audience, requiredClaims: ['iat', 'exp'], maxTokenAge: tokenLifetime,
        });
        if (typeof payload.authSubject !== 'string' || !payload.authSubject ||
            typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat) || payload.iat <= 0 ||
            typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat) {
            return null;
        }

        return {
            authSubject: payload.authSubject,
            iat: payload.iat,
            exp: payload.exp,
        };
    } catch {
        return null;
    }
}
