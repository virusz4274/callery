import test from 'node:test';
import assert from 'node:assert/strict';
import { usagePricePresentation } from './usage-presentation';
import { accumulateUsageCharge, createUsageAmountAccumulator, createUsageTariffSnapshot, minimumBillableQuantity } from './usage-tariff';

test('published local usage prices display and debit without a payment-provider mapping', () => {
    const common = { catalogVersion: 'test-catalog', usageTier: 'recurring', currency: 'usd' } as const;
    const transcription = createUsageTariffSnapshot({
        ...common, kind: 'transcription', quantityUnit: 'weighted_15s_block', unitAmountDecimal: '0.25', minimumChargeMicros: 10_000,
    });
    const storage = createUsageTariffSnapshot({
        ...common, kind: 'storage', quantityUnit: 'milliGiB', unitAmountDecimal: '0.00006', minimumChargeMicros: 0,
    });

    const prices = usagePricePresentation('recurring', { transcription, storage });
    assert.equal(prices.ready, true);
    assert.equal(prices.minimumRecordingUsd, '0.01');
    assert.deepEqual(Object.fromEntries(prices.providers.map(provider => [provider.id, provider.usdPerMinute])),
        { soniox: '0.01', gemini: '0.02', elevenlabs: '0.02' });
    assert.equal(prices.storageUsdPerGiB, '0.0006');
    assert.equal(minimumBillableQuantity(transcription, 0), 0);
    assert.equal(minimumBillableQuantity(transcription, 1), 4);

    const bucket = createUsageAmountAccumulator(storage);
    assert.equal(accumulateUsageCharge(bucket, 1).debitMicros, 0);
    assert.equal(accumulateUsageCharge(bucket, 2).debitMicros, 1);
    assert.equal(bucket.settledExactAtoms, '120000000');
    assert.equal(accumulateUsageCharge(bucket, 2).debitMicros, 0);
});
