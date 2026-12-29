import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { listDodoCatalogProducts } from './dodo-catalog-products';

// Synthetic API-shaped fixtures. No account or network access.
const settings = {
    NEXT_PUBLIC_APP_URL: 'https://app.example.test', DODO_PAYMENTS_MODE: 'test', DODO_PAYMENTS_API_KEY: 'dodo_test_fixture',
    DODO_PAYMENTS_BUSINESS_ID: 'business_fixture', DODO_PAYMENTS_BRAND_ID: 'brand_fixture',
    DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('synthetic-hook').toString('base64'),
    DODO_PAYMENTS_COLLECTION_ENABLED: 'false',
};
const identity = { business_id: settings.DODO_PAYMENTS_BUSINESS_ID, brand_id: settings.DODO_PAYMENTS_BRAND_ID };
function product(id: string, price: number, name: string | null, recurring = true) {
    return { ...identity, product_id: id, name, is_recurring: recurring, credit_entitlements: [], license_key_enabled: false,
        metadata: { internal: 'private-product-configuration' }, description: 'private description', image: 'https://files.example.test',
        price: { type: recurring ? 'recurring_price' : 'one_time_price', currency: 'USD', price, tax_inclusive: false,
            ...(recurring ? { payment_frequency_count: 1, payment_frequency_interval: 'Month',
                subscription_period_interval: 'Year', subscription_period_count: 20 } : {}) } };
}

type Detail = ReturnType<typeof product>;
function summary(row: Detail) {
    return { ...identity, product_id: row.product_id, name: 'unverified list name', is_recurring: row.is_recurring,
        price_detail: row.price, price: row.price.price, currency: row.price.currency };
}

function transport(t: TestContext, pages: unknown[][], details: Record<string, unknown>) {
    const calls: URL[] = [];
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        const request = new URL(String(url));
        calls.push(request);
        assert.equal(init?.method, 'GET');
        assert.equal(init.cache, 'no-store');
        assert.equal(init.redirect, 'error');
        assert.equal(init.body, undefined);
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + settings.DODO_PAYMENTS_API_KEY);
        if (request.pathname === '/products') {
            assert.equal(request.searchParams.get('brand_id'), identity.brand_id);
            assert.equal(request.searchParams.get('archived'), 'false');
            assert.equal(request.searchParams.get('page_size'), '100');
            assert.equal(request.searchParams.has('recurring'), false);
            return Response.json({ items: pages[Number(request.searchParams.get('page_number'))] });
        }
        const item = details[request.pathname.slice('/products/'.length)];
        return item instanceof Response ? item : Response.json(item);
    });
    return calls;
}

test('admin discovers all four scoped launch roles, paging through active products while collection is paused', async t => {
    const details = [product('pdt_standard', 1000, 'Callery Standard'), product('pdt_pro', 2000, 'Callery Pro'),
        product('pdt_founder', 20000, 'Founder', false), product('pdt_usage', 0, 'Usage'), product('pdt_other', 1000, null)];
    const unrelated = Array.from({ length: 99 }, (_, index) => summary(product('unrelated_' + index, 900, 'Unrelated')));
    const calls = transport(t, [[...unrelated, summary(details[0])], [...details.map(summary)]],
        Object.fromEntries(details.map(row => [row.product_id, row])));
    assert.deepEqual(await listDodoCatalogProducts(settings), [
        { id: 'pdt_standard', name: 'Callery Standard', role: 'standard' },
        { id: 'pdt_pro', name: 'Callery Pro', role: 'pro' },
        { id: 'pdt_founder', name: 'Founder', role: 'lifetime' },
        { id: 'pdt_usage', name: 'Usage', role: 'lifetimeUsage' },
        { id: 'pdt_other', name: 'Standard', role: 'standard' },
    ]);
    assert.equal(calls.length, 7);
    assert.deepEqual(calls.slice(0, 2).map(call => call.searchParams.get('page_number')), ['0', '1']);
    assert.ok(calls.every(call => call.origin === 'https://test.dodopayments.com'));
});

test('repeated full product pages stop discovery before detail calls', async t => {
    const page = Array.from({ length: 100 }, (_, i) => summary(product('pdt_' + i, 1000, null)));
    const calls = transport(t, [page, page], {});
    await assert.rejects(listDodoCatalogProducts(settings), { code: 'invalid_response' });
    assert.equal(calls.length, 2);
});

