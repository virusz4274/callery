import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyPostpaidThreshold } from './dodo-postpaid-proof.mjs';

function fixture(usageMinor = 1400, withStoragePack = false) {
    const config = { app: 'https://billing.example.invalid', key: 'dodo_test_fixture', business: 'test-business', brand: 'test-brand' };
    const interimNames = ['threshold', 'second-threshold'].slice(0, Math.floor(usageMinor / 1100));
    const interimRefs = interimNames.map(stage => ({ paymentId: `payment-${stage}`, operationId: `operation-${stage}` }));
    const remainingMinor = usageMinor % 1100;
    const pack = withStoragePack ? {
        tier: { key: 'archive', version: 'a'.repeat(64), name: 'Archive pack', storageBytes: 1024 ** 3, amountMinor: 400 },
        baseBytes: 16_044, activationChangeId: 'scheduled-pack', removalChangeId: 'scheduled-removal',
        removal: { paymentId: 'payment-removal', operationId: 'operation-removal' },
    } : undefined;
    const manifest = {
        schemaVersion: 1, environment: 'test', appOrigin: config.app, subject: 'fixture-subject', customerId: 'fixture-customer',
        productId: 'fixture-standard', authorizationId: 'fixture-authorization', cycleStart: '2026-01-31T10:00:00.000Z',
        initial: { paymentId: 'payment-initial', operationId: 'operation-initial' },
        usageMinor, thresholds: interimRefs,
        renewal: { paymentId: 'payment-renewal', operationId: 'operation-renewal' },
        ...(pack ? { storagePack: pack } : {}),
    };
    const kind = (type, id) => ({ provider: 'dodo', kind: type, id, merchantAccount: config.business, environment: 'test' });
    const local = {
        contractId: 'fixture-contract', purchaseOperationId: manifest.initial.operationId,
        customer: kind('customer', manifest.customerId), authorization: kind('authorization', manifest.authorizationId), offer: kind('offer', manifest.productId),
    };
    const start = new Date(manifest.cycleStart), boundary = new Date('2026-02-28T10:00:00.000Z'), end = new Date('2026-03-31T10:00:00.000Z');
    const prior = { start, end: boundary }, next = { start: boundary, end };
    const removalCycle = { start: end, end: new Date('2026-04-30T10:00:00.000Z') };
    const currentCycle = pack ? removalCycle : next;
    const stages = [
        { stage: 'initial', reference: manifest.initial, principal: 1000, date: manifest.cycleStart },
        ...interimNames.map((stage, index) => ({ stage, reference: interimRefs[index], principal: 1100,
            date: `2026-02-1${index}T10:00:00.000Z` })),
        { stage: 'renewal', reference: manifest.renewal, principal: 1000 + remainingMinor + (pack?.tier.amountMinor ?? 0),
            date: '2026-02-28T10:00:10.000Z' },
        ...(pack ? [{ stage: 'removal', reference: pack.removal, principal: 1000, date: '2026-03-31T10:00:10.000Z' }] : []),
    ];
    const payments = Object.fromEntries(stages.map(({ stage, reference, principal, date }) => [stage, {
        payment_id: reference.paymentId, created_at: date, brand_id: config.brand, business_id: config.business,
        customer: { customer_id: manifest.customerId }, subscription_id: manifest.authorizationId, status: 'succeeded', currency: 'USD', refunds: [], disputes: [],
        is_multi_subscription: false, is_update_payment_method: false, includes_usage: false,
        total_amount: principal + principal * 4 / 100, tax: principal * 4 / 100, charge_type: stage === 'initial' ? 'new' : 'on_demand',
        ...(stage === 'initial' ? { checkout_session_id: 'checkout-initial', subscription_ids: [manifest.authorizationId] } : { subscription_ids: [] }),
        metadata: { callery_postpaid_operation_id: reference.operationId, callery_postpaid_purpose: stage === 'initial' ? 'setup' : 'charge' },
    }]));
    const receipts = Object.fromEntries(stages.slice(1).map(({ stage, reference, principal, date }) => {
        const removal = stage === 'removal', renewal = stage === 'renewal' || removal;
        return [createHash('sha256').update(reference.operationId).digest('hex'), {
            ...local, operationId: reference.operationId, payment: kind('payment', reference.paymentId), kind: renewal ? 'renewal' : 'threshold',
            cycle: removal ? next : prior, ...(renewal ? { nextCycle: removal ? removalCycle : next } : {}), paidAt: new Date(date),
            baseMinor: renewal ? 1000 : 0, usageMinor: removal ? 0 : renewal ? remainingMinor : 1100, amountMinor: principal, grossMinor: payments[stage].total_amount,
            ...(pack && renewal ? { storageAddonChangeId: removal ? pack.removalChangeId : pack.activationChangeId } : {}),
            ...(pack && stage === 'renewal' ? { storageAddon: { ...pack.tier } } : {}),
        }];
    }));
    const user = {
        authSubject: manifest.subject, email: 'fixture@example.invalid', billingSettings: { usage: { storage: false, transcription: !pack, monthlyLimitMinor: 5000 } },
        ...(pack ? { storageAllocation: pack.baseBytes, storageUsed: 16_044 } : {}),
        localBilling: { contractId: local.contractId, source: 'subscription', customer: local.customer, offer: local.offer,
            terms: { price: { currency: 'USD', amountMinor: 1000 }, interval: 'month', postpaid: true },
            initialPayment: kind('payment', manifest.initial.paymentId),
            paidThrough: { ...currentCycle, payment: kind('payment', (pack?.removal ?? manifest.renewal).paymentId) },
            ...(pack ? { allowance: { storageBytes: pack.baseBytes } } : {}) },
        billingAccount: { postpaidUsage: { ...local, usagePlan: 'standard', anchorAt: start, cycle: currentCycle, outstandingMicros: 0, reservedMicros: 0, receipts },
            ...(pack ? { localUsage: { periods: { pack: { ...next, contractId: local.contractId, storagePeakBytes: 32_088,
                allowance: { storageBytes: pack.baseBytes + pack.tier.storageBytes } } } } } : {}) },
    };
    const mandate = {
        subscription_id: manifest.authorizationId, product_id: manifest.productId, customer: { customer_id: manifest.customerId },
        status: 'active', brand_id: config.brand, on_demand: true, has_payment_method: true, cancel_at_next_billing_date: false,
        metadata: { callery_postpaid_operation_id: manifest.initial.operationId, callery_postpaid_purpose: 'setup' },
    };
    const calls = [], history = { items: Object.values(payments) }, delivered = new Set(Object.values(payments).map(row => row.payment_id));
    const fetcher = async (url, options) => {
        assert.equal(url.origin, 'https://test.dodopayments.com');
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, `Bearer ${config.key}`);
        calls.push(url.pathname);
        if (url.pathname === `/subscriptions/${manifest.authorizationId}`) return Response.json(mandate);
        if (url.pathname === '/payments') {
            assert.equal(url.searchParams.get('brand_id'), config.brand);
            assert.equal(url.searchParams.get('customer_id'), manifest.customerId);
            assert.equal(url.searchParams.get('status'), null);
            return Response.json(history);
        }
        return Response.json(Object.values(payments).find(row => `/payments/${row.payment_id}` === url.pathname));
    };
    const db = { collection(name) { return { async findOne(query) {
        if (name === 'users') {
            assert.deepEqual(query, { authSubject: manifest.subject });
            return user;
        }
        assert.equal(name, 'billing_provider_event_inbox');
        assert.equal(query['event.resource.environment'], 'test');
        assert.equal(query['event.resource.merchantAccount'], config.business);
        assert.equal(query['event.providerEventType'], 'payment.succeeded');
        assert.deepEqual(query.discoveryPartition, { $exists: false });
        assert.equal(query.status, 'processed');
        return delivered.has(query['event.resource.id']) ? { _id: 'row' } : null;
    } }; } };
    return { config, manifest, user, mandate, payments, history, delivered, calls,
        run: () => verifyPostpaidThreshold(config, db, manifest, fetcher) };
}

