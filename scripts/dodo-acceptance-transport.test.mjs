import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertDodoFixturePreloadEnvironment, createDodoFixtureFetch, dodoFixture, endDodoFixtureHistoricalSubscription, refundDodoFixtureRenewal, refundDodoFixtureWallet,
  settleDodoFixtureAutomaticTopup, settleDodoFixtureCheckout, settleDodoFixtureRenewal, startDodoFixtureRenewal } from './dodo-acceptance-transport.mjs';

const api = 'https://test.dodopayments.com';
const headers = { Authorization: `Bearer ${dodoFixture.apiKey}` };

function checkoutBody(purpose) {
  const recurring = purpose === 'subscription', mandate = purpose === 'funding_authorization';
  return {
    product_cart: [{ product_id: mandate ? dodoFixture.mandateProductId : recurring ? dodoFixture.baseProductId : dodoFixture.walletProductId,
      quantity: 1, ...(purpose === 'wallet_topup' ? { amount: 500 } : {}) }],
    customer: recurring ? { email: 'customer@acceptance.invalid' } : { customer_id: dodoFixture.customerId },
    billing_currency: 'USD', confirm: false,
    feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: recurring },
    return_url: `${dodoFixture.appOrigin}/settings`, cancel_url: `${dodoFixture.appOrigin}/settings`,
    metadata: { callery_operation_id: `operation_${purpose}`, callery_purpose: purpose },
    ...(mandate ? { allowed_payment_method_types: ['credit', 'debit'], subscription_data: { on_demand: { mandate_only: true } } } : {}),
  };
}

test('synthetic transport persists correlation and transitions each $10 and $5 checkout independently', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const transport = createDodoFixtureFetch({ stateDir }, async () => assert.fail('Provider responses must stay inside the fixture.'));
  const get = async endpoint => (await transport(`${api}${endpoint}`, { headers })).json();
  const start = async (purpose, body = checkoutBody(purpose)) => (await transport(`${api}/checkouts`, {
    method: 'POST', headers, body: JSON.stringify(body),
  })).json();
  assert.equal((await get(`/products/${dodoFixture.baseProductId}`)).price.price, 1000);
  assert.equal((await get(`/products/${dodoFixture.walletProductId}`)).price.pay_what_you_want, true);
  assert.deepEqual(await get('/refunds?page_size=5&page_number=0&created_at_gte=2026-07-01&created_at_lte=2026-08-01'), { items: [] });
  await assert.rejects(settleDodoFixtureCheckout(stateDir, 'subscription'), /has not started/);
  await assert.rejects(start('subscription', { ...checkoutBody('subscription'), return_url: 'https://app.getcallery.com/settings' }), /Unexpected synthetic Dodo checkout details/);
  const base = await start('subscription');
  assert.equal(base.session_id, dodoFixture.subscription.checkoutId);
  assert.equal(base.checkout_url, `https://test.checkout.dodopayments.com/session/${base.session_id}`);
  assert.equal((await get(`/checkouts/${base.session_id}`)).payment_id, null);
  assert.equal((await get(`/payments/${dodoFixture.subscription.paymentId}`)).status, 'processing');
  await assert.rejects(start('subscription'), { code: 'EEXIST' });
  const [paid, replay] = await Promise.all([settleDodoFixtureCheckout(stateDir, 'subscription'), settleDodoFixtureCheckout(stateDir, 'subscription')]);
  assert.deepEqual(paid, replay);
  const session = await get(`/checkouts/${base.session_id}`);
  const payment = await get(`/payments/${session.payment_id}`);
  assert.equal(payment.status, 'succeeded');
  assert.equal(payment.total_amount - payment.tax, 1000);
  assert.equal(payment.charge_type, 'new');
  assert.equal(payment.checkout_session_id, base.session_id);
  assert.equal(payment.metadata.callery_operation_id, 'operation_subscription');
  assert.deepEqual(payment.service_periods[0], { subscription_id: dodoFixture.subscriptionId, starts_at: paid.startsAt, ends_at: paid.endsAt, proration_factor: '1' });
  assert.equal((await get(`/subscriptions/${dodoFixture.subscriptionId}`)).next_billing_date, paid.endsAt);
  const badWallet = checkoutBody('wallet_topup');
  badWallet.product_cart[0].amount = 1000;
  await assert.rejects(start('wallet_topup', badWallet), /Unexpected synthetic Dodo checkout details/);
  const wallet = await start('wallet_topup');
  assert.equal((await get(`/checkouts/${wallet.session_id}`)).payment_id, null);
  const credit = await settleDodoFixtureCheckout(stateDir, 'wallet_topup');
  const paidCredit = await get(`/payments/${credit.paymentId}`);
  assert.equal(paidCredit.total_amount - paidCredit.tax, 500);
  assert.equal(paidCredit.customer.customer_id, payment.customer.customer_id);
  assert.deepEqual(paidCredit.product_cart, [{ product_id: dodoFixture.walletProductId, quantity: 1 }]);
  assert.deepEqual(paidCredit.service_periods, []);
});

