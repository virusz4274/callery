import test from 'node:test';
import assert from 'node:assert/strict';
import { asynchronousTranscriptionProvider } from './provider-dispatch';

test('managed Soniox uses callbacks for every length and private self-hosts can poll', t => {
    const keys = ['NEXT_PUBLIC_ENABLE_BILLING', 'SONIOX_WEBHOOK_SECRET', 'ELEVENLABS_WEBHOOK_SECRET'] as const;
    const original = keys.map(key => process.env[key]);
    t.after(() => keys.forEach((key, index) => {
        if (original[index] === undefined) delete process.env[key];
        else process.env[key] = original[index];
    }));
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    assert.equal(asynchronousTranscriptionProvider('soniox', 10), 'soniox');
    assert.equal(asynchronousTranscriptionProvider('elevenlabs', 300), undefined);
    assert.equal(asynchronousTranscriptionProvider('elevenlabs', 301), 'elevenlabs');

    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    delete process.env.SONIOX_WEBHOOK_SECRET;
    delete process.env.ELEVENLABS_WEBHOOK_SECRET;
    assert.equal(asynchronousTranscriptionProvider('soniox', 301), undefined);
    assert.equal(asynchronousTranscriptionProvider('elevenlabs', 301), undefined);
    process.env.SONIOX_WEBHOOK_SECRET = 'fixture';
    assert.equal(asynchronousTranscriptionProvider('soniox', 301), 'soniox');
});
