import assert from 'node:assert/strict';
import path from 'node:path';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';
import { createDodoFixtureFetch, dodoFixture, refundDodoFixtureRenewal, settleDodoFixtureRenewal, startDodoFixtureRenewal } from './dodo-acceptance-transport.mjs';

function retainedBilling(user) {
  const { pendingRenewal, refundedEarlyRenewals, ...localBilling } = user.localBilling;
  // Retained storage reconciliation can advance the write revision with identical balances and receipts.
  const { revision, ...billingAccount } = user.billingAccount;
  return { localBilling, billingEntitlement: user.billingEntitlement, billingReview: user.billingReview, billingRecovery: user.billingRecovery,
    billingSettings: user.billingSettings, planKey: user.planKey, storageUsed: user.storageUsed, storageAllocation: user.storageAllocation,
    transcriptionUsed: user.transcriptionUsed, transcriptionAllocation: user.transcriptionAllocation, billingAccount };
}

/** An early renewal and its return cannot change the current paid period or usage. */
export async function assertEarlyDodoRenewal({ db, request, subject, token, stateDir }) {
  const { apiKey, appOrigin, brandId, businessId: merchantAccount, customerId, subscriptionId, renewal } = dodoFixture;
  const { CRON_SECRET: cron, DODO_PAYMENTS_WEBHOOK_KEY: webhookKey } = process.env;
  assert.match(db.databaseName, /^vosift_api_[a-f0-9]{32}$/);
  assert.ok(stateDir && path.isAbsolute(stateDir) && cron && webhookKey && process.env.DODO_PAYMENTS_API_KEY === apiKey
    && process.env.NEXT_PUBLIC_APP_URL === appOrigin, 'Use the isolated Dodo renewal fixture.');
  const scope = { provider: 'dodo', merchantAccount, environment: 'test' };
  const payment = { ...scope, kind: 'payment', id: renewal.paymentId };
  const refund = { ...scope, kind: 'refund', id: renewal.refundId };
  const users = db.collection('users'), inbox = db.collection('billing_provider_event_inbox');
  const owner = () => users.findOne({ authSubject: subject });
  const claims = () => db.collection('billing_provider_payment_claims').countDocuments({ fulfilledAt: { $exists: true } });
  const appStatus = async () => {
    const response = await request('/api/billing/status', undefined, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const fixtureFetch = createDodoFixtureFetch({ stateDir }, () => assert.fail('The synthetic renewal must stay offline.'));
  const native = async endpoint => (await fixtureFetch(new URL(endpoint, 'https://test.dodopayments.com'), {
    headers: { Authorization: `Bearer ${apiKey}` },
  })).json();

  const initial = await owner(), initialStatus = await appStatus(), initialClaims = await claims();
  const oldPeriod = initial.localBilling.paidThrough;
  const preserved = retainedBilling(initial);
  assert.deepEqual(initial.localBilling.customer, { ...scope, kind: 'customer', id: customerId });
  assert.deepEqual(initial.localBilling.subscription, { ...scope, kind: 'subscription', id: subscriptionId });
  assert.equal(initial.localBilling.terms.interval, 'month');
  assert.ok(oldPeriod.start <= new Date() && oldPeriod.end > new Date(), 'The original paid period must still be active.');
  assert.equal(initialStatus.usageReady, true);
  assert.equal(initialStatus.subscription.paidThrough, oldPeriod.end.toISOString());
  assert.ok(initial.transcriptionUsed > 0 && initialStatus.prepaid.fundedMicros > 0 && initialStatus.prepaid.spentMicros > 0,
    'Complete weighted usage and wallet accounting before exercising early renewal.');
  assert.equal(initial.localBilling.pendingRenewal, undefined);
  assert.equal(initial.localBilling.refundedEarlyRenewals, undefined);

  const assertCurrentPaidService = async () => {
    const current = await owner(), status = await appStatus();
    assert.deepEqual(retainedBilling(current), preserved, 'Current paid coverage, entitlements, weighted usage and wallet accounting must be unchanged.');
    assert.ok(current.billingAccount.revision >= initial.billingAccount.revision);
    assert.equal(status.usageReady, true);
    assert.deepEqual(status.subscription, initialStatus.subscription);
    assert.deepEqual(status.usagePricing, initialStatus.usagePricing);
    assert.deepEqual(status.prepaid, initialStatus.prepaid);
    assert.equal(await claims(), initialClaims, 'A base renewal cannot create a checkout or wallet fulfillment claim.');
    return current.localBilling;
  };
  const runWorker = async () => {
    const response = await request('/api/cron/process-usage', undefined, cron);
    assert.equal(response.status, 200, 'The isolated renewal worker must succeed.');
    const result = await response.json();
    assert.equal(result.stripeReconciliation, 'unconfigured');
    assert.equal(result.provider.events.retried, 0);
    assert.equal(result.provider.events.review, 0);
    assert.equal(result.provider.renewals.failed, 0);
  };

  const delivery = async (label, type, isRefund = false) => {
    const eventId = `acceptance_early_renewal_${label}`;
    const { send } = dodoFixtureWebhook(request, eventId, type, { payment_id: payment.id, ...(isRefund ? { refund_id: refund.id } : {}) });
    const query = { 'event.eventId': eventId, 'event.provider': scope.provider, 'event.merchantAccount': merchantAccount,
      'event.environment': scope.environment };
    const replay = async () => {
      const responses = await Promise.all([send(), send()]);
      assert.deepEqual(responses.map(response => response.status), [204, 204]);
      assert.equal(await inbox.countDocuments(query), 1, 'Both exactly signed copies must use one inbox row.');
    };
    await replay();
    const queued = await inbox.findOne(query);
    assert.equal(queued.status, 'pending');
    assert.equal(queued.event.providerEventType, type);
    assert.deepEqual(queued.event.resource, isRefund ? refund : payment);
    if (isRefund) {
      assert.deepEqual(queued.event.relatedPayment, payment);
      assert.equal(queued.event.reversalStatus, 'reversed');
    }
    return { replay, assertProcessed: async () => assert.equal((await inbox.findOne(query))?.status, 'processed') };
  };

  const pending = await startDodoFixtureRenewal(stateDir);
  assert.equal(pending.paymentId, payment.id);
  assert.equal(pending.subscriptionId, subscriptionId);
  assert.equal(pending.startsAt, oldPeriod.end.toISOString());
  assert.ok(Date.parse(pending.endsAt) > Date.parse(pending.startsAt));
  const pendingNative = await native(`/payments/${payment.id}`);
  assert.equal(pendingNative.payment_id, payment.id);
  assert.equal(pendingNative.subscription_id, subscriptionId);
  assert.equal(pendingNative.status, 'processing');
  assert.deepEqual(pendingNative.service_periods, []);
  const unpaid = await delivery('processing', 'payment.processing');
  await runWorker();
  await unpaid.assertProcessed();
  assert.equal((await assertCurrentPaidService()).pendingRenewal, undefined, 'A pending provider charge cannot stage paid coverage.');

  const captured = await settleDodoFixtureRenewal(stateDir);
  const service = { start: new Date(pending.startsAt), end: new Date(pending.endsAt), payment };
  assert.equal(captured.paymentId, pending.paymentId);
  assert.equal(captured.startsAt, service.start.toISOString());
  assert.equal(captured.endsAt, service.end.toISOString());
  const paidNative = await native(`/payments/${payment.id}`);
  assert.equal(paidNative.payment_id, payment.id);
  assert.equal(paidNative.business_id, merchantAccount);
  assert.equal(paidNative.brand_id, brandId);
  assert.equal(paidNative.customer.customer_id, customerId);
  assert.equal(paidNative.charge_type, 'renewal');
  assert.equal(paidNative.status, 'succeeded');
  assert.equal(paidNative.tax, renewal.taxMinor);
  assert.equal(paidNative.total_amount - paidNative.tax, initial.localBilling.terms.price.amountMinor);
  assert.deepEqual(paidNative.service_periods, [{ subscription_id: subscriptionId,
    starts_at: service.start.toISOString(), ends_at: service.end.toISOString(), proration_factor: '1' }]);
  assert.equal((await native(`/subscriptions/${subscriptionId}`)).next_billing_date, service.end.toISOString());
  const paid = await delivery('captured', 'payment.succeeded');
  assert.equal((await assertCurrentPaidService()).pendingRenewal, undefined, 'A signed notification only queues evidence for reconciliation.');
  await runWorker();
  await paid.assertProcessed();
  assert.deepEqual((await assertCurrentPaidService()).pendingRenewal, service, 'An exact paid early renewal must stage the future period.');
  await paid.replay();
  await runWorker();
  assert.deepEqual((await assertCurrentPaidService()).pendingRenewal, service);

  const returned = await refundDodoFixtureRenewal(stateDir);
  assert.equal(returned.paymentId, payment.id);
  assert.equal(returned.refundId, refund.id);
  const returnNative = await native(`/refunds/${refund.id}`);
  assert.equal(returnNative.business_id, merchantAccount);
  assert.equal(returnNative.brand_id, brandId);
  assert.equal(returnNative.customer.customer_id, customerId);
  assert.equal(returnNative.payment_id, payment.id);
  assert.equal(returnNative.status, 'succeeded');
  assert.equal(returnNative.is_partial, false);
  assert.equal(returnNative.currency, 'USD');
  assert.equal(returnNative.amount, paidNative.total_amount);
  assert.equal((await native(`/subscriptions/${subscriptionId}`)).next_billing_date, oldPeriod.end.toISOString());
  const refunded = await delivery('refunded', 'refund.succeeded', true);
  await runWorker();
  await refunded.assertProcessed();
  const final = await assertCurrentPaidService();
  assert.deepEqual(final.pendingRenewal, { ...service, adverse: 'refunded' });
  assert.deepEqual(Object.values(final.refundedEarlyRenewals), [service]);

  await refunded.replay();
  await paid.replay();
  const late = await delivery('paid_after_refund', 'payment.succeeded');
  await runWorker();
  await late.assertProcessed();
  assert.deepEqual(await assertCurrentPaidService(), final, 'Replays and a late success hint must preserve the returned renewal and paid access.');
  return final;
}
