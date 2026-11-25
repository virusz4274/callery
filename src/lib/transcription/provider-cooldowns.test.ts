import test from 'node:test';
import assert from 'node:assert/strict';
import { submissionThrottle } from './provider-cooldowns';

test('only a confirmed throttling response applies a bounded provider cooldown', () => {
    const now = Date.parse('2026-10-01T00:00:00Z');
    assert.equal(submissionThrottle(503, '15', now), undefined);
    assert.equal(submissionThrottle(402, '15', now), undefined);
    assert.equal(submissionThrottle(429, '15', now), 15_000);
    assert.equal(submissionThrottle(429, 'Thu, 01 Oct 2026 00:00:45 GMT', now), 45_000);
    assert.equal(submissionThrottle(429, 'unknown', now), 60_000);
    assert.equal(submissionThrottle(429, '0', now), 1000);
    assert.equal(submissionThrottle(429, '99999', now), 3_600_000);
});