test('rejects archived, malformed, foreign and mismatched listings before requesting details', async t => {
    const row = summary(product('pdt_std', 1000, 'Standard'));
    const invalid = [{ archived: true }, { brand_id: 'elsewhere' }, { business_id: 'another' }, { product_id: '../private' },
        { price: 999 }, { currency: 'EUR' }, { is_recurring: false }, { tax_inclusive: true },
        { price_detail: { ...row.price_detail, type: 'usage_based_price' } }];
    const calls = transport(t, [invalid.map(change => ({ ...row, ...change }))], {});
    assert.deepEqual(await listDodoCatalogProducts(settings), []);
    assert.equal(calls.length, 1);
});

test('rechecks exact product identity, price, interval, card requirement and unsupported settings on detail', async t => {
    const changes = [
        { product_id: 'other' }, { business_id: 'other' }, { brand_id: 'other' }, { is_recurring: false }, { archived: true },
        { credit_entitlements: [{}] }, { credit_entitlements: undefined }, { addons: ['storage'] }, { entitlements: [{}] },
        { license_key_enabled: true }, { digital_product_delivery: { files: [{}] } }, { pricing_mode: 'by_country' },
        ...[{ price: 0 }, { currency: 'EUR' }, { discount: 1 }, { discount_bps: 50 }, { tax_inclusive: true },
            { type: 'usage_based_price' }, { type: 'one_time_price' }, { trial_period_days: 1 }, { trial_amount: 150 },
            { payment_frequency_interval: 'Year' }, { payment_frequency_count: 3 }, { subscription_period_count: 21 },
            { subscription_period_interval: 'Month', subscription_period_count: 1 }, { meters: [{}] }, { usage_threshold_amount: 1100 },
            { pay_what_you_want: true }, { purchasing_power_parity: true }, { zero_amount_payment_method_optional: true },
        ].map(change => ({ price: { ...product('base', 1000, null).price, ...change } })),
    ];
    const products = changes.map((_, i) => product('pdt_' + i, 1000, 'Standard'));
    const details = Object.fromEntries(products.map((row, i) => [row.product_id, { ...row, ...changes[i] }]));
    const calls = transport(t, [products.map(summary)], details);
    assert.deepEqual(await listDodoCatalogProducts(settings), []);
    assert.equal(calls.length, products.length + 1);
});

test('admin product labels omit links, credentials and control text', async t => {
    const rows = ['https://files.example.test', settings.DODO_PAYMENTS_API_KEY, settings.DODO_PAYMENTS_WEBHOOK_KEY,
        '<script>secret</script>', 'bad\nname'].map((name, i) => product('pdt_' + i, 2000, name));
    transport(t, [rows.map(summary)], Object.fromEntries(rows.map(row => [row.product_id, row])));
    assert.deepEqual(await listDodoCatalogProducts(settings), rows.map(row => ({ id: row.product_id, name: 'Pro', role: 'pro' })));
});

test('only explicitly scoped credentials select the matching Test or Live host, with no fallback', async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
        calls.push(new URL(String(url)).origin);
        return Response.json({ items: [] });
    });
    for (const patch of [{ DODO_PAYMENTS_MODE: 'off' }, { DODO_PAYMENTS_MODE: 'live' }, { DODO_PAYMENTS_BRAND_ID: '' },
        { DODO_PAYMENTS_BUSINESS_ID: '' }, { DODO_PAYMENTS_WEBHOOK_KEY: '' }, { DODO_PAYMENTS_API_KEY: 'dodo_live_example' }]) {
        await assert.rejects(listDodoCatalogProducts({ ...settings, ...patch }), { code: 'unsupported' });
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(await listDodoCatalogProducts({ ...settings, DODO_PAYMENTS_MODE: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_fixture', NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' }), []);
    assert.deepEqual(calls, ['https://live.dodopayments.com']);
});

test('incomplete discovery fails without leaking provider failures or returning a misleading partial list', async t => {
    const valid = product('pdt_one', 2000, 'Pro');
    const other = product('pdt_two', 1000, 'Standard');
    transport(t, [[summary(valid), summary(other)]], {
        pdt_one: valid, pdt_two: new Response('sensitive failure', { status: 403 }),
    });
    await assert.rejects(listDodoCatalogProducts(settings), { code: 'unavailable', message: 'Dodo Payments could not complete the request.' });
});
