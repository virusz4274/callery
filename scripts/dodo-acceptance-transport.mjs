import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const testApi = 'https://test.dodopayments.com';
const hostedCheckout = 'https://test.checkout.dodopayments.com';
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export const dodoFixture = Object.freeze({
  appOrigin: 'https://billing.acceptance.invalid',
  apiKey: ['dodo', 'test', 'acceptance-fixture'].join('_'),
  businessId: 'business_acceptance_fixture', brandId: 'brand_acceptance_fixture',
  baseProductId: 'fixture_plan', walletProductId: 'fixture_wallet', mandateProductId: 'fixture_mandate',
  customerId: 'customer_acceptance_fixture', subscriptionId: 'subscription_acceptance_fixture', authorizationId: 'authorization_acceptance_fixture',
  walletRefundId: 'refund_acceptance_wallet',
  subscription: Object.freeze({ checkoutId: 'session_acceptance_subscription', paymentId: 'payment_acceptance_subscription', amountMinor: 1000, taxMinor: 100 }),
  terminal_subscription: Object.freeze({ checkoutId: 'session_acceptance_terminal', paymentId: 'payment_acceptance_terminal',
    customerId: 'customer_acceptance_terminal', subscriptionId: 'subscription_acceptance_terminal', amountMinor: 1000, taxMinor: 100 }),
  renewal: Object.freeze({ paymentId: 'payment_acceptance_renewal', refundId: 'refund_acceptance_renewal', amountMinor: 1000, taxMinor: 100 }),
  wallet_topup: Object.freeze({ checkoutId: 'session_acceptance_wallet', paymentId: 'payment_acceptance_wallet', amountMinor: 500, taxMinor: 50 }),
  funding_authorization: Object.freeze({ checkoutId: 'session_acceptance_mandate', authorizationId: 'authorization_acceptance_fixture', amountMinor: 0 }),
  automaticTopups: Object.freeze([1, 2].map(number => Object.freeze({ paymentId: `payment_acceptance_auto_${number}`, amountMinor: 500, taxMinor: 50 }))),
});

const purposes = ['subscription', 'wallet_topup', 'funding_authorization'];
const cases = [...purposes, 'terminal_subscription'];
const terminalEmail = 'other@acceptance.invalid';
const terminal = dodoFixture.terminal_subscription;
const customer = { customer_id: dodoFixture.customerId };
const providerIdentity = { business_id: dodoFixture.businessId, brand_id: dodoFixture.brandId };

function statePath(stateDir, purpose, suffix) {
  if (!path.isAbsolute(stateDir) || !cases.includes(purpose)) throw new Error('Invalid synthetic Dodo checkout state location.');
  return path.join(stateDir, `${purpose}.${suffix}.json`);
}

