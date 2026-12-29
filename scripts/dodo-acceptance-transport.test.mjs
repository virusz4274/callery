import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertDodoFixturePreloadEnvironment, createDodoFixtureFetch, dodoFixture, settleDodoFixtureCharge,
  settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';

const provider = 'https://test.dodopayments.com';
const metadata = (operationId, purpose) => ({ callery_postpaid_operation_id: operationId, callery_postpaid_purpose: purpose });

async function fixture(t) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-fixture-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const transport = createDodoFixtureFetch({ stateDir }, () => assert.fail('Fixture provider calls must stay offline.'));
  const request = (endpoint, method = 'GET', body) => transport(new URL(endpoint, provider), {
    method, headers: { Authorization: 'Bearer ' + dodoFixture.apiKey },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(response => response.json());
  return { stateDir, transport, request };
}

function checkout(operationId, options = {}) {
  const product = options.product ?? dodoFixture.baseProductId;
  return { product_cart: [{ quantity: 1, product_id: product }], billing_currency: 'USD', confirm: false,
    return_url: dodoFixture.appOrigin + '/settings', cancel_url: dodoFixture.appOrigin + '/settings',
    feature_flags: { always_create_new_customer: !options.customer },
    customer: options.customer ? { customer_id: options.customer } : { email: 'operator@acceptance.invalid' },
    ...(product === dodoFixture.lifetimeProductId ? { metadata: { callery_operation_id: operationId, callery_purpose: 'lifetime' } } : {
      allowed_payment_method_types: ['credit', 'debit'], metadata: metadata(operationId, 'setup'),
      subscription_data: { on_demand: product === dodoFixture.lifetimeUsageProductId ? { mandate_only: true } : {
        mandate_only: false, product_price: product === dodoFixture.proProductId ? 2000 : 1000, product_currency: 'USD' } },
    }) };
}

test('product discovery requires the fixture brand and paginates the four active catalog choices', async t => {
  const { request } = await fixture(t);
  const query = new URLSearchParams({ archived: 'false', page_size: '2', page_number: '0' });
  const list = () => request('/products?' + query).then(page => page.items);
  await assert.rejects(list(), { code: 'ERR_ASSERTION' });
  query.set('brand_id', 'another_brand');
  await assert.rejects(list(), { code: 'ERR_ASSERTION' });
  query.set('brand_id', dodoFixture.brandId);
  const rows = await list();
  assert.equal(rows.length, 2);
  query.set('page_number', '1');
  rows.push(...await list());
  query.set('page_number', '2');
  assert.deepEqual(await list(), []);
  assert.deepEqual(rows.map(row => [row.product_id, row.is_recurring, row.price]), [
    [dodoFixture.baseProductId, true, 1000], [dodoFixture.proProductId, true, 2000],
    [dodoFixture.lifetimeProductId, false, 20000], [dodoFixture.lifetimeUsageProductId, true, 0],
  ]);
  for (const row of rows) {
    const detail = await request('/products/' + row.product_id);
    assert.equal(row.brand_id, dodoFixture.brandId);
    assert.equal(detail.name, row.name);
    assert.deepEqual(detail.price, row.price_detail);
    assert.equal(detail.price.price, row.price);
  }
});

test('the same saved authorization charges the exact upfront base, interim overage, and combined renewal', async t => {
  const { stateDir, request } = await fixture(t);
  const operationId = randomUUID();
  await assert.rejects(settleDodoFixtureCheckout(stateDir, operationId), /Open the synthetic checkout/);
  const subscription = await request('/checkouts', 'POST', checkout(operationId));
  assert.equal((await request('/checkouts/' + subscription.session_id)).payment_id, null);
  await assert.rejects(request('/checkouts', 'POST', checkout(operationId)), { code: 'EEXIST' });

  const initial = await settleDodoFixtureCheckout(stateDir, operationId);
  assert.equal(initial.total_amount - initial.tax, 1000);
  assert.equal((await request('/checkouts/' + subscription.session_id)).payment_id, initial.payment_id);
  const authorization = '/subscriptions/' + initial.subscription_id;
  const sendCharge = (id, principal, wallet = false) => request(authorization + '/charge', 'POST', {
    product_price: principal, product_currency: 'USD', metadata: metadata(id, 'charge'),
    customer_balance_config: { allow_customer_credits_purchase: false, allow_customer_credits_usage: wallet },
  });
  await assert.rejects(sendCharge(randomUUID(), 1100, true));
  for (const amountMinor of [1100, 1300]) {
    const chargeId = randomUUID();
    await assert.rejects(settleDodoFixtureCharge(stateDir, chargeId), /production worker must submit/);
    const charge = await sendCharge(chargeId, amountMinor);
    assert.equal((await request('/payments/' + charge.payment_id)).status, 'processing');
    const paid = await settleDodoFixtureCharge(stateDir, chargeId);
    assert.equal(paid.total_amount - paid.tax, amountMinor);
    assert.equal(paid.subscription_id, initial.subscription_id);
    assert.deepEqual(await request('/payments/' + charge.payment_id), paid);
  }
  const query = new URLSearchParams({ brand_id: dodoFixture.brandId, customer_id: initial.customer.customer_id,
    subscription_id: initial.subscription_id, page_size: '5', page_number: '0' });
  assert.equal((await request('/payments?' + query)).items.length, 3);
  assert.equal((await request(authorization, 'PATCH', { status: 'cancelled' })).status, 'cancelled');
  await assert.rejects(sendCharge(randomUUID(), 1000));
});

test('Pro requires the higher upfront base price', async t => {
  const { stateDir, request } = await fixture(t);
  const operationId = randomUUID();
  const body = checkout(operationId, { product: dodoFixture.proProductId });
  const wrong = structuredClone(body);
  wrong.subscription_data.on_demand.product_price = 1000;
  await assert.rejects(request('/checkouts', 'POST', wrong), { code: 'ERR_ASSERTION' });
  await request('/checkouts', 'POST', body);
  const initial = await settleDodoFixtureCheckout(stateDir, operationId);
  assert.equal(initial.total_amount - initial.tax, 2000);
});

test('Lifetime makes one ownership payment and separately saves a zero-value authorization', async t => {
  const { stateDir, request } = await fixture(t);
  const ownershipId = randomUUID();
  await request('/checkouts', 'POST', checkout(ownershipId, { product: dodoFixture.lifetimeProductId }));
  const ownership = await settleDodoFixtureCheckout(stateDir, ownershipId);
  assert.equal(ownership.total_amount - ownership.tax, 20000);
  assert.equal(ownership.subscription_id, null);
  const setupId = randomUUID();
  await request('/checkouts', 'POST', checkout(setupId, { product: dodoFixture.lifetimeUsageProductId, customer: ownership.customer.customer_id }));
  const setup = await settleDodoFixtureCheckout(stateDir, setupId);
  assert.equal(setup.total_amount, 0);
  assert.equal((await request('/subscriptions/' + setup.subscription_id)).product_id, dodoFixture.lifetimeUsageProductId);
  assert.deepEqual(setup.customer, ownership.customer);
});

test('the fixture refuses live or external network and checks for a disposable database', async t => {
  const { transport } = await fixture(t);
  for (const origin of ['https://live.dodopayments.com', 'https://app.getcallery.com', 'http://test.dodopayments.com']) {
    await assert.rejects(transport(origin), /Network blocked/);
  }
  const env = {
    NEXT_PUBLIC_APP_URL: dodoFixture.appOrigin, NEXT_PUBLIC_ENABLE_BILLING: 'true',
    DODO_PAYMENTS_API_KEY: dodoFixture.apiKey, DODO_PAYMENTS_BUSINESS_ID: dodoFixture.businessId,
    DODO_PAYMENTS_BRAND_ID: dodoFixture.brandId, DODO_PAYMENTS_MODE: 'test',
    DODO_PAYMENTS_COLLECTION_ENABLED: 'true',
    MONGODB_URI: 'mongodb://mongo:27017/callery_api_' + 'a'.repeat(32),
  };
  assert.doesNotThrow(() => assertDodoFixturePreloadEnvironment(env));
  assert.throws(() => assertDodoFixturePreloadEnvironment({ ...env, MONGODB_URI: 'mongodb://mongo:27017/callery' }), /dedicated synthetic/);
  assert.throws(() => assertDodoFixturePreloadEnvironment({ ...env, NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' }), /dedicated synthetic/);
  assert.throws(() => assertDodoFixturePreloadEnvironment({ ...env, DODO_PAYMENTS_MODE: 'live' }), /dedicated synthetic/);
  assert.throws(() => assertDodoFixturePreloadEnvironment({ ...env, DODO_PAYMENTS_COLLECTION_ENABLED: 'false' }), /dedicated synthetic/);
});

test('the fixture forwards uploads only to the isolated MinIO service and blocks redirects', async t => {
  const { stateDir } = await fixture(t);
  const calls = [];
  const transport = createDodoFixtureFetch({ stateDir }, async (input, options) => {
    calls.push({ origin: new URL(input).origin, method: options.method, redirect: options.redirect });
    return new Response(null, { status: 200 });
  });
  assert.equal((await transport('http://minio:9000/acceptance/example.wav', { method: 'PUT', redirect: 'follow' })).status, 200);
  for (const url of ['http://minio:9001', 'https://minio:9000', 'http://user@minio:9000', 'http://minio:9000/#unexpected', 'http://minio.example:9000']) {
    await assert.rejects(transport(url), /Network blocked/);
  }
  assert.deepEqual(calls, [{ origin: 'http://minio:9000', method: 'PUT', redirect: 'error' }]);
});