test('historical checkout and cancellation keep the two paid fixture customers separate', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const native = createDodoFixtureFetch({ stateDir }, () => assert.fail('The historical fixture must stay offline.'));
  const get = async endpoint => (await native(`${api}${endpoint}`, { headers })).json();
  const start = async body => (await native(`${api}/checkouts`, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const history = customerId => `/payments?${new URLSearchParams({ customer_id: customerId, brand_id: dodoFixture.brandId, page_size: '10', page_number: '0' })}`;
  await start(checkoutBody('subscription'));
  await settleDodoFixtureCheckout(stateDir, 'subscription');
  const active = await get(`/subscriptions/${dodoFixture.subscriptionId}`);
  const fixture = dodoFixture.terminal_subscription;
  const request = checkoutBody('subscription');
  request.customer.email = 'other@acceptance.invalid';
  request.metadata.callery_operation_id = 'terminal_operation';
  assert.equal((await start(request)).session_id, fixture.checkoutId);
  await assert.rejects(endDodoFixtureHistoricalSubscription(stateDir), /must have a paid, elapsed period/);
  const paid = await settleDodoFixtureCheckout(stateDir, 'terminal_subscription');
  assert.ok(Date.parse(paid.startsAt) < Date.parse(paid.endsAt) && Date.parse(paid.endsAt) <= Date.now());
  assert.equal((await get(`/checkouts/${fixture.checkoutId}`)).payment_id, fixture.paymentId);
  const payment = await get(`/payments/${fixture.paymentId}`);
  assert.equal(payment.customer.customer_id, fixture.customerId);
  assert.equal(payment.metadata.callery_operation_id, request.metadata.callery_operation_id);
  assert.deepEqual(payment.service_periods, [{ subscription_id: fixture.subscriptionId,
    starts_at: paid.startsAt, ends_at: paid.endsAt, proration_factor: '1' }]);
  const scheduled = await get(`/subscriptions/${fixture.subscriptionId}`);
  assert.equal(scheduled.status, 'active');
  assert.equal(scheduled.cancel_at_next_billing_date, true);
  assert.deepEqual(await endDodoFixtureHistoricalSubscription(stateDir), { subscriptionId: fixture.subscriptionId, endedAt: paid.endsAt });
  assert.deepEqual(await get(`/subscriptions/${fixture.subscriptionId}`), { ...scheduled, status: 'cancelled' });
  assert.deepEqual(await get(`/subscriptions/${dodoFixture.subscriptionId}`), active);
  assert.deepEqual((await get(history(fixture.customerId))).items.map(row => row.payment_id), [fixture.paymentId]);
  assert.deepEqual((await get(history(dodoFixture.customerId))).items.map(row => row.payment_id), [dodoFixture.subscription.paymentId]);
  await assert.rejects(get(`${history(fixture.customerId)}&subscription_id=${dodoFixture.subscriptionId}`), /Unexpected synthetic Dodo request/);
});

test('the settled synthetic wallet gets one native full USD refund linked to its original payment', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const forward = async () => assert.fail('Provider responses must stay inside the fixture.');
  const transport = createDodoFixtureFetch({ stateDir }, forward);
  const get = async endpoint => (await transport(`${api}${endpoint}`, { headers })).json();
  const start = purpose => transport(`${api}/checkouts`, { method: 'POST', headers, body: JSON.stringify(checkoutBody(purpose)) });
  const paymentEndpoint = `/payments/${dodoFixture.wallet_topup.paymentId}`;
  const refundEndpoint = `/refunds/${dodoFixture.walletRefundId}`;
  await assert.rejects(refundDodoFixtureWallet(stateDir), /must settle before its refund/);
  await assert.rejects(get(refundEndpoint), /Unexpected synthetic Dodo request/);
  await start('subscription');
  const base = await settleDodoFixtureCheckout(stateDir, 'subscription');
  await start('wallet_topup');
  await assert.rejects(refundDodoFixtureWallet(stateDir), /must settle before its refund/);
  const original = await settleDodoFixtureCheckout(stateDir, 'wallet_topup');
  const before = await get(paymentEndpoint);
  assert.deepEqual(before.refunds, []);
  const [refund, replay] = await Promise.all([refundDodoFixtureWallet(stateDir), refundDodoFixtureWallet(stateDir)]);
  assert.deepEqual(refund, replay);
  assert.equal(refund.paymentId, original.paymentId);
  assert.equal(refund.refundId, dodoFixture.walletRefundId);
  const index = { business_id: dodoFixture.businessId, payment_id: original.paymentId, refund_id: refund.refundId,
    status: 'succeeded', is_partial: false, amount: 550, currency: 'USD', created_at: refund.createdAt };
  assert.deepEqual(await get(refundEndpoint), { ...index, brand_id: dodoFixture.brandId, customer: { customer_id: dodoFixture.customerId }, metadata: {} });
  assert.deepEqual(await get(paymentEndpoint), { ...before, refund_status: 'full', refunds: [index] });
  assert.deepEqual((await get(`/payments/${base.paymentId}`)).refunds, []);
  const dateWindow = (from, to) => `?${new URLSearchParams({ page_number: '0', page_size: '5',
    created_at_gte: new Date(from).toISOString(), created_at_lte: new Date(to).toISOString() })}`;
  const created = Date.parse(refund.createdAt), inside = dateWindow(created - 1000, created);
  assert.deepEqual(await get(`/refunds${inside}`), { items: [index] });
  assert.deepEqual(await get(`/refunds${dateWindow(created + 1, created + 1000)}`), { items: [] });
  assert.deepEqual(await get(`/disputes${inside}`), { items: [] });
  const reloaded = createDodoFixtureFetch({ stateDir }, forward);
  assert.deepEqual(await (await reloaded(`${api}${refundEndpoint}`, { headers })).json(), await get(refundEndpoint));
});