async function readState(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function createState(file, evidence) {
  const temporary = `${file}.${randomUUID()}`;
  // The fixture writes operation IDs and synthetic dates only. The scratch
  // directory can be shared with a different UID running the HTTP driver.
  await writeFile(temporary, JSON.stringify(evidence), { flag: 'wx', mode: 0o644 });
  try { await link(temporary, file); }
  finally { await unlink(temporary); }
}

async function retainState(file, evidence) {
  const previous = await readState(file);
  if (previous) return previous;
  try { await createState(file, evidence); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readState(file);
  }
  return evidence;
}

function automaticTopupPath(stateDir, ordinal, settled = false) {
  if (ordinal !== 1 && ordinal !== 2) throw new Error('Only the first two synthetic Dodo automatic top-ups are available.');
  return statePath(stateDir, 'funding_authorization', `charge-${ordinal}${settled ? '-settled' : ''}`);
}

async function assertAutomaticFlowOpen(stateDir) {
  if (!await readState(statePath(stateDir, 'subscription', 'settled')) || !await readState(statePath(stateDir, 'wallet_topup', 'refunded'))
    || await readState(statePath(stateDir, 'subscription', 'cancel-at-period-end')) || await readState(statePath(stateDir, 'funding_authorization', 'revoked'))) {
    throw new Error('The synthetic automatic fixture requires the paid subscription and returned wallet purchase before cancellation.');
  }
}

function addMonths(date, months) {
  const next = new Date(date), day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  return next.toISOString();
}

export async function settleDodoFixtureCheckout(stateDir, purpose) {
  const started = await readState(statePath(stateDir, purpose, 'checkout'));
  if (!started) throw new Error('The synthetic Dodo checkout has not started.');
  const historical = purpose === 'terminal_subscription';
  const end = new Date();
  end.setUTCDate(1);
  end.setUTCHours(0, 0, 0, 0);
  const startsAt = historical ? new Date(addMonths(end, -1)) : new Date();
  const evidence = { ...dodoFixture[purpose], operationId: started.metadata.callery_operation_id, startsAt: startsAt.toISOString(),
    ...(purpose === 'subscription' || historical ? { endsAt: addMonths(startsAt, 1) } : {}) };
  return retainState(statePath(stateDir, purpose, 'settled'), evidence);
}

export async function endDodoFixtureHistoricalSubscription(stateDir) {
  const historical = await readState(statePath(stateDir, 'terminal_subscription', 'settled'));
  if (!historical || Date.parse(historical.endsAt) > Date.now()) throw new Error('The synthetic historical subscription must have a paid, elapsed period.');
  return retainState(statePath(stateDir, 'terminal_subscription', 'ended'), { subscriptionId: terminal.subscriptionId, endedAt: historical.endsAt });
}

/** Simulate the provider's full return of the one existing wallet payment. */
export async function refundDodoFixtureWallet(stateDir) {
  const { paymentId } = dodoFixture.wallet_topup;
  const paid = await readState(statePath(stateDir, 'wallet_topup', 'settled'));
  if (paid?.paymentId !== paymentId) throw new Error('The synthetic wallet checkout must settle before its refund.');
  return retainState(statePath(stateDir, 'wallet_topup', 'refunded'), { paymentId, refundId: dodoFixture.walletRefundId, createdAt: new Date().toISOString() });
}

function renewalPath(stateDir, stage) {
  return statePath(stateDir, 'subscription', `renewal-${stage}`);
}

/** Introduce one ordinary provider renewal while the original monthly term is still paid. */
export async function startDodoFixtureRenewal(stateDir) {
  const file = renewalPath(stateDir, 'started');
  const existing = await readState(file);
  if (existing) return existing;
  const base = await readState(statePath(stateDir, 'subscription', 'settled'));
  const now = new Date();
  if (base?.paymentId !== dodoFixture.subscription.paymentId || !(Date.parse(base.startsAt) <= now.getTime() && now.getTime() < Date.parse(base.endsAt))
    || await readState(statePath(stateDir, 'subscription', 'cancel-at-period-end'))) {
    throw new Error('The synthetic early renewal requires an existing paid term before cancellation.');
  }
  if (await readState(statePath(stateDir, 'funding_authorization', 'checkout'))
    && !await readState(statePath(stateDir, 'funding_authorization', 'revoked'))) {
    throw new Error('Revoke the synthetic automatic authorization before starting early renewal.');
  }
  const { paymentId, amountMinor, taxMinor } = dodoFixture.renewal;
  return retainState(file, { paymentId, amountMinor, taxMinor, subscriptionId: dodoFixture.subscriptionId,
    createdAt: now.toISOString(), startsAt: base.endsAt, endsAt: addMonths(base.startsAt, 2) });
}

export async function settleDodoFixtureRenewal(stateDir) {
  const started = await readState(renewalPath(stateDir, 'started'));
  if (!started) throw new Error('The synthetic early renewal has not started.');
  return retainState(renewalPath(stateDir, 'settled'), { ...started, settledAt: new Date().toISOString() });
}

export async function refundDodoFixtureRenewal(stateDir) {
  const { paymentId, refundId } = dodoFixture.renewal;
  const settled = await readState(renewalPath(stateDir, 'settled'));
  if (settled?.paymentId !== paymentId) throw new Error('The synthetic early renewal must settle before its refund.');
  return retainState(renewalPath(stateDir, 'refunded'), { paymentId, refundId, createdAt: new Date().toISOString() });
}

/** The fixture worker must submit the exact charge before the driver can prove its settlement. */
export async function settleDodoFixtureAutomaticTopup(stateDir, ordinal) {
  const started = await readState(automaticTopupPath(stateDir, ordinal));
  if (!started) throw new Error('The synthetic automatic top-up has not been submitted.');
  return retainState(automaticTopupPath(stateDir, ordinal, true), { ...started, settledAt: new Date().toISOString() });
}

function product(purpose) {
  const recurring = purpose !== 'wallet_topup';
  const productId = purpose === 'funding_authorization' ? dodoFixture.mandateProductId : recurring ? dodoFixture.baseProductId : dodoFixture.walletProductId;
  return { ...providerIdentity, product_id: productId,
    is_recurring: recurring, credit_entitlements: [], addons: [], entitlements: [],
    price: { type: recurring ? 'recurring_price' : 'one_time_price', currency: 'USD', price: dodoFixture[purpose].amountMinor,
      tax_inclusive: false, ...(recurring ? { payment_frequency_count: 1, payment_frequency_interval: 'Month',
        subscription_period_count: 12, subscription_period_interval: 'Month' } : { pay_what_you_want: true }) } };
}

function validatesReturn(value, appOrigin) {
  const target = typeof value === 'string' && URL.parse(value);
  return target && target.protocol === 'https:' && target.origin === appOrigin && !target.username && !target.password;
}

function validateCheckout(body, appOrigin) {
  const metadata = body?.metadata, purpose = metadata?.callery_purpose;
  if (!purposes.includes(purpose) || Object.keys(metadata).length !== 2 || !/^[\w-]{1,200}$/.test(metadata.callery_operation_id ?? '')) {
    throw new Error('Unexpected synthetic Dodo checkout correlation.');
  }
  const recurring = purpose === 'subscription', mandate = purpose === 'funding_authorization', item = body.product_cart?.[0];
  const expectedAmount = purpose === 'wallet_topup' ? dodoFixture.wallet_topup.amountMinor : undefined;
  const onDemand = body.subscription_data?.on_demand;
  const methods = body.allowed_payment_method_types;
  const mandateOnly = onDemand?.mandate_only === true && Object.keys(body.subscription_data).length === 1 && Object.keys(onDemand).length === 1
    && Array.isArray(methods) && methods.length === 2 && methods[0] === 'credit' && methods[1] === 'debit';
  if (body.product_cart?.length !== 1 || item?.product_id !== product(purpose).product_id || item.quantity !== 1
    || item.amount !== expectedAmount || (recurring ? !body.customer?.email?.endsWith('@acceptance.invalid') || body.customer.customer_id !== undefined
      : body.customer?.customer_id !== dodoFixture.customerId || body.customer.email !== undefined)
    || body.billing_currency !== 'USD' || body.confirm !== false
    || (mandate ? !mandateOnly : body.subscription_data !== undefined || body.allowed_payment_method_types !== undefined)
    || body.feature_flags?.always_create_new_customer !== recurring || body.feature_flags?.allow_currency_selection !== false
    || body.feature_flags?.allow_discount_code !== false || !validatesReturn(body.return_url, appOrigin) || !validatesReturn(body.cancel_url, appOrigin)) {
    throw new Error('Unexpected synthetic Dodo checkout details.');
  }
  return { purpose: recurring && body.customer.email === terminalEmail ? 'terminal_subscription' : purpose, metadata };
}

async function submitAutomaticTopup(stateDir, body) {
  const { metadata, customer_balance_config: balance } = body ?? {};
  if (body?.product_price !== 500 || body.product_currency !== 'USD' || Object.keys(body).length !== 4
    || balance?.allow_customer_credits_purchase !== false || balance.allow_customer_credits_usage !== false || Object.keys(balance).length !== 2
    || metadata?.callery_purpose !== 'wallet_topup' || Object.keys(metadata).length !== 2 || !/^[\w-]{1,200}$/.test(metadata.callery_operation_id ?? '')) {
    throw new Error('Unexpected synthetic Dodo automatic top-up details.');
  }
  await assertAutomaticFlowOpen(stateDir);
  const mandate = await readState(statePath(stateDir, 'funding_authorization', 'settled'));
  if (!mandate) throw new Error('The synthetic Dodo authorization has not settled.');
  const first = await readState(automaticTopupPath(stateDir, 1));
  const second = await readState(automaticTopupPath(stateDir, 2));
  const operationId = metadata.callery_operation_id;
  if (operationId === mandate.operationId || operationId === first?.operationId || operationId === second?.operationId) {
    throw new Error('Unexpected duplicate synthetic Dodo automatic submission.');
  }
  if (second) throw new Error('The synthetic Dodo automatic top-up limit is two purchases.');
  if (first && !await readState(automaticTopupPath(stateDir, 1, true))) {
    throw new Error('Settle the first synthetic charge before accepting the next one.');
  }
  const ordinal = first ? 2 : 1;
  const fixture = dodoFixture.automaticTopups[ordinal - 1];
  await createState(automaticTopupPath(stateDir, ordinal), { ...fixture, operationId, authorizationId: dodoFixture.authorizationId,
    createdAt: new Date().toISOString() });
  return fixture.paymentId;
}

function refundIndex(refunded) {
  const { amountMinor, taxMinor } = refunded.paymentId === dodoFixture.renewal.paymentId ? dodoFixture.renewal : dodoFixture.wallet_topup;
  return { business_id: dodoFixture.businessId, refund_id: refunded.refundId, payment_id: refunded.paymentId,
    status: 'succeeded', is_partial: false, currency: 'USD', amount: amountMinor + taxMinor, created_at: refunded.createdAt };
}

function payment(started, evidence, purpose, refunded) {
  const historical = purpose === 'terminal_subscription', recurring = purpose === 'subscription' || historical;
  const { checkoutId, paymentId, taxMinor, amountMinor } = dodoFixture[purpose];
  const subscriptionId = historical ? terminal.subscriptionId : dodoFixture.subscriptionId;
  return { ...providerIdentity, payment_id: paymentId, customer: historical ? { customer_id: terminal.customerId } : customer, checkout_session_id: checkoutId,
    status: evidence ? 'succeeded' : 'processing', total_amount: amountMinor + taxMinor, tax: taxMinor, currency: 'USD',
    metadata: started.metadata, created_at: evidence?.startsAt ?? started.created_at,
    subscription_id: recurring ? subscriptionId : null, subscription_ids: recurring ? [subscriptionId] : [],
    charge_type: recurring ? 'new' : null, is_multi_subscription: false, includes_usage: false, is_update_payment_method: false,
    product_cart: recurring ? null : [{ product_id: dodoFixture.walletProductId, quantity: 1 }],
    ...(refunded ? { refund_status: 'full' } : {}), refunds: refunded ? [refundIndex(refunded)] : [], disputes: [],
    service_periods: recurring && evidence ? [{ subscription_id: subscriptionId, starts_at: evidence.startsAt,
      ends_at: evidence.endsAt, proration_factor: '1' }] : [] };
}

async function subscription(stateDir, evidence, purpose) {
  if (purpose === 'terminal_subscription') {
    const ended = await readState(statePath(stateDir, purpose, 'ended'));
    return { ...providerIdentity, customer: { customer_id: terminal.customerId }, subscription_id: terminal.subscriptionId,
      product_id: dodoFixture.baseProductId, status: ended ? 'cancelled' : 'active', on_demand: false, has_payment_method: true,
      cancel_at_next_billing_date: true, next_billing_date: evidence.endsAt, previous_billing_date: evidence.startsAt,
      payment_frequency_count: 1, payment_frequency_interval: 'Month', billing_mode: 'normal', quantity: 1, currency: 'USD',
      recurring_pre_tax_amount: terminal.amountMinor, addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
      metadata: { callery_operation_id: evidence.operationId, callery_purpose: 'subscription' } };
  }
  const mandate = purpose === 'funding_authorization';
  const stopped = await readState(statePath(stateDir, purpose, mandate ? 'revoked' : 'cancel-at-period-end'));
  const renewal = !mandate && await readState(renewalPath(stateDir, 'settled'));
  const refunded = renewal && await readState(renewalPath(stateDir, 'refunded'));
  const nextBillingDate = renewal && !refunded ? renewal.endsAt : evidence.endsAt ?? addMonths(evidence.startsAt, 1);
  return { ...providerIdentity, customer, subscription_id: mandate ? dodoFixture.authorizationId : dodoFixture.subscriptionId,
    product_id: mandate ? dodoFixture.mandateProductId : dodoFixture.baseProductId, status: mandate && stopped ? 'cancelled' : 'active',
    on_demand: mandate, has_payment_method: true,
    cancel_at_next_billing_date: !mandate && Boolean(stopped), next_billing_date: nextBillingDate, previous_billing_date: evidence.startsAt,
    payment_frequency_count: 1, payment_frequency_interval: 'Month', billing_mode: 'normal', quantity: 1, currency: 'USD',
    recurring_pre_tax_amount: dodoFixture[purpose].amountMinor, addons: [], meters: [], metadata: {
      callery_operation_id: evidence.operationId, callery_purpose: purpose,
    } };
}

async function readFixtureRenewal(stateDir) {
  const started = await readState(renewalPath(stateDir, 'started'));
  if (!started) return;
  const settled = await readState(renewalPath(stateDir, 'settled'));
  const refunded = settled && await readState(renewalPath(stateDir, 'refunded'));
  return { ...providerIdentity, customer, payment_id: started.paymentId, checkout_session_id: null, created_at: started.createdAt,
    status: settled ? 'succeeded' : 'processing', total_amount: started.amountMinor + started.taxMinor, tax: started.taxMinor, currency: 'USD',
    metadata: {}, subscription_id: started.subscriptionId, subscription_ids: [started.subscriptionId], charge_type: 'renewal',
    is_multi_subscription: false, includes_usage: false, is_update_payment_method: false, product_cart: null,
    ...(refunded ? { refund_status: 'full' } : {}), refunds: refunded ? [refundIndex(refunded)] : [], disputes: [],
    service_periods: settled ? [{ subscription_id: started.subscriptionId, starts_at: started.startsAt,
      ends_at: started.endsAt, proration_factor: '1' }] : [] };
}

async function readAutomaticTopup(stateDir, ordinal) {
  const started = await readState(automaticTopupPath(stateDir, ordinal));
  if (!started) return;
  const settled = await readState(automaticTopupPath(stateDir, ordinal, true));
  return { ...providerIdentity, customer, payment_id: started.paymentId, checkout_session_id: null, created_at: started.createdAt,
    status: settled ? 'succeeded' : 'processing', total_amount: started.amountMinor + started.taxMinor, tax: started.taxMinor, currency: 'USD',
    metadata: { callery_operation_id: started.operationId, callery_purpose: 'wallet_topup' }, subscription_id: started.authorizationId,
    subscription_ids: [started.authorizationId], charge_type: 'on_demand', service_periods: [], product_cart: null,
    is_multi_subscription: false, includes_usage: false, is_update_payment_method: false, refunds: [], disputes: [] };
}

function scopedHistory(url) {
  const { searchParams: query } = url, names = [...query.keys()];
  const payments = url.pathname === '/payments';
  const allowed = ['brand_id', 'customer_id', 'page_size', 'page_number', 'created_at_gte', ...(payments ? ['subscription_id', 'status'] : [])];
  const size = query.get('page_size'), page = query.get('page_number'), since = query.get('created_at_gte');
  const subscriptionId = query.get('subscription_id'), status = query.get('status'), customerId = query.get('customer_id');
  const ownedSubscriptions = customerId === terminal.customerId ? [terminal.subscriptionId] : [dodoFixture.subscriptionId, dodoFixture.authorizationId];
  if (new Set(names).size !== names.length || names.some(name => !allowed.includes(name)) || query.get('brand_id') !== dodoFixture.brandId
    || ![dodoFixture.customerId, terminal.customerId].includes(customerId) || !/^[1-9]\d{0,2}$/.test(size ?? '') || Number(size) > 100
    || !/^\d+$/.test(page ?? '') || !Number.isSafeInteger(Number(page)) || (since !== null && !Number.isFinite(Date.parse(since)))
    || (subscriptionId !== null && !ownedSubscriptions.includes(subscriptionId))
    || (status !== null && !['succeeded', 'processing'].includes(status))) return;
  return { size: Number(size), page: Number(page), since, subscriptionId, status, customerId };
}

async function fixtureHistory(stateDir, endpoint, { size, page, since, subscriptionId, status, customerId }) {
  const rows = [];
  if (endpoint === '/subscriptions') {
    for (const purpose of ['subscription', 'funding_authorization', 'terminal_subscription']) {
      const evidence = await readState(statePath(stateDir, purpose, 'settled'));
      if (!evidence) continue;
      rows.push({ ...await subscription(stateDir, evidence, purpose), created_at: evidence.startsAt });
    }
  } else {
    for (const purpose of ['subscription', 'wallet_topup', 'terminal_subscription']) {
      const evidence = await readState(statePath(stateDir, purpose, 'settled'));
      if (!evidence) continue;
      const started = await readState(statePath(stateDir, purpose, 'checkout'));
      const refunded = purpose === 'wallet_topup' && await readState(statePath(stateDir, purpose, 'refunded'));
      rows.push(payment(started, evidence, purpose, refunded));
    }
    rows.push(...(await Promise.all([1, 2].map(ordinal => readAutomaticTopup(stateDir, ordinal)))).filter(Boolean));
    const renewal = await readFixtureRenewal(stateDir);
    if (renewal) rows.push(renewal);
  }
  return rows.filter(row => row.customer.customer_id === customerId && (!since || Date.parse(row.created_at) >= Date.parse(since)) && (!subscriptionId || row.subscription_id === subscriptionId)
    && (!status || row.status === status)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(page * size, (page + 1) * size);
}

export function createDodoFixtureFetch({ stateDir, appOrigin = dodoFixture.appOrigin }, forward = globalThis.fetch) {
  if (appOrigin !== dodoFixture.appOrigin || !path.isAbsolute(stateDir) || !statSync(stateDir).isDirectory()) {
    throw new Error('Dodo acceptance transport requires the isolated application origin and state directory.');
  }
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    if (loopback.has(url.hostname) && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      const redirect = init?.redirect ?? request?.redirect;
      // A loopback response must not be allowed to redirect the fixture off host.
      return forward(input, { ...init, redirect: redirect === 'manual' ? 'manual' : 'error' });
    }
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    if (url.protocol !== 'https:' || url.origin !== testApi || url.username || url.password || url.hash || headers.get('Authorization') !== `Bearer ${dodoFixture.apiKey}`) {
      throw new Error('Network blocked by the isolated Dodo acceptance transport.');
    }
    const endpoint = url.pathname;
    const readBody = async () => JSON.parse(typeof init?.body === 'string' ? init.body : await request?.clone().text() ?? 'null');
    if (method === 'GET' && ['/refunds', '/disputes'].includes(endpoint)
      && [...url.searchParams.keys()].sort().join(',') === 'created_at_gte,created_at_lte,page_number,page_size'
      && url.searchParams.get('page_number') === '0' && url.searchParams.get('page_size') === '5'
      && Date.parse(url.searchParams.get('created_at_gte')) < Date.parse(url.searchParams.get('created_at_lte'))) {
      const refunds = endpoint === '/refunds' ? await Promise.all([
        readState(statePath(stateDir, 'wallet_topup', 'refunded')), readState(renewalPath(stateDir, 'refunded')),
      ]) : [];
      const from = Date.parse(url.searchParams.get('created_at_gte')), to = Date.parse(url.searchParams.get('created_at_lte'));
      const items = refunds.filter(row => row && from <= Date.parse(row.createdAt) && Date.parse(row.createdAt) <= to).map(refundIndex);
      return Response.json({ items });
    }
    if (method === 'POST' && endpoint === '/checkouts' && !url.search) {
      const body = await readBody();
      const { purpose, metadata } = validateCheckout(body, appOrigin);
      if (purpose === 'funding_authorization') await assertAutomaticFlowOpen(stateDir);
      const { checkoutId } = dodoFixture[purpose];
      await createState(statePath(stateDir, purpose, 'checkout'), { metadata, created_at: new Date().toISOString() });
      return Response.json({ session_id: checkoutId, checkout_url: `${hostedCheckout}/session/${checkoutId}` });
    }
    if (method === 'POST' && endpoint === `/subscriptions/${dodoFixture.authorizationId}/charge` && !url.search) {
      return Response.json({ payment_id: await submitAutomaticTopup(stateDir, await readBody()) });
    }
    if (method === 'GET' && ['/subscriptions', '/payments'].includes(endpoint)) {
      const query = scopedHistory(url);
      if (query) return Response.json({ items: await fixtureHistory(stateDir, endpoint, query) });
    }
    const mandate = endpoint === `/subscriptions/${dodoFixture.authorizationId}`;
    if ((method === 'GET' || method === 'PATCH') && (mandate || endpoint === `/subscriptions/${dodoFixture.subscriptionId}`) && !url.search) {
      const purpose = mandate ? 'funding_authorization' : 'subscription';
      const evidence = await readState(statePath(stateDir, purpose, 'settled'));
      if (!evidence) throw new Error('The synthetic Dodo subscription has not settled.');
      const file = statePath(stateDir, purpose, mandate ? 'revoked' : 'cancel-at-period-end');
      if (method === 'PATCH') {
        const body = await readBody();
        if ((mandate ? body?.status !== 'cancelled' : body?.cancel_at_next_billing_date !== true) || Object.keys(body).length !== 1) {
          throw new Error('Unexpected synthetic Dodo subscription cancellation details.');
        }
        await retainState(file, { scheduledAt: new Date().toISOString() });
      }
      return Response.json(await subscription(stateDir, evidence, purpose));
    }
    if (method === 'GET' && endpoint === `/subscriptions/${terminal.subscriptionId}` && !url.search) {
      const evidence = await readState(statePath(stateDir, 'terminal_subscription', 'settled'));
      if (evidence) return Response.json(await subscription(stateDir, evidence, 'terminal_subscription'));
    }
    if (method === 'GET' && !url.search) {
      const renewalRefund = endpoint === `/refunds/${dodoFixture.renewal.refundId}`;
      if (renewalRefund || endpoint === `/refunds/${dodoFixture.walletRefundId}`) {
        const refunded = await readState(renewalRefund ? renewalPath(stateDir, 'refunded') : statePath(stateDir, 'wallet_topup', 'refunded'));
        if (refunded) return Response.json({ ...refundIndex(refunded), brand_id: dodoFixture.brandId, customer, metadata: {} });
      }
      if (endpoint === `/payments/${dodoFixture.renewal.paymentId}`) {
        const row = await readFixtureRenewal(stateDir);
        if (row) return Response.json(row);
      }
      const ordinal = dodoFixture.automaticTopups.findIndex(item => endpoint === `/payments/${item.paymentId}`) + 1;
      if (ordinal) {
        const row = await readAutomaticTopup(stateDir, ordinal);
        if (row) return Response.json(row);
      }
      for (const purpose of cases) {
        const offer = product(purpose), { checkoutId, paymentId } = dodoFixture[purpose];
        if (endpoint === `/products/${offer.product_id}`) return Response.json(offer);
        const readingPayment = paymentId && endpoint === `/payments/${paymentId}`;
        if (endpoint !== `/checkouts/${checkoutId}` && !readingPayment) continue;
        const started = await readState(statePath(stateDir, purpose, 'checkout'));
        if (!started) break;
        const evidence = await readState(statePath(stateDir, purpose, 'settled'));
        if (readingPayment) {
          const refunded = purpose === 'wallet_topup' && await readState(statePath(stateDir, purpose, 'refunded'));
          return Response.json(payment(started, evidence, purpose, refunded));
        }
        return Response.json({ id: checkoutId, created_at: started.created_at, payment_id: evidence && paymentId ? paymentId : null,
          payment_status: evidence && paymentId ? 'succeeded' : null });
      }
    }
    throw new Error(`Unexpected synthetic Dodo request: ${method} ${endpoint}`);
  };
}

export function assertDodoFixturePreloadEnvironment(env) {
  const mongo = URL.parse(env.MONGODB_URI ?? '');
  if (env.NEXT_PUBLIC_APP_URL !== dodoFixture.appOrigin || env.NEXT_PUBLIC_ENABLE_BILLING !== 'true' || env.BILLING_NEW_CHECKOUT_PROVIDER !== 'dodo'
    || env.DODO_PAYMENTS_API_KEY !== dodoFixture.apiKey || env.DODO_PAYMENTS_BUSINESS_ID !== dodoFixture.businessId
    || env.DODO_PAYMENTS_BRAND_ID !== dodoFixture.brandId || env.DODO_PAYMENTS_LIVE_ENABLED !== 'false'
    || env.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED !== 'false' || env.STRIPE_SECRET_KEY?.trim() || mongo?.protocol !== 'mongodb:'
    || !(loopback.has(mongo.hostname) || mongo.hostname === 'mongo') || !/^\/vosift_api_[a-f0-9]{32}$/.test(mongo.pathname)) {
    throw new Error('Dodo acceptance preload requires the dedicated synthetic merchant, origin, and database.');
  }
}

if (process.env.CALLERY_DODO_FIXTURE_STATE_DIR) {
  assertDodoFixturePreloadEnvironment(process.env);
  globalThis.fetch = createDodoFixtureFetch({ stateDir: process.env.CALLERY_DODO_FIXTURE_STATE_DIR });
}