test('verifies each recurring usage example and its exact signed payments and settlement allocations', async (t) => {
    for (const [usage, interim, renewal] of [[300, 0, 1300], [1400, 1, 1300], [2400, 2, 1200]]) {
        await t.test(`USD ${usage / 100} usage`, async () => {
            const { run, calls } = fixture(usage);
            const proof = await run();
            assert.deepEqual(proof, { stage: 'dodo-postpaid-threshold', environment: 'test', verified: true, automaticDeliveries: interim + 2,
                currency: 'USD', basePrincipalMinor: 1000, postpaidThresholdMinor: 1100, thresholdPayments: interim, thresholdPrincipalMinor: interim * 1100,
                renewalPrincipalMinor: renewal, renewalOveragePrincipalMinor: renewal - 1000,
                totalOveragePrincipalMinor: usage, outstandingMicros: 0 });
            assert.equal(calls.length, interim + 4);
        });
    }
});

test('verifies one packed renewal and one base-only renewal after pack removal on the same mandate', async () => {
    const { run, calls } = fixture(1400, true);
    assert.deepEqual(await run(), { stage: 'dodo-postpaid-storage-pack', environment: 'test', verified: true, automaticDeliveries: 4,
        currency: 'USD', basePrincipalMinor: 1000, postpaidThresholdMinor: 1100, thresholdPayments: 1, thresholdPrincipalMinor: 1100,
        renewalPrincipalMinor: 1700, renewalOveragePrincipalMinor: 300, renewalStoragePackPrincipalMinor: 400,
        removalRenewalPrincipalMinor: 1000, totalOveragePrincipalMinor: 1400, outstandingMicros: 0 });
    assert.equal(calls.length, 6);
});