test('the exact period-end cancellation request persists without changing the paid interval or payment', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const forward = async () => assert.fail('Provider responses must stay inside the fixture.');
  const transport = createDodoFixtureFetch({ stateDir }, forward);
  const endpoint = `${api}/subscriptions/${dodoFixture.subscriptionId}`;
  const patch = (body, target = endpoint, send = transport) => send(new Request(target, { method: 'PATCH', headers, body: JSON.stringify(body) }));
  const get = async url => (await transport(url, { headers })).json();
  const scheduling = { cancel_at_next_billing_date: true };
  await assert.rejects(patch(scheduling), /subscription has not settled/);
  await transport(`${api}/checkouts`, { method: 'POST', headers, body: JSON.stringify(checkoutBody('subscription')) });
  const paid = await settleDodoFixtureCheckout(stateDir, 'subscription');
  const before = await get(endpoint), original = await get(`${api}/payments/${paid.paymentId}`);
  assert.equal(before.cancel_at_next_billing_date, false);
  assert.equal(before.previous_billing_date, paid.startsAt);
  assert.equal(before.next_billing_date, paid.endsAt);
  await assert.rejects(patch({ status: 'cancelled' }), /cancellation details/);
  await assert.rejects(patch({ cancel_at_next_billing_date: false }), /cancellation details/);
  await assert.rejects(patch({ ...scheduling, status: 'cancelled' }), /cancellation details/);
  await assert.rejects(patch(scheduling, `${api}/subscriptions/unowned_subscription`), /Unexpected synthetic Dodo request/);
  assert.deepEqual(await get(endpoint), before);
  const result = { ...before, cancel_at_next_billing_date: true };
  const [scheduled, replay] = await Promise.all([patch(scheduling), patch(scheduling)]);
  assert.deepEqual(await scheduled.json(), result);
  assert.deepEqual(await replay.json(), result);
  assert.equal(result.status, 'active');
  const reloaded = createDodoFixtureFetch({ stateDir }, forward);
  assert.deepEqual(await (await reloaded(endpoint, { headers })).json(), result);
  assert.deepEqual(await (await patch(scheduling, endpoint, reloaded)).json(), result);
  assert.deepEqual(await get(`${api}/payments/${paid.paymentId}`), original);
  await assert.rejects(startDodoFixtureRenewal(stateDir), /requires an existing paid term before cancellation/);
});

