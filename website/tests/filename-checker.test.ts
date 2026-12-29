import assert from 'node:assert/strict';
import test from 'node:test';
import { checkFilename } from '../src/lib/filename-checker';

test('the filename preview reads original callers and the local calendar day', () => {
    for (const suffix of ['mp3', 'WAV', 'M4A', 'mp4', 'webm']) {
        assert.deepEqual(checkFilename(`Call Maya_261228_103000.${suffix}`).details,
            { caller: 'Maya', date: '28 Dec 2026' });
    }
    assert.deepEqual(checkFilename('20261107_003000.000+1300_out_sim1_Alex.m4a').details,
        { caller: 'Alex', date: '7 Nov 2026' });
    assert.deepEqual(checkFilename('Call@00123_20261227093500.mp3').details,
        { caller: '00123', date: '27 Dec 2026' });
    assert.deepEqual(checkFilename('Call Unknown_261228_103000.m4a').details,
        { caller: 'Unknown caller', date: '28 Dec 2026' });
});

test('unavailable or invalid metadata follows the upload fallback without guessing', () => {
    for (const name of ['recording001.m4a', 'Call recording 123.mp3', 'REC20261228103000.m4a',
        'Call Alex_260231_092100.m4a', 'Call 12_261228_103000.m4a']) {
        assert.deepEqual(checkFilename(name).details, { caller: 'Unknown caller', date: 'Upload time' }, name);
    }
    assert.match(checkFilename('Call Alex_260231_092100.m4a').message, /invalid/);
    assert.match(checkFilename('REC20261228103000.m4a').message, /end of the recording/);
});

test('paths, invalid names and unsupported extensions never produce an import preview', () => {
    for (const name of ['', '.m4a', 'Files/Call Alex_251107_174500.m4a', 'Call Alex_251107_174500',
        'Call Maya_261228_103000.amr', 'file.ogg', 'Call \u202eSam_261222_140000.m4a', 'X'.repeat(1025) + '.wav']) {
        assert.equal(checkFilename(name).details, undefined, name);
    }
    assert.match(checkFilename('Call Maya_261228_103000.amr').message, /Unsupported/);
});