test('rejects incorrect storage pack and removal evidence', async (t) => {
    for (const [label, mutate, expected] of [
        ['wrong combined amount', f => { f.payments.renewal.total_amount -= 400; }, /USD principal/],
        ['renewal retains the pack charge after removal', f => { f.payments.removal.total_amount += 400; }, /USD principal/],
        ['renewal omits the frozen tier', f => { delete Object.values(f.user.billingAccount.postpaidUsage.receipts)[1].storageAddon; }, /collection journal/],
        ['wrong scheduled removal', f => { Object.values(f.user.billingAccount.postpaidUsage.receipts)[2].storageAddonChangeId = 'other-removal'; }, /collection journal/],
        ['downgrade leaves uncovered bytes', f => { f.user.storageUsed++; }, /retained archive/],
        ['never used the paid capacity', f => { f.user.billingAccount.localUsage.periods.pack.storagePeakBytes = 16_044; }, /paid storage pack allowance/],
        ['retained archive removed', f => { f.user.storageUsed = 0; }, /retained archive/],
        ['missing paid pack capacity', f => { f.user.billingAccount.localUsage.periods.pack.allowance.storageBytes = 1; }, /paid storage pack allowance/],
        ['missing signed removal delivery', f => { f.delivered.delete(f.manifest.storagePack.removal.paymentId); }, /signed Dodo payment/],
    ]) {
        await t.test(label, async () => {
            const f = fixture(1400, true);
            mutate(f);
            await assert.rejects(f.run(), expected);
        });
    }
});