test('a mandate authorizes the existing fixture without money, then exposes only two independently settled USD 5 automatic charges', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const forward = async () => assert.fail('Provider requests must stay inside the fixture.');
  const transport = createDodoFixtureFetch({ stateDir }, forward);
  const get = async (endpoint, send = transport) => (await send(`${api}${endpoint}`, { headers })).json();
  const send = async (endpoint, method, body) => (await transport(`${api}${endpoint}`, { method, headers, body: JSON.stringify(body) })).json();
  const start = (purpose, body = checkoutBody(purpose)) => send('/checkouts', 'POST', body);
  const authEndpoint = `/subscriptions/${dodoFixture.authorizationId}`;
  const firstId = dodoFixture.automaticTopups[0].paymentId, secondId = dodoFixture.automaticTopups[1].paymentId;
  const query = extras => new URLSearchParams({ page_size: '10', page_number: '0', brand_id: dodoFixture.brandId, customer_id: dodoFixture.customerId, ...extras });
  const payments = extras => get(`/payments?${query({ subscription_id: dodoFixture.authorizationId, ...extras })}`);
  const charge = operationId => ({ product_price: 500, product_currency: 'USD',
    customer_balance_config: { allow_customer_credits_purchase: false, allow_customer_credits_usage: false },
    metadata: { callery_purpose: 'wallet_topup', callery_operation_id: operationId } });
  const submit = (id, body = charge(id), endpoint = `${authEndpoint}/charge`) => send(endpoint, 'POST', body);

  await assert.rejects(start('funding_authorization'), /requires the paid subscription and returned wallet purchase/);
  assert.deepEqual(await get(`/subscriptions?${query()}`), { items: [] });
  await assert.rejects(settleDodoFixtureAutomaticTopup(stateDir, 1), /has not been submitted/);
  await assert.rejects(settleDodoFixtureAutomaticTopup(stateDir, 3), /first two/);
  const product = await get(`/products/${dodoFixture.mandateProductId}`);
  assert.equal(product.is_recurring, true);
  assert.equal(product.price.price, 0);
  await start('subscription');
  const base = await settleDodoFixtureCheckout(stateDir, 'subscription');
  await start('wallet_topup');
  await settleDodoFixtureCheckout(stateDir, 'wallet_topup');
  await assert.rejects(start('funding_authorization'), /returned wallet purchase/);
  await refundDodoFixtureWallet(stateDir);
  for (const override of [
    { subscription_data: { on_demand: { mandate_only: false } } },
    { allowed_payment_method_types: ['credit'] },
    { product_cart: [{ product_id: dodoFixture.mandateProductId, quantity: 1, amount: 0 }] },
    { customer: { customer_id: 'other-fixture-customer' } },
  ]) await assert.rejects(start('funding_authorization', { ...checkoutBody('funding_authorization'), ...override }), /Unexpected synthetic Dodo checkout details/);
  const mandate = await start('funding_authorization');
  assert.equal(mandate.session_id, dodoFixture.funding_authorization.checkoutId);
  await assert.rejects(startDodoFixtureRenewal(stateDir), /Revoke the synthetic automatic authorization/);
  const checkoutEndpoint = `/checkouts/${mandate.session_id}`;
  const pendingMandate = await get(checkoutEndpoint);
  assert.equal(pendingMandate.payment_id, null);
  assert.equal(pendingMandate.payment_status, null);
  await assert.rejects(get(authEndpoint), /subscription has not settled/);
  await assert.rejects(submit('unsettled-authorization'), /authorization has not settled/);
  const future = new Date(Date.parse(base.startsAt) + 86_400_000).toISOString();
  assert.deepEqual(await get(`/subscriptions?${query({ created_at_gte: future })}`), { items: [] });
  assert.equal((await get(`/subscriptions?${query()}`)).items.some(item => item.on_demand), false);
  const [authorization, replay] = await Promise.all([settleDodoFixtureCheckout(stateDir, 'funding_authorization'),
    settleDodoFixtureCheckout(stateDir, 'funding_authorization')]);
  assert.deepEqual(authorization, replay);
  assert.equal(authorization.authorizationId, dodoFixture.authorizationId);
  assert.equal(authorization.operationId, 'operation_funding_authorization');
  assert.deepEqual(await get(checkoutEndpoint), pendingMandate);
  const native = await get(authEndpoint);
  assert.equal(native.status, 'active');
  assert.equal(native.on_demand, true);
  assert.equal(native.has_payment_method, true);
  assert.equal(native.recurring_pre_tax_amount, 0);
  assert.deepEqual(native.metadata, { callery_operation_id: authorization.operationId, callery_purpose: 'funding_authorization' });
  assert.ok((await get(`/subscriptions?${query()}`)).items.some(item => item.on_demand && item.subscription_id === authorization.authorizationId));
  assert.deepEqual(await payments(), { items: [] });
  await assert.rejects(get('/payments/undefined'), /Unexpected synthetic Dodo request/);
  await assert.rejects(get(`/payments?${query({ customer_id: 'other-customer' })}`), /Unexpected synthetic Dodo request/);
  await assert.rejects(get(`/subscriptions?${query({ brand_id: 'other-brand' })}`), /Unexpected synthetic Dodo request/);
  await assert.rejects(submit('wrong-subscription', charge('wrong-subscription'), `/subscriptions/${dodoFixture.subscriptionId}/charge`), /Unexpected synthetic Dodo request/);
  await assert.rejects(submit('wrong-value', { ...charge('wrong-value'), product_price: 550 }), /automatic top-up details/);
  await assert.rejects(submit('wallet-credit', { ...charge('wallet-credit'), customer_balance_config: {
    allow_customer_credits_usage: true, allow_customer_credits_purchase: false,
  } }), /automatic top-up details/);

  const duplicate = await Promise.allSettled([submit('operation_auto_first'), submit('operation_auto_first')]);
  const [sent] = duplicate.filter(result => result.status === 'fulfilled');
  assert.equal(duplicate.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(sent.value, { payment_id: firstId });
  assert.match(String(duplicate.find(result => result.status === 'rejected').reason), /EEXIST|duplicate synthetic Dodo/);
  const firstPending = await get(`/payments/${firstId}`);
  assert.equal(firstPending.status, 'processing');
  assert.equal(firstPending.charge_type, 'on_demand');
  assert.equal(firstPending.checkout_session_id, null);
  assert.equal(firstPending.subscription_id, authorization.authorizationId);
  assert.deepEqual(firstPending.metadata, { callery_operation_id: 'operation_auto_first', callery_purpose: 'wallet_topup' });
  assert.deepEqual(firstPending.service_periods, []);
  assert.deepEqual((await payments({ status: 'processing' })).items, [firstPending]);
  assert.deepEqual(await payments({ status: 'succeeded' }), { items: [] });
  await assert.rejects(submit('operation_auto_second'), /Settle the first synthetic charge/);
  await assert.rejects(settleDodoFixtureAutomaticTopup(stateDir, 2), /has not been submitted/);
  const [first, firstReplay] = await Promise.all([settleDodoFixtureAutomaticTopup(stateDir, 1), settleDodoFixtureAutomaticTopup(stateDir, 1)]);
  assert.deepEqual(first, firstReplay);
  assert.equal(first.paymentId, firstId);
  assert.equal(first.createdAt, firstPending.created_at);
  assert.equal(first.amountMinor, 500);
  assert.equal(first.taxMinor, 50);
  assert.deepEqual(await get(`/payments/${firstId}`), { ...firstPending, status: 'succeeded' });
  assert.deepEqual(await submit('operation_auto_second'), { payment_id: secondId });
  const secondPending = await get(`/payments/${secondId}`);
  assert.equal(secondPending.status, 'processing');
  assert.equal(secondPending.total_amount, 550);
  assert.equal(secondPending.tax, 50);
  const second = await settleDodoFixtureAutomaticTopup(stateDir, 2);
  assert.equal(second.authorizationId, first.authorizationId);
  assert.equal(second.paymentId, secondId);
  assert.ok(Date.parse(first.settledAt) <= Date.parse(second.createdAt));
  await assert.rejects(submit('operation_auto_third'), /limit is two/);
  assert.deepEqual(new Set((await payments({ status: 'succeeded' })).items.map(item => item.payment_id)), new Set([firstId, secondId]));
  assert.deepEqual((await payments({ page_size: '1', page_number: '2' })).items, []);
  await assert.rejects(send(authEndpoint, 'PATCH', { cancel_at_next_billing_date: true }), /subscription cancellation details/);
  assert.deepEqual(await send(authEndpoint, 'PATCH', { status: 'cancelled' }), { ...native, status: 'cancelled' });
  const reloaded = createDodoFixtureFetch({ stateDir }, forward);
  assert.deepEqual(await get(authEndpoint, reloaded), { ...native, status: 'cancelled' });
  assert.equal((await get(`/payments/${secondId}`, reloaded)).status, 'succeeded');
  assert.equal((await get(`/subscriptions/${dodoFixture.subscriptionId}`, reloaded)).next_billing_date, base.endsAt);
  assert.equal((await get(`/subscriptions/${dodoFixture.subscriptionId}`, reloaded)).cancel_at_next_billing_date, false);
  await assert.rejects(submit('after-revocation'), /before cancellation/);
  assert.equal((await startDodoFixtureRenewal(stateDir)).startsAt, base.endsAt);
});

