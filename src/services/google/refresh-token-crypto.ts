import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

type EnvLike = Record<string, string | undefined>;

type GoogleSyncLike = { refreshTokenCiphertext?: string } | null;

const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const ENCRYPTION_SCHEME = 'gcm-v1';
const GOOGLE_TOKEN_ENCRYPTION_ERROR =
    'GOOGLE_TOKEN_ENCRYPTION_KEY must be set before Google refresh tokens can be stored or used.';

export function assertGoogleTokenEncryptionConfigured(env: EnvLike = process.env): void {
    if (!env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim()) {
        throw new Error(GOOGLE_TOKEN_ENCRYPTION_ERROR);
    }
}

function getKeyMaterial(env: EnvLike = process.env): Buffer {
    assertGoogleTokenEncryptionConfigured(env);
    return createHash('sha256').update(env.GOOGLE_TOKEN_ENCRYPTION_KEY!.trim()).digest();
}

export function hasStoredGoogleRefreshToken(googleSync?: GoogleSyncLike): boolean {
    return Boolean(googleSync?.refreshTokenCiphertext);
}

export function encryptGoogleRefreshToken(
    refreshToken: string,
    env: EnvLike = process.env
): string {
    if (!refreshToken.trim()) {
        throw new Error('Google refresh token cannot be empty');
    }

    const iv = randomBytes(12);
    const cipher = createCipheriv(ENCRYPTION_ALGORITHM, getKeyMaterial(env), iv);
    const encrypted = Buffer.concat([
        cipher.update(refreshToken, 'utf8'),
        cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return [ENCRYPTION_SCHEME, iv.toString('base64url'), authTag.toString('base64url'), encrypted.toString('base64url')].join(':');
}

export function decryptGoogleRefreshToken(
    refreshTokenCiphertext: string,
    env: EnvLike = process.env
): string {
    const [scheme, ivValue, authTagValue, encryptedValue] = refreshTokenCiphertext.split(':');

    if (
        scheme !== ENCRYPTION_SCHEME
        || !ivValue
        || !authTagValue
        || !encryptedValue
    ) {
        throw new Error('Invalid Google refresh token ciphertext format');
    }

    const decipher = createDecipheriv(
        ENCRYPTION_ALGORITHM,
        getKeyMaterial(env),
        Buffer.from(ivValue, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(authTagValue, 'base64url'));

    return Buffer.concat([
        decipher.update(Buffer.from(encryptedValue, 'base64url')),
        decipher.final(),
    ]).toString('utf8');
}

export function readStoredGoogleRefreshToken(
    googleSync?: GoogleSyncLike,
    env: EnvLike = process.env
): string | null {
    const ciphertext = googleSync?.refreshTokenCiphertext;
    return ciphertext ? decryptGoogleRefreshToken(ciphertext, env) : null;
}

export function getGoogleTokenEncryptionErrorMessage(): string {
    return GOOGLE_TOKEN_ENCRYPTION_ERROR;
}