test('requires distinct ordered interim payments for the $18 example', async (t) => {
    await t.test('wrong count before any provider reads', async () => {
        const f = fixture(300);
        f.manifest.thresholds.push(f.manifest.initial);
        await assert.rejects(f.run(), /exact number of interim/);
        assert.deepEqual(f.calls, []);
    });
    await t.test('duplicated interim reference before any provider reads', async () => {
        const f = fixture(2400);
        f.manifest.thresholds[1] = f.manifest.thresholds[0];
        await assert.rejects(f.run(), /distinct/);
        assert.deepEqual(f.calls, []);
    });
    await t.test('missing signed delivery for the second interim charge', async () => {
        const f = fixture(2400);
        f.delivered.delete(f.manifest.thresholds[1].paymentId);
        await assert.rejects(f.run(), /processed signed/);
    });
    await t.test('payment dates out of sequence', async () => {
        const f = fixture(2400);
        f.payments['second-threshold'].created_at = '2026-02-09T10:00:00.000Z';
        await assert.rejects(f.run(), /order and periods/);
    });
});

test('confines all evidence requests to the configured isolated Test Mode scope', async (t) => {
    await t.test('live key', async () => {
        const f = fixture();
        f.config.key = 'dodo_live_example';
        await assert.rejects(f.run(), /Test Mode key/);
        assert.deepEqual(f.calls, []);
    });
    await t.test('production app', async () => {
        const f = fixture();
        f.config.app = f.manifest.appOrigin = 'https://app.getcallery.com';
        await assert.rejects(f.run(), /isolated HTTPS/);
        assert.deepEqual(f.calls, []);
    });
    await t.test('different merchant on a successful payment', async () => {
        const f = fixture();
        f.payments.renewal.business_id = 'different-business';
        await assert.rejects(f.run(), /authorized fixture operation/);
    });
    await t.test('different mandate setup', async () => {
        const f = fixture();
        f.mandate.metadata.callery_postpaid_operation_id = 'different-operation';
        await assert.rejects(f.run(), /fixture mandate/);
    });
});

test('rejects split, duplicated, reversed, unprocessed, or incorrectly allocated collections', async (t) => {
    for (const [label, mutate, expected] of [
        ['an extra standalone remainder', f => { f.history.items.push({ ...f.payments.renewal, payment_id: 'unwanted-extra' }); }, /unexpected charge/],
        ['duplicate history row', f => { f.history.items[2] = f.history.items[1]; }, /duplicate/],
        ['malformed history row', f => { f.history.items[2] = null; }, /unexpected charge/],
        ['missing usage classification', f => { delete f.payments.renewal.includes_usage; }, /USD principal/],
        ['malformed discount evidence', f => { f.payments.renewal.discounts = {}; }, /USD principal/],
        ['missing explicit subscription list', f => { delete f.payments.renewal.subscription_ids; }, /subscription/],
        ['wrong after-tax principal', f => { f.payments.renewal.tax = 0; }, /USD principal/],
        ['outdated $5 interim principal', f => { f.payments.threshold.total_amount = 520; f.payments.threshold.tax = 20; }, /USD principal/],
        ['refunded payment', f => { f.payments.threshold.refunds.push({ status: 'succeeded' }); }, /unreversed/],
        ['early renewal', f => { f.payments.renewal.created_at = '2026-02-28T09:59:59.000Z'; }, /order and periods/],
        ['discovery without a processed signed event', f => { f.delivered.delete(f.manifest.renewal.paymentId); }, /signed Dodo payment/],
        ['reallocated threshold debt', f => { Object.values(f.user.billingAccount.postpaidUsage.receipts)[1].usageMinor = 1400; }, /collection journal/],
        ['changed base renewal cadence', f => { f.user.localBilling.paidThrough.end = new Date('2026-03-28T10:00:00.000Z'); }, /paid cadence/],
        ['prepaid credit purchase', f => { f.user.billingAccount.prepaidFundedMicros = 5_000_000; }, /wallet funding/],
    ]) {
        await t.test(label, async () => {
            const f = fixture();
            mutate(f);
            await assert.rejects(f.run(), expected);
        });
    }
});
