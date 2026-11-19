import assert from 'node:assert/strict';
import path from 'node:path';
import { createDodoFixtureFetch, dodoFixture, settleDodoFixtureAutomaticTopup, settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';

const blockMicros = 5_000_000;
const topupPath = '/api/billing/usage-topup';
const settingsPath = '/api/billing/settings';
const limits = { enabled: true, thresholdMinor: 0, amountMinor: 500, dailyCapMinor: 1000, monthlyCapMinor: 1000,
  coverRequestedUsage: false, coverStorageUploads: false };

/** Exercise two consented, separately verified $5 collections in the existing isolated app. */
export async function assertAutomaticDodoBilling({ db, request, subject, token, stateDir, spendWalletBlock }) {
  const { CRON_SECRET: cron, DODO_PAYMENTS_WEBHOOK_KEY: webhookKey } = process.env;
  const { apiKey, appOrigin, businessId: merchantAccount, brandId, customerId, authorizationId } = dodoFixture;
  assert.match(db.databaseName, /^vosift_api_[a-f0-9]{32}$/);
  assert.ok(stateDir && path.isAbsolute(stateDir) && cron && webhookKey && process.env.DODO_PAYMENTS_API_KEY === apiKey
    && process.env.NEXT_PUBLIC_APP_URL === appOrigin && typeof spendWalletBlock === 'function', 'Use the isolated automatic top-up fixture.');
  const scope = { provider: 'dodo', merchantAccount, environment: 'test' };
  const ownedAuthorization = { ...scope, kind: 'authorization', id: authorizationId };
  const users = db.collection('users'), inbox = db.collection('billing_provider_event_inbox');
  const owner = () => users.findOne({ authSubject: subject });
  const status = async () => {
    const response = await request('/api/billing/status', undefined, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const wallet = async (fundedMicros, spentMicros) => {
    const { autoTopup, ...balance } = (await status()).prepaid;
    assert.deepEqual(balance, { fundedMicros, spentMicros, reservedMicros: 0, availableMicros: fundedMicros - spentMicros });
    return autoTopup;
  };
  const patch = async (endpoint, body, expected = 200) => {
    const response = await request(endpoint, body, token, { method: 'PATCH' });
    assert.equal(response.status, expected, `Unexpected response saving ${endpoint}.`);
    return response.json();
  };
  const fixtureFetch = createDodoFixtureFetch({ stateDir }, () => assert.fail('Automatic top-up fixtures must stay offline.'));
  const readProvider = async (endpoint, query) => {
    const url = new URL(endpoint, 'https://test.dodopayments.com');
    if (query) url.search = new URLSearchParams(query).toString();
    return (await fixtureFetch(url, { headers: { Authorization: `Bearer ${apiKey}` } })).json();
  };
  const attempts = async expected => {
    const { items } = await readProvider('/payments', { customer_id: customerId, brand_id: brandId, subscription_id: authorizationId,
      page_size: '10', page_number: '0' });
    assert.deepEqual(items.map(item => item.payment_id).sort(), expected.slice().sort(), 'The provider fixture must record exactly one request per confirmation.');
  };

  const initial = await owner();
  assert.deepEqual(initial.localBilling.customer, { ...scope, kind: 'customer', id: customerId });
  assert.equal(initial.billingSettings.allowOverage, false);
  assert.equal((await wallet(0, 0)).enabled, false);
  const contractId = initial.localBilling.contractId;
  const gate = { _id: initial._id, authSubject: subject, 'localBilling.contractId': contractId, 'localBilling.customer': initial.localBilling.customer };
  const runWorker = async ({ advanceSchedule = false, checkOwner = false } = {}) => {
    if (advanceSchedule) {
      const current = await owner();
      const { revision, checkedAt } = current.localAutomaticTopup;
      if (checkedAt) {
        // Advance this disposable account's worker schedule without changing consent, caps or balances.
        const changed = await users.updateOne({ ...gate, 'localAutomaticTopup.revision': revision, 'localAutomaticTopup.checkedAt': checkedAt },
          { $unset: { 'localAutomaticTopup.checkedAt': '' } });
        assert.equal(changed.modifiedCount, 1, 'The fixture check must advance only its exact selected account.');
      }
    }
    const response = await request('/api/cron/process-usage', undefined, cron);
    assert.equal(response.status, 200, 'The isolated automatic top-up worker must succeed.');
    const result = await response.json();
    assert.equal(result.stripeReconciliation, 'unconfigured');
    assert.equal(result.automaticTopups.failed, 0);
    assert.equal(result.provider.events.retried, 0);
    assert.equal(result.provider.events.review, 0);
    if (checkOwner) assert.equal(result.automaticTopups.checked, 1, 'The automatic worker must inspect the capped or revoked account.');
  };

  const deliver = async (type, id, data, ref) => {
    const eventId = `acceptance_${id}`;
    const { send } = dodoFixtureWebhook(request, eventId, type, data);
    const query = { 'event.eventId': eventId, 'event.provider': scope.provider,
      'event.merchantAccount': merchantAccount, 'event.environment': scope.environment };
    const replay = async () => {
      const replies = await Promise.all([send(), send()]);
      assert.deepEqual(replies.map(reply => reply.status), [204, 204]);
      assert.equal(await inbox.countDocuments(query), 1, 'A signed fixture delivery must be journaled once.');
    };
    await replay();
    const saved = await inbox.findOne(query);
    assert.equal(saved.status, 'pending');
    assert.deepEqual(saved.event.resource, ref);
    return { replay, processed: async () => assert.equal((await inbox.findOne(query))?.status, 'processed') };
  };

  assert.equal((await patch(topupPath, limits, 409)).code, 'unsupported', 'Automatic consent requires explicit paid overage opt-in.');
  assert.equal((await owner()).localAutomaticTopup, undefined);
  assert.equal((await patch(settingsPath, { allowOverage: true })).allowOverage, true);
  assert.equal((await status()).capabilities.automaticTopUps, true);
  const enrollment = await patch(topupPath, limits);
  assert.deepEqual(await patch(topupPath, limits), enrollment, 'Repeated consent must reopen the same unpaid authorization.');
  assert.equal(enrollment.url, `https://test.checkout.dodopayments.com/session/${dodoFixture.funding_authorization.checkoutId}`);
  assert.deepEqual(enrollment.autoTopup, { ...limits, authorization: 'pending', paymentPending: false });
  await runWorker();
  assert.equal((await wallet(0, 0)).authorization, 'pending');
  await attempts([]);

  const mandate = await settleDodoFixtureCheckout(stateDir, 'funding_authorization');
  assert.equal(mandate.operationId, enrollment.operationId);
  assert.equal(mandate.authorizationId, authorizationId);
  const authorization = await deliver('subscription.active', authorizationId, { subscription_id: authorizationId, on_demand: true }, ownedAuthorization);
  assert.equal((await wallet(0, 0)).authorization, 'pending');
  await runWorker();
  await authorization.processed();
  assert.equal((await wallet(0, 0)).authorization, 'ready');
  const enrolled = await owner();
  assert.deepEqual(enrolled.localAutomaticTopup.authorization, ownedAuthorization);
  assert.equal(enrolled.localAutomaticTopup.authorizedEnrollmentId, enrollment.operationId);

  const payments = [], operations = new Set();
  for (const block of [1, 2]) {
    const priorMicros = (block - 1) * blockMicros;
    const paidMicros = block * blockMicros;
    await runWorker({ advanceSchedule: true, checkOwner: true });
    const pending = (await owner()).localAutomaticTopup.charge;
    assert.ok(pending, 'A zero balance with remaining consented limits must start a charge.');
    assert.deepEqual(pending.authorization, ownedAuthorization);
    assert.deepEqual(pending.customer, enrolled.localBilling.customer);
    assert.equal(pending.amountMinor, 500);
    assert.equal(pending.submission, 'started');
    assert.equal(operations.has(pending.operationId), false);
    operations.add(pending.operationId);
    const paymentId = pending.payment.id;
    const payment = { ...scope, kind: 'payment', id: paymentId };
    assert.deepEqual(pending.payment, payment);
    assert.equal(payments.includes(paymentId), false);
    payments.push(paymentId);

    const processing = await deliver('payment.processing', `${paymentId}_processing`, { payment_id: paymentId }, payment);
    await runWorker();
    await processing.processed();
    assert.equal((await wallet(priorMicros, priorMicros)).paymentPending, true, 'An in-flight collection cannot fund usage.');
    assert.equal((await owner()).localAutomaticTopup.charge.operationId, pending.operationId);
    await attempts(payments);

    const captured = await settleDodoFixtureAutomaticTopup(stateDir, block);
    assert.equal(captured.operationId, pending.operationId);
    assert.equal(captured.paymentId, paymentId);
    assert.equal(captured.amountMinor, 500);
    const verified = await deliver('payment.succeeded', paymentId, { payment_id: paymentId }, payment);
    assert.equal((await wallet(priorMicros, priorMicros)).paymentPending, true, 'An inbox row cannot credit usage before reconciliation.');
    await runWorker();
    await verified.processed();
    assert.equal((await wallet(paidMicros, priorMicros)).paymentPending, false);
    const collected = (await owner()).localAutomaticTopup;
    const startedAt = pending.startedAt.toISOString();
    assert.deepEqual(collected.daily, { period: startedAt.slice(0, 10), amountMinor: block * 500 });
    assert.deepEqual(collected.monthly, { period: startedAt.slice(0, 7), amountMinor: block * 500 });

    await verified.replay();
    await authorization.replay();
    await runWorker();
    assert.equal((await wallet(paidMicros, priorMicros)).paymentPending, false);
    await attempts(payments);
    await spendWalletBlock(block);
    assert.equal((await wallet(paidMicros, paidMicros)).paymentPending, false);
  }

  for (let check = 0; check < 2; check++) {
    await runWorker({ advanceSchedule: true, checkOwner: true });
    assert.equal((await wallet(2 * blockMicros, 2 * blockMicros)).paymentPending, false, 'Both $10 caps must prevent another block at zero balance.');
    const capped = (await owner()).localAutomaticTopup;
    assert.equal(capped.daily.amountMinor, 1000);
    assert.equal(capped.monthly.amountMinor, 1000);
    assert.equal(capped.issue, undefined, 'The cap should stop collection before the provider sees a failure.');
  }
  await attempts(payments);
  assert.equal(await db.collection('billing_customer_alerts').countDocuments({ authSubject: subject, 'context.kind': 'automatic_limit' }), 1);
  const statement = await request('/api/billing/usage-statement', undefined, token);
  assert.equal(statement.status, 200);
  const credits = (await statement.json()).entries.filter(row => row.kind === 'wallet_funded' && !row.otherReversedMicros);
  assert.deepEqual(credits.map(row => row.amountMicros), [blockMicros, blockMicros]);

  assert.equal((await patch(topupPath, { enabled: false })).autoTopup.enabled, false);
  assert.equal((await patch(settingsPath, { allowOverage: false })).allowOverage, false);
  await runWorker({ advanceSchedule: true, checkOwner: true });
  const disabled = await wallet(2 * blockMicros, 2 * blockMicros);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.authorization, undefined);
  assert.equal(disabled.paymentPending, false);
  const final = await owner();
  assert.equal(final.billingSettings.allowOverage, false);
  assert.equal(final.localAutomaticTopup.authorization, undefined);
  assert.deepEqual(final.localBilling.paidThrough, initial.localBilling.paidThrough);
  assert.equal((await readProvider(`/subscriptions/${authorizationId}`)).status, 'cancelled');
  await attempts(payments);
}
