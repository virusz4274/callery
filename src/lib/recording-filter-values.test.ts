import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeTags, encodeTags, localDateBounds, recentWeek } from './recording-filter-values';

test('calendar filtering covers local midnight, week boundaries and daylight saving', () => {
    const old = process.env.TZ;
    try {
        process.env.TZ = 'Asia/Kolkata';
        const midnight = new Date('2026-12-18T19:00:00Z');
        assert.deepEqual(recentWeek(midnight), { startDate: '2026-12-13', endDate: '2026-12-19' });
        assert.deepEqual(localDateBounds('2026-12-19', '2026-12-19'), {
            startDate: '2026-12-18T18:30:00.000Z', endDate: '2026-12-19T18:29:59.999Z',
        });
        process.env.TZ = 'America/New_York';
        assert.deepEqual(localDateBounds('2026-03-08', '2026-03-08'), {
            startDate: '2026-03-08T05:00:00.000Z', endDate: '2026-03-09T03:59:59.999Z',
        });
    } finally {
        if (old === undefined) delete process.env.TZ;
        else process.env.TZ = old;
    }
});

test('tag filters preserve punctuation and every accepted tag through the query string', () => {
    const tags = ['Work, pending', '50% off', '%2C', ...Array.from({ length: 47 }, (_, i) => String(i))];
    const query = new URLSearchParams({ tags: encodeTags(tags)! }).toString();
    assert.deepEqual(decodeTags(new URLSearchParams(query).get('tags')!), tags);
    assert.equal(encodeTags([]), undefined);
});
