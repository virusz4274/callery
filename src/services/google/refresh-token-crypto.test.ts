import test from 'node:test';
import assert from 'node:assert/strict';

import {
    decryptGoogleRefreshToken,
    encryptGoogleRefreshToken,
    getGoogleTokenEncryptionErrorMessage,
    hasStoredGoogleRefreshToken,
    readStoredGoogleRefreshToken,
} from '@/services/google/refresh-token-crypto';

const TEST_ENV = {
    GOOGLE_TOKEN_ENCRYPTION_KEY: 'unit-test-google-token-secret',
};

test('encrypts and decrypts Google refresh tokens using the AES-GCM envelope', () => {
    const ciphertext = encryptGoogleRefreshToken('refresh-token-123', TEST_ENV);
    assert.match(ciphertext, /^gcm-v1:[\w-]+:[\w-]+:[\w-]+$/);
    assert.notEqual(ciphertext, encryptGoogleRefreshToken('refresh-token-123', TEST_ENV));
    assert.equal(decryptGoogleRefreshToken(ciphertext, TEST_ENV), 'refresh-token-123');
});

test('reads the stored ciphertext using the configured key', () => {
    const refreshTokenCiphertext = encryptGoogleRefreshToken('encrypted-token', TEST_ENV);
    assert.equal(readStoredGoogleRefreshToken({ refreshTokenCiphertext }, TEST_ENV), 'encrypted-token');
    assert.throws(() => decryptGoogleRefreshToken(refreshTokenCiphertext, { GOOGLE_TOKEN_ENCRYPTION_KEY: 'different-fixture-key' }));
});

test('returns null when no encrypted Google refresh token is stored', () => {
    assert.equal(readStoredGoogleRefreshToken(undefined, TEST_ENV), null);
});

test('rejects encrypted token usage when the encryption key is missing', () => {
    const refreshTokenCiphertext = encryptGoogleRefreshToken('refresh-token-123', TEST_ENV);
    assert.throws(
        () => readStoredGoogleRefreshToken({ refreshTokenCiphertext }, {}),
        new RegExp(getGoogleTokenEncryptionErrorMessage().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    );
});

test('detects stored refresh tokens only in encrypted form', () => {
    assert.equal(hasStoredGoogleRefreshToken(undefined), false);
    assert.equal(hasStoredGoogleRefreshToken({ refreshTokenCiphertext: 'cipher' }), true);
});
