import assert from 'node:assert/strict';
import test from 'node:test';
import { SignJWT } from 'jose';
import { createMobileSyncSessionToken, verifyMobileSyncSessionToken } from './mobile-sync-session-token';
import { createUploadSessionToken, verifyUploadSessionToken, type UploadSessionPayload } from './upload-session-token';
import { featureSigningKey } from './signing-key';

const upload: UploadSessionPayload = {
    uploadId: 'fixture-upload', authSubject: 'owner', r2Key: 'owner/.uploads/fixture',
    fileName: 'fixture.wav', fileSize: 4, mimeType: 'audio/wav', contactId: null, contactName: null,
    phoneNumber: '', recordedAtIso: '2026-01-01T00:00:00.000Z', standardizedDisplayName: 'fixture',
};

test('minted sync and upload tokens retain independent audiences and expiration times', async () => {
    const syncToken = await createMobileSyncSessionToken(upload.authSubject);
    const uploadToken = await createUploadSessionToken(upload);
    const sync = await verifyMobileSyncSessionToken(syncToken);
    const verified = await verifyUploadSessionToken(uploadToken);
    assert.ok(sync);
    assert.ok(verified);
    assert.equal(sync.authSubject, upload.authSubject);
    assert.equal(sync.exp - sync.iat, 24 * 60 * 60);
    assert.equal(verified.exp - verified.iat, 2 * 60 * 60);
    assert.equal(verified.uploadId, upload.uploadId);
    assert.equal(verified.fileSize, upload.fileSize);
    assert.equal(await verifyMobileSyncSessionToken(uploadToken), null);
    assert.equal(await verifyUploadSessionToken(syncToken), null);
});

test('both verifiers require valid signed issued-at and expiration claims', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<Record<string, unknown>> = [
        { exp: now + 60 },
        { iat: now },
        { iat: `${now}`, exp: now + 60 },
        { iat: now, exp: `${now + 60}` },
        { iat: now - 60, exp: now - 1 },
        { iat: now + 60, exp: now + 120 },
        { iat: now - 60, exp: now + 0.5 },
        { iat: now - 86401, exp: now + 60 },
    ];
    for (const claims of cases) {
        const syncToken = await new SignJWT({ authSubject: upload.authSubject, ...claims })
            .setProtectedHeader({ alg: 'HS256' }).setAudience('callery:sync')
            .sign(featureSigningKey('MOBILE_SYNC_SESSION_SECRET', 'sync'));
        const uploadToken = await new SignJWT({ ...upload, ...claims })
            .setProtectedHeader({ alg: 'HS256' }).setAudience('callery:upload')
            .sign(featureSigningKey('UPLOAD_SESSION_SECRET', 'upload'));
        assert.equal(await verifyMobileSyncSessionToken(syncToken), null, JSON.stringify(claims));
        assert.equal(await verifyUploadSessionToken(uploadToken), null, JSON.stringify(claims));
    }
});
