import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { withDodoFixtureBrowser } from './ci-dodo-billing-ui.mjs';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';
import { dodoFixture, endDodoFixtureHistoricalSubscription, settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';

/** Verify the customer view after a separately owned, already expired paid term. */
export async function assertDodoTerminalSubscription({ db, request, subject, token, browser, stateDir, offer }) {
  const { businessId: merchantAccount, terminal_subscription: fixture } = dodoFixture;
  const scope = { provider: 'dodo', merchantAccount, environment: 'test' };
  assert.match(db.databaseName, /^vosift_api_[a-f0-9]{32}$/);
  assert.ok(subject && token && browser?.email === 'other@acceptance.invalid', 'Use the verified secondary fixture account.');
  const users = db.collection('users');
  const inbox = db.collection('billing_provider_event_inbox');
  const purchases = db.collection('billing_provider_purchases');
  const user = () => users.findOne({ authSubject: subject });
  const status = async () => {
    const response = await request('/api/billing/status', undefined, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await user();
  assert.equal(initial.role, 'user');
  assert.equal(initial.planKey, 'free-trial');
  assert.equal(initial.localBilling, undefined);
  assert.equal(initial.storageUsed, 0);
  const finishDelivery = async (id, type, kind, data) => {
    const eventId = `acceptance_terminal_${kind}`;
    const { send } = dodoFixtureWebhook(request, eventId, type, data);
    const match = { 'event.eventId': eventId, 'event.merchantAccount': merchantAccount, 'event.environment': 'test' };
    const replay = async () => {
      const replies = await Promise.all([send(), send()]);
      assert.deepEqual(replies.map(response => response.status), [204, 204]);
      assert.equal(await inbox.countDocuments(match), 1);
    };
    await replay();
    const event = await inbox.findOne(match);
    assert.equal(event.status, 'pending');
    assert.deepEqual(event.event.resource, { ...scope, kind, id });
    const settle = async () => {
      const response = await request('/api/cron/process-usage', undefined, process.env.CRON_SECRET);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.stripeReconciliation, 'unconfigured');
      assert.equal(result.provider.events.retried, 0);
      assert.equal(result.provider.events.review, 0);
      assert.equal((await inbox.findOne(match)).status, 'processed');
    };
    return { replay, settle };
  };

  const checkout = await request('/api/billing/checkout', { planKey: offer.planKey, catalogVersion: offer.catalogVersion }, token);
  assert.equal(checkout.status, 200);
  const purchase = await checkout.json();
  assert.equal(purchase.status, 'checkout_ready');
  assert.equal(purchase.url, `https://test.checkout.dodopayments.com/session/${fixture.checkoutId}`);
  const paid = await settleDodoFixtureCheckout(stateDir, 'terminal_subscription');
  assert.equal(paid.operationId, purchase.operationId);
  assert.ok(Date.parse(paid.startsAt) < Date.parse(paid.endsAt) && Date.parse(paid.endsAt) <= Date.now());
  const payment = await finishDelivery(fixture.paymentId, 'payment.succeeded', 'payment', { payment_id: fixture.paymentId });
  assert.equal((await user()).localBilling, undefined);
  await payment.settle();
  const purchased = await request(`/api/billing/purchases/${purchase.operationId}`, undefined, token);
  assert.equal(purchased.status, 200);
  assert.equal((await purchased.json()).status, 'paid');
  const beforeTerminal = (await user()).localBilling;
  assert.deepEqual(beforeTerminal.customer, { ...scope, kind: 'customer', id: fixture.customerId });
  assert.deepEqual(beforeTerminal.subscription, { ...scope, kind: 'subscription', id: fixture.subscriptionId });
  assert.deepEqual(beforeTerminal.paidThrough, { start: new Date(paid.startsAt), end: new Date(paid.endsAt),
    payment: { ...scope, kind: 'payment', id: fixture.paymentId } });
  const unconfirmed = await status();
  assert.equal(unconfirmed.usageReady, false);
  assert.equal(unconfirmed.subscription.cancelAtPeriodEnd, true);
  assert.deepEqual(unconfirmed.replacementSubscription, { available: false });

  const terminal = await endDodoFixtureHistoricalSubscription(stateDir);
  assert.equal(terminal.subscriptionId, fixture.subscriptionId);
  const cancellation = await finishDelivery(fixture.subscriptionId, 'subscription.cancelled', 'subscription', { subscription_id: fixture.subscriptionId });
  await cancellation.settle();
  await cancellation.replay();
  await payment.replay();
  await cancellation.settle();
  const closed = await status();
  assert.equal(closed.usageReady, false);
  assert.equal(closed.subscription.paidThrough, paid.endsAt);
  assert.equal(closed.subscription.cancelAtPeriodEnd, true);
  assert.equal(closed.capabilities.manualTopUps, false);
  assert.equal(closed.capabilities.automaticTopUps, false);
  assert.deepEqual(closed.replacementSubscription, { available: true });
  assert.deepEqual(closed.prepaid, unconfirmed.prepaid);
  const disallowedTopup = await request('/api/billing/usage-topup', { amountMinor: 500 }, token);
  assert.equal(disallowedTopup.status, 409);
  const disallowedOverage = await request('/api/billing/settings', { allowOverage: true }, token, { method: 'PATCH' });
  assert.equal(disallowedOverage.status, 409);
  const ended = await user();
  assert.deepEqual(ended.localBilling, beforeTerminal);
  assert.equal(ended.billingSettings.allowOverage, false);
  assert.equal(ended.storageUsed, initial.storageUsed);

  await withDodoFixtureBrowser(browser, '/settings?tab=billing', async page => {
    await expect(page.getByRole('heading', { name: 'Billing & Plans', exact: true })).toBeVisible();
    await expect(page.getByRole('status').filter({ has: page.getByText('Review your billing', { exact: true }) })).toBeVisible();
    await expect(page.getByText('Your subscription will not renew.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add usage credit', exact: true })).toHaveCount(0);
    const restart = page.getByRole('region', { name: 'Restart paid access', exact: true });
    await expect(restart.getByText(/The new subscription starts after payment is verified/)).toBeVisible();
    await restart.getByRole('button', { name: 'Choose a new subscription', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Choose a new subscription', exact: true });
    await expect(dialog.getByRole('heading', { name: 'Standard', exact: true })).toBeVisible();
    await expect(dialog.getByText('2 GiB storage and 60 weighted minutes included each month.', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Continue with Standard', exact: true })).toBeEnabled();
  });
  assert.equal(await purchases.countDocuments({ subject }), 1, 'Inspecting renewal choices must not start a payment.');
}
