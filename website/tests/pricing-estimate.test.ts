import assert from 'node:assert/strict';
import test from 'node:test';
import { estimate, scenarios } from '../src/lib/pricing-estimate';
import { launchEstimates, publishedEstimates } from '../src/lib/pricing-estimate-plans';
import type { WebsitePricingSnapshot } from '../../shared/website-pricing';

const [standard, pro, lifetime] = launchEstimates();

test('storage-only, occasional and backlog examples use included amounts first', () => {
    const plans = launchEstimates();
    const examples = scenarios.map(({ plan, storage, minutes }) => {
        const selected = plans.find(option => option.key === plan)!;
        return estimate(selected, selected.providers[0].id, storage, minutes);
    });
    assert.deepEqual(examples.map(example => example.total), ['$10.00', '$10.00', '$35.00']);
    assert.match(examples[0].details!, /No transcription/);
    assert.deepEqual(examples[2].lines, [
        ['Pro subscription', '$20.00'], ['50 GiB storage pack', '$3.00'],
        ['Extra storage', 'No charge'], ['Extra transcription', '$12.00'],
    ]);
});

test('provider weight uses the shared pool once and rounds only at display', () => {
    assert.equal(estimate(standard, 'soniox', 0, 300).total, '$10.00');
    assert.equal(estimate(standard, 'gemini', 0, 300).total, '$25.00');
    assert.equal(estimate(standard, 'elevenlabs', 0, 150.25).total, '$10.03');
    assert.equal(estimate(pro, 'soniox', 51, 600.25).total, '$20.09');
});

test('packs and paid storage never exceed one pack plus the overflow limit', () => {
    assert.equal(estimate(standard, 'soniox', 40, 0).total, '$12.00');
    assert.equal(estimate(standard, 'soniox', 41, 0).total, '$13.00');
    assert.equal(estimate(standard, 'soniox', 88, 0).total, '$14.80');
    assert.equal(estimate(standard, 'soniox', 1064, 0).total, '$70.00');
    assert.match(estimate(standard, 'soniox', 1064.01, 0).error!, /1,064 GiB/);
});

test('lifetime separates access from monthly usage and enforces retained storage limit', () => {
    const example = estimate(lifetime, 'gemini', 680, 1);
    assert.equal(example.total, '$34.07');
    assert.match(example.details!, /\$200.00 once/);
    assert.match(estimate(lifetime, 'gemini', 681, 0).error!, /680 GiB/);
});

test('invalid or empty amounts cannot leave a previous total on screen', () => {
    for (const value of [-1, NaN, Infinity]) {
        assert.ok(estimate(pro, 'soniox', value, 10).error);
        assert.ok(estimate(pro, 'soniox', 10, value).error);
    }
});

test('published rates and provider weights replace launch defaults without filling missing plans', () => {
    const plan: WebsitePricingSnapshot['pricing']['plans'][number] = {
        key: 'standard', name: 'Published', price: 14, currency: 'USD', interval: 'monthly',
        description: 'Example', available: true, storageBytes: 1024 ** 3, weightedMinutes: 30,
        usage: {
            storageUsdPerGiB: '0.06', minimumRecordingUsd: '0.015',
            providers: [{ id: 'gemini', name: 'Gemini', multiplier: 3, usdPerMinute: '0.09' }],
        },
    };
    const options = publishedEstimates([
        { ...plan, available: false }, { ...plan, usage: null }, { ...plan, storageBytes: null },
        { ...plan, weightedMinutes: null }, { ...plan, currency: 'EUR' }, plan,
    ]);
    assert.equal(options.length, 1);
    assert.equal(options[0].storagePacks.length, 0);
    const result = estimate(options[0], 'gemini', 2, 12);
    assert.equal(result.total, '$14.24');
    assert.match(result.details!, /\$0.015 minimum/);
});