test('an ordinary early renewal exposes pending, paid and fully refunded evidence without changing the base payment', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const forward = async () => assert.fail('Provider requests must stay inside the fixture.');
  const transport = createDodoFixtureFetch({ stateDir }, forward);
  const get = async (endpoint, send = transport) => (await send(`${api}${endpoint}`, { headers })).json();
  const { paymentId, refundId } = dodoFixture.renewal;
  const paymentEndpoint = `/payments/${paymentId}`, refundEndpoint = `/refunds/${refundId}`;
  const subscriptionEndpoint = `/subscriptions/${dodoFixture.subscriptionId}`;
  const history = (status, extras = {}) => get(`/payments?${new URLSearchParams({ brand_id: dodoFixture.brandId, customer_id: dodoFixture.customerId,
    subscription_id: dodoFixture.subscriptionId, page_number: '0', page_size: '5', status, ...extras })}`);
  const sorted = items => items.toSorted((left, right) => left.payment_id.localeCompare(right.payment_id));

  await assert.rejects(startDodoFixtureRenewal(stateDir), /requires an existing paid term/);
  await assert.rejects(settleDodoFixtureRenewal(stateDir), /has not started/);
  await assert.rejects(get(paymentEndpoint), /Unexpected synthetic Dodo request/);
  await transport(`${api}/checkouts`, { method: 'POST', headers, body: JSON.stringify(checkoutBody('subscription')) });
  const base = await settleDodoFixtureCheckout(stateDir, 'subscription');
  const basePayment = await get(`/payments/${base.paymentId}`), contract = await get(subscriptionEndpoint);
  const [early, replay] = await Promise.all([startDodoFixtureRenewal(stateDir), startDodoFixtureRenewal(stateDir)]);
  assert.deepEqual(early, replay);
  assert.equal(early.paymentId, paymentId);
  assert.equal(early.subscriptionId, dodoFixture.subscriptionId);
  assert.equal(early.startsAt, base.endsAt);
  assert.ok(Date.parse(early.createdAt) < Date.parse(early.startsAt));
  const original = new Date(base.startsAt);
  const endMonth = new Date(Date.UTC(original.getUTCFullYear(), original.getUTCMonth() + 3, 0));
  endMonth.setUTCDate(Math.min(original.getUTCDate(), endMonth.getUTCDate()));
  endMonth.setUTCHours(original.getUTCHours(), original.getUTCMinutes(), original.getUTCSeconds(), original.getUTCMilliseconds());
  assert.equal(early.endsAt, endMonth.toISOString());
  const pending = await get(paymentEndpoint);
  assert.equal(pending.status, 'processing');
  assert.equal(pending.charge_type, 'renewal');
  assert.equal(pending.checkout_session_id, null);
  assert.equal(pending.created_at, early.createdAt);
  assert.deepEqual(pending.metadata, {});
  assert.deepEqual(pending.service_periods, []);
  assert.deepEqual(await history('processing'), { items: [pending] });
  assert.deepEqual(await history('succeeded'), { items: [basePayment] });
  assert.deepEqual(await get(subscriptionEndpoint), contract);
  await assert.rejects(refundDodoFixtureRenewal(stateDir), /must settle before its refund/);
  await assert.rejects(get(refundEndpoint), /Unexpected synthetic Dodo request/);

  const [settled, settledReplay] = await Promise.all([settleDodoFixtureRenewal(stateDir), settleDodoFixtureRenewal(stateDir)]);
  assert.deepEqual(settled, settledReplay);
  assert.deepEqual(settled, { ...early, settledAt: settled.settledAt });
  assert.ok(Date.parse(settled.settledAt) >= Date.parse(early.createdAt));
  const reloaded = createDodoFixtureFetch({ stateDir }, forward);
  const paid = await get(paymentEndpoint, reloaded);
  assert.deepEqual(paid, { ...pending, status: 'succeeded', service_periods: [{ subscription_id: dodoFixture.subscriptionId,
    starts_at: early.startsAt, ends_at: early.endsAt, proration_factor: '1' }] });
  assert.equal(paid.total_amount, 1100);
  assert.equal(paid.tax, 100);
  assert.equal(paid.currency, 'USD');
  assert.deepEqual(paid.customer, { customer_id: dodoFixture.customerId });
  assert.deepEqual(await history('processing'), { items: [] });
  assert.deepEqual(sorted((await history('succeeded')).items), sorted([paid, basePayment]));
  assert.deepEqual(await history('succeeded', { subscription_id: dodoFixture.authorizationId }), { items: [] });
  assert.deepEqual(await get(subscriptionEndpoint), { ...contract, next_billing_date: early.endsAt });

  const [refund, refundReplay] = await Promise.all([refundDodoFixtureRenewal(stateDir), refundDodoFixtureRenewal(stateDir)]);
  assert.deepEqual(refund, refundReplay);
  assert.deepEqual(refund, { paymentId, refundId, createdAt: refund.createdAt });
  const reversal = { business_id: dodoFixture.businessId, payment_id: paymentId, refund_id: refundId,
    status: 'succeeded', is_partial: false, amount: 1100, currency: 'USD', created_at: refund.createdAt };
  assert.deepEqual(await get(refundEndpoint, reloaded), { ...reversal, brand_id: dodoFixture.brandId, customer: paid.customer, metadata: {} });
  const refunded = { ...paid, refund_status: 'full', refunds: [reversal] };
  assert.deepEqual(await get(paymentEndpoint, reloaded), refunded);
  assert.deepEqual(sorted((await history('succeeded')).items), sorted([refunded, basePayment]));
  assert.deepEqual(await get(`/payments/${base.paymentId}`, reloaded), basePayment);
  assert.deepEqual(await get(subscriptionEndpoint, reloaded), contract);
  const refundHistory = (from, to) => get(`/refunds?${new URLSearchParams({ created_at_gte: new Date(from).toISOString(),
    created_at_lte: new Date(to).toISOString(), page_number: '0', page_size: '5' })}`);
  const created = Date.parse(refund.createdAt);
  assert.deepEqual(await refundHistory(created - 1000, created), { items: [reversal] });
  assert.deepEqual(await refundHistory(created + 1, created + 1000), { items: [] });
  assert.deepEqual(await startDodoFixtureRenewal(stateDir), early);
  assert.deepEqual(await settleDodoFixtureRenewal(stateDir), settled);
});

