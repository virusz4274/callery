// Loaded only into the disposable managed acceptance container. The driver
// advances synthetic provider state through a shared temporary directory.
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';

const testApi = 'https://test.dodopayments.com';
const hostedCheckout = 'https://test.checkout.dodopayments.com';
const fixtureStorageOrigin = 'http://minio:9000';
const loopback = new Set(['localhost', '127.0.0.1']);
const operationPattern = /^[0-9a-f-]{36}$/;
export const dodoFixture = Object.freeze({
  appOrigin: 'https://billing.acceptance.invalid',
  apiKey: ['dodo', 'test', 'acceptance-fixture'].join('_'),
  businessId: 'business_acceptance', brandId: 'brand_acceptance',
  baseProductId: 'product_acceptance_monthly', proProductId: 'product_acceptance_pro', lifetimeProductId: 'product_acceptance_lifetime',
  lifetimeUsageProductId: 'product_acceptance_lifetime_usage',
});

const prices = new Map([
  [dodoFixture.baseProductId, { name: 'Standard', recurring: true, amountMinor: 1000 }],
  [dodoFixture.proProductId, { name: 'Pro', recurring: true, amountMinor: 2000 }],
  [dodoFixture.lifetimeProductId, { name: 'Founder access', recurring: false, amountMinor: 20000 }],
  [dodoFixture.lifetimeUsageProductId, { name: 'Founder usage', recurring: true, amountMinor: 0 }],
]);
const merchant = { business_id: dodoFixture.businessId, brand_id: dodoFixture.brandId };
const customerIdFor = email => 'customer_' + email.slice(0, -'@acceptance.invalid'.length).replaceAll('-', '_');
const checkoutId = id => 'checkout_' + id;
const paymentId = id => 'payment_' + id;
const authorizationId = id => 'authorization_' + id;

function recordPath(stateDir, kind, operationId) {
  assert.ok(path.isAbsolute(stateDir) && operationPattern.test(operationId), 'Use an isolated fixture and its operation ID.');
  return path.join(stateDir, kind + '-' + operationId + '.json');
}