test('only loopback is forwarded and unknown, authenticated, and live requests fail closed', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'callery-dodo-transport-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const seen = [];
  const transport = createDodoFixtureFetch({ stateDir }, async (input, init) => {
    seen.push([String(input), init]);
    return Response.json({ ok: true });
  });
  assert.deepEqual(await (await transport('http://127.0.0.1:9029/api/health', { method: 'GET' })).json(), { ok: true });
  assert.deepEqual(seen, [['http://127.0.0.1:9029/api/health', { method: 'GET', redirect: 'error' }]]);
  await assert.rejects(transport(`${api}/products/unknown`, { headers }), /Unexpected synthetic Dodo request/);
  await assert.rejects(transport(`${api}/refunds`, { headers, method: 'POST' }), /Unexpected synthetic Dodo request/);
  await assert.rejects(transport(`${api}/products/${dodoFixture.baseProductId}`), /Network blocked/);
  await assert.rejects(transport('https://checkout.dodopayments.com/session/real', { headers }), /Network blocked/);
  await assert.rejects(transport('https://live.dodopayments.com/checkouts', { headers }), /Network blocked/);
  await assert.rejects(transport('https://127.0.0.1@example.test/', { headers }), /Network blocked/);
  assert.equal(seen.length, 1);
});

test('preload requires the exact synthetic app, merchant, and database', () => {
  const environment = {
    NEXT_PUBLIC_APP_URL: dodoFixture.appOrigin, NEXT_PUBLIC_ENABLE_BILLING: 'true', BILLING_NEW_CHECKOUT_PROVIDER: 'dodo',
    DODO_PAYMENTS_API_KEY: dodoFixture.apiKey, DODO_PAYMENTS_BUSINESS_ID: dodoFixture.businessId,
    DODO_PAYMENTS_BRAND_ID: dodoFixture.brandId, DODO_PAYMENTS_LIVE_ENABLED: 'false', DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'false',
    MONGODB_URI: `mongodb://mongo:27017/vosift_api_${'0'.repeat(32)}`,
  };
  assert.doesNotThrow(() => assertDodoFixturePreloadEnvironment(environment));
  for (const override of [{ MONGODB_URI: 'mongodb://127.0.0.1:27017/shared' }, { NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' },
    { DODO_PAYMENTS_API_KEY: 'different' }, { DODO_PAYMENTS_LIVE_ENABLED: 'true' }, { STRIPE_SECRET_KEY: 'different' }]) {
    assert.throws(() => assertDodoFixturePreloadEnvironment({ ...environment, ...override }), /dedicated synthetic/);
  }
});