async function readRecord(stateDir, kind, operationId) {
  try { return JSON.parse(await readFile(recordPath(stateDir, kind, operationId), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function records(stateDir, kind) {
  const prefix = kind + '-';
  const files = (await readdir(stateDir)).filter(name => name.startsWith(prefix) && name.endsWith('.json'));
  return Promise.all(files.map(name => readRecord(stateDir, kind, name.slice(prefix.length, -5))));
}

async function saveRecord(stateDir, kind, value) {
  await writeFile(recordPath(stateDir, kind, value.operationId), JSON.stringify(value), { flag: 'wx', mode: 0o666 });
  return value;
}

function getOperation(metadata, purpose) {
  const operationId = purpose === 'lifetime' ? metadata?.callery_operation_id : metadata?.callery_postpaid_operation_id;
  assert.ok(operationPattern.test(operationId ?? ''));
  assert.deepEqual(metadata, purpose === 'lifetime' ? { callery_operation_id: operationId, callery_purpose: purpose }
    : { callery_postpaid_operation_id: operationId, callery_postpaid_purpose: purpose });
  return operationId;
}

function product(productId, config) {
  return { ...merchant, product_id: productId, name: config.name, archived: false, is_recurring: config.recurring, credit_entitlements: [], addons: [],
    price: { type: config.recurring ? 'recurring_price' : 'one_time_price', currency: 'USD', price: config.amountMinor,
      tax_inclusive: false, ...(config.recurring ? { payment_frequency_count: 1, payment_frequency_interval: 'Month',
        subscription_period_count: 10, subscription_period_interval: 'Year' } : {}) } };
}

function providerPayment(row, createdAt) {
  const tax = Math.floor(row.amountMinor / 10);
  return { ...merchant, payment_id: paymentId(row.operationId), customer: { customer_id: row.customerId },
    currency: 'USD', total_amount: row.amountMinor + tax, tax, status: 'succeeded', created_at: createdAt,
    checkout_session_id: row.checkout ? checkoutId(row.operationId) : null, metadata: row.metadata,
    subscription_id: row.authorizationId ?? null, subscription_ids: row.authorizationId ? [row.authorizationId] : [],
    is_multi_subscription: false, includes_usage: false, is_update_payment_method: false,
    charge_type: row.authorizationId ? row.checkout ? 'new' : 'on_demand' : null,
    refunds: [], disputes: [], service_periods: [],
    product_cart: row.checkout ? [{ product_id: row.productId, quantity: 1 }] : null };
}

async function providerAuthorization(stateDir, operationId) {
  const settled = await readRecord(stateDir, 'settled', operationId);
  if (!settled) return;
  const row = await readRecord(stateDir, 'checkout', operationId);
  if (!row?.authorizationId) return;
  const status = await readRecord(stateDir, 'revoked', operationId) ? 'cancelled' : 'active';
  return { ...merchant, subscription_id: row.authorizationId, customer: { customer_id: row.customerId }, product_id: row.productId,
    on_demand: true, status, cancel_at_next_billing_date: false, next_billing_date: settled.createdAt,
    has_payment_method: true, metadata: row.metadata, created_at: settled.createdAt,
    quantity: 1, currency: 'USD', billing_mode: 'normal', tax_inclusive: false,
    addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [] };
}

export async function settleDodoFixtureCheckout(stateDir, operationId) {
  const row = await readRecord(stateDir, 'checkout', operationId);
  assert.ok(row, 'Open the synthetic checkout before settling it.');
  const prior = await readRecord(stateDir, 'settled', operationId);
  const settled = prior ?? await saveRecord(stateDir, 'settled', { operationId, createdAt: new Date().toISOString() });
  return providerPayment(row, settled.createdAt);
}

export const readDodoFixtureCharge = (stateDir, id) => readRecord(stateDir, 'charge', id);
export const listDodoFixtureCharges = async (stateDir, authorizationId) =>
  (await records(stateDir, 'charge')).filter(charge => charge.authorizationId === authorizationId);

export async function settleDodoFixtureCharge(stateDir, operationId) {
  const row = await readDodoFixtureCharge(stateDir, operationId);
  assert.ok(row, 'The production worker must submit every synthetic payment.');
  const prior = await readRecord(stateDir, 'settled', operationId);
  const settled = prior ?? await saveRecord(stateDir, 'settled', { operationId, createdAt: new Date().toISOString() });
  return providerPayment(row, settled.createdAt);
}

async function startCheckout(stateDir, body) {
  const [line] = body.product_cart ?? [];
  const config = prices.get(line?.product_id);
  assert.ok(config && body.product_cart.length === 1 && line.quantity === 1 && line.amount === undefined);
  assert.equal(body.billing_currency, 'USD');
  assert.equal(body.confirm, false);
  assert.equal(new URL(body.return_url).origin, dodoFixture.appOrigin);
  assert.equal(new URL(body.cancel_url).origin, dodoFixture.appOrigin);
  const operationId = getOperation(body.metadata, config.recurring ? 'setup' : 'lifetime');
  if (config.recurring) {
    assert.deepEqual(body.allowed_payment_method_types, ['credit', 'debit']);
    assert.deepEqual(body.subscription_data, { on_demand: config.amountMinor
      ? { mandate_only: false, product_price: config.amountMinor, product_currency: 'USD' }
      : { mandate_only: true } });
  } else {
    assert.equal(body.subscription_data, undefined);
  }
  const customerId = body.customer?.customer_id
    ?? (/^[a-z0-9-]+@acceptance\.invalid$/.test(body.customer?.email) && customerIdFor(body.customer.email));
  assert.match(customerId, /^customer_[a-z0-9_]+$/);
  assert.equal(body.feature_flags?.always_create_new_customer, !body.customer.customer_id);
  await saveRecord(stateDir, 'checkout', { operationId, productId: line.product_id, customerId, checkout: true,
    ...(config.recurring ? { authorizationId: authorizationId(operationId) } : {}), amountMinor: config.amountMinor,
    createdAt: new Date().toISOString(), metadata: body.metadata });
  const sessionId = checkoutId(operationId);
  return Response.json({ session_id: sessionId, checkout_url: hostedCheckout + '/session/' + sessionId });
}

async function startCharge(stateDir, authorization, body) {
  assert.equal(authorization.status, 'active');
  assert.equal(body.product_currency, 'USD');
  assert.ok(Number.isSafeInteger(body.product_price) && body.product_price > 0);
  assert.deepEqual(body.customer_balance_config, { allow_customer_credits_purchase: false, allow_customer_credits_usage: false });
  const operationId = getOperation(body.metadata, 'charge');
  await saveRecord(stateDir, 'charge', { operationId, amountMinor: body.product_price, metadata: body.metadata,
    authorizationId: authorization.subscription_id, customerId: authorization.customer.customer_id });
  return Response.json({ payment_id: paymentId(operationId) });
}

async function history(stateDir, kind, search) {
  assert.equal(search.get('brand_id'), dodoFixture.brandId);
  const customer = search.get('customer_id'), authorization = search.get('subscription_id');
  const since = search.get('created_at_gte'), status = search.get('status');
  const rows = (await Promise.all((await records(stateDir, 'settled')).map(async settled => {
    if (kind === 'subscriptions') return providerAuthorization(stateDir, settled.operationId);
    const source = await readRecord(stateDir, 'checkout', settled.operationId) ?? await readDodoFixtureCharge(stateDir, settled.operationId);
    return providerPayment(source, settled.createdAt);
  }))).filter(row => row && (!customer || row.customer.customer_id === customer)
    && (!authorization || row.subscription_id === authorization) && (!since || Date.parse(row.created_at) >= Date.parse(since))
    && (!status || row.status === status));
  rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return paginated(rows, search);
}

function paginated(rows, search) {
  const size = Number(search.get('page_size')), page = Number(search.get('page_number'));
  assert.ok(Number.isSafeInteger(size) && size > 0 && Number.isSafeInteger(page) && page >= 0);
  return Response.json({ items: rows.slice(page * size, (page + 1) * size) });
}

function productList(search) {
  assert.deepEqual(search.getAll('brand_id'), [dodoFixture.brandId]);
  assert.equal(search.get('archived'), 'false');
  const rows = Array.from(prices, ([id, config]) => {
    const { price } = product(id, config);
    return { ...merchant, product_id: id, name: config.name, is_recurring: config.recurring, archived: false,
      currency: price.currency, tax_inclusive: price.tax_inclusive, price: price.price, price_detail: price };
  });
  return paginated(rows, search);
}

export function createDodoFixtureFetch({ stateDir }, forward = globalThis.fetch) {
  assert.ok(path.isAbsolute(stateDir) && statSync(stateDir).isDirectory());
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const localFixture = (loopback.has(url.hostname) && ['http:', 'https:'].includes(url.protocol)) || url.origin === fixtureStorageOrigin;
    if (localFixture && !url.username && !url.password && !url.hash) {
      return forward(input, { ...init, redirect: (init?.redirect ?? request?.redirect) === 'manual' ? 'manual' : 'error' });
    }
    const headers = new Headers(init?.headers ?? request?.headers);
    assert.ok(url.origin === testApi && !url.username && !url.password && !url.hash
      && headers.get('Authorization') === 'Bearer ' + dodoFixture.apiKey,
    'Network blocked by the isolated Dodo acceptance transport.');
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const [, resource, id, operation] = url.pathname.split('/');
    const readBody = async () => JSON.parse(typeof init?.body === 'string' ? init.body : await request?.clone().text() ?? 'null');
    if (method === 'GET' && url.pathname === '/products') return productList(url.searchParams);
    if (method === 'GET' && resource === 'products' && prices.has(id)) return Response.json(product(id, prices.get(id)));
    if (method === 'POST' && resource === 'checkouts' && !id) return startCheckout(stateDir, await readBody());
    if (method === 'GET' && !id && ['refunds', 'disputes'].includes(resource)) return Response.json({ items: [] });
    if (method === 'GET' && !id && ['payments', 'subscriptions'].includes(resource)) return history(stateDir, resource, url.searchParams);
    if (resource === 'subscriptions' && id?.startsWith('authorization_')) {
      const operationId = id.slice('authorization_'.length);
      const row = await providerAuthorization(stateDir, operationId);
      if (row && method === 'GET' && !operation) return Response.json(row);
      if (row && method === 'POST' && operation === 'charge') return startCharge(stateDir, row, await readBody());
      if (row && method === 'PATCH' && !operation) {
        assert.deepEqual(await readBody(), { status: 'cancelled' });
        await saveRecord(stateDir, 'revoked', { operationId });
        return Response.json({ ...row, status: 'cancelled' });
      }
    }
    if (method === 'GET' && resource === 'checkouts' && id?.startsWith('checkout_')) {
      const operationId = id.slice('checkout_'.length);
      const row = await readRecord(stateDir, 'checkout', operationId);
      const evidence = await readRecord(stateDir, 'settled', operationId);
      if (row) return Response.json({ id, created_at: row.createdAt, payment_id: evidence ? paymentId(operationId) : null,
        payment_status: evidence ? 'succeeded' : null });
    }
    if (method === 'GET' && resource === 'payments' && id?.startsWith('payment_')) {
      const operationId = id.slice('payment_'.length);
      const evidence = await readRecord(stateDir, 'settled', operationId);
      const charge = await readDodoFixtureCharge(stateDir, operationId);
      const row = charge ?? await readRecord(stateDir, 'checkout', operationId);
      if (row && evidence) return Response.json(providerPayment(row, evidence.createdAt));
      if (charge) return Response.json({ ...providerPayment(charge, new Date().toISOString()), status: 'processing' });
    }
    throw new Error('Unexpected synthetic Dodo operation: ' + method + ' ' + resource);
  };
}

export function assertDodoFixturePreloadEnvironment(env) {
  const mongo = URL.parse(env.MONGODB_URI ?? '');
  assert.ok(env.NEXT_PUBLIC_APP_URL === dodoFixture.appOrigin && env.NEXT_PUBLIC_ENABLE_BILLING === 'true'
    && env.DODO_PAYMENTS_API_KEY === dodoFixture.apiKey && env.DODO_PAYMENTS_BUSINESS_ID === dodoFixture.businessId
    && env.DODO_PAYMENTS_BRAND_ID === dodoFixture.brandId && env.DODO_PAYMENTS_MODE === 'test'
    && env.DODO_PAYMENTS_COLLECTION_ENABLED === 'true' && mongo?.protocol === 'mongodb:'
    && (loopback.has(mongo.hostname) || mongo.hostname === 'mongo') && /^\/callery_api_[a-f0-9]{32}$/.test(mongo.pathname),
  'Dodo acceptance preload requires the dedicated synthetic merchant, origin, and database.');
}

if (process.env.CALLERY_DODO_FIXTURE_STATE_DIR) {
  assertDodoFixturePreloadEnvironment(process.env);
  globalThis.fetch = createDodoFixtureFetch({ stateDir: process.env.CALLERY_DODO_FIXTURE_STATE_DIR });
}
