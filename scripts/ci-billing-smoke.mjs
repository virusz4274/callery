import assert from 'node:assert/strict';

const paidPlanKeys = ['standard', 'pro', 'lifetime'];
const financialCollections = [
  'billing_usage_receipts', 'billing_financial_archive', 'billing_settlements',
  'billing_offer_publications', 'billing_offer_pointers', 'billing_provider_purchases', 'billing_provider_payment_claims',
  'billing_provider_event_inbox', 'billing_provider_reversal_cursors', 'billing_wallet_archive',
  'billing_customer_alerts', 'billing_local_contract_closures', 'billing_deleted_accounts',
];
const accountBillingFields = ['localBilling', 'billingAccount', 'localAutomaticTopup', 'billingImmediateUpgrade'];

/** Read-only checks, invoked only by the disposable acceptance deployment. */
export async function assertFreshBillingBootstrap({ db, request, token, subject, billing }) {
  const plans = await db.collection('plans').find({ key: { $in: paidPlanKeys } }).toArray();
  assert.deepEqual(plans.map(plan => plan.key).sort(), [...paidPlanKeys].sort(), 'Initialization must create every paid installation template.');
  const counts = await Promise.all(financialCollections.map(name => db.collection(name).countDocuments()));
  assert.deepEqual(counts, financialCollections.map(() => 0), 'Fresh initialization must not manufacture financial evidence or funding.');

  const user = await db.collection('users').findOne({ authSubject: subject });
  assert.ok(user, 'Fresh signup must have an application profile.');
  assert.equal(accountBillingFields.some(field => Boolean(user[field])), false,
    'Signup must not manufacture a payment provider identity or paid ownership.');
  assert.equal(['subscription', 'lifetime'].includes(user.billingEntitlement?.source), false,
    'A seed or signup is not payment proof.');
  if (billing) assert.equal(user.planKey, 'free-trial', 'Fresh managed signups must start on Free Trial.');

  for (const planKey of paidPlanKeys) {
    const response = await request('/api/billing/checkout', { planKey, catalogVersion: 'unpublished-installation-template' }, token);
    assert.equal(response.status, billing ? 409 : 403,
      billing ? 'Dodo must reject unpublished offers at checkout.' : 'Self-hosted checkout must remain disabled.');
    const body = await response.json();
    assert.equal(typeof body.error, 'string');
    if (billing) assert.match(body.error, /publish.*offer/i,
      'Checkout must reach the configured Dodo Test Mode publication guard.');
    assert.equal(body.url, undefined, 'No payment page may be created from an unpublished template.');
    assert.equal(body.operationId, undefined, 'No payment operation may be created from an unpublished template.');
  }
  assert.deepEqual(await Promise.all(financialCollections.map(name => db.collection(name).countDocuments())), counts,
    'Rejected purchases must not create funding, catalog evidence or financial journals.');
  const after = await db.collection('users').findOne({ authSubject: subject });
  for (const field of accountBillingFields) {
    assert.deepEqual(after?.[field], user[field], `Rejected purchases must preserve ${field}.`);
  }

  const pricing = await request('/pricing');
  assert.equal(pricing.status, billing ? 200 : 404, 'Pricing visibility must follow the deployment profile.');
  if (billing) {
    const html = await pricing.text();
    assert.match(html, /data-plan-key="free-trial"/, 'Fresh managed pricing must show the free trial.');
    assert.doesNotMatch(html, /data-plan-key="(?:standard|pro|lifetime)"/, 'Fresh managed pricing must hide unpublished paid offers.');
  }
}

/** Use a fixture account and a loopback HTTP requester for the disposable Dodo-only runtime. */
export async function assertFreshDodoBillingBootstrap({ db, request, token, subject }) {
  assert.ok(token, 'Dodo readiness requires an authenticated fixture session.');
  const health = await request('/api/health');
  assert.equal(health.status, 200, 'The managed app and its database must be ready.');
  assert.equal((await health.json()).status, 'ok');

  const status = await request('/api/billing/status', undefined, token);
  assert.equal(status.status, 200, 'The managed billing status must open.');
  const state = await status.json();
  assert.equal(state.processing?.ready, true, 'Application processing setup must be healthy.');
  assert.equal(state.collection, 'paused', 'An unpublished installation must show collection paused.');
  assert.equal(state.usageReady, false, 'A trial must have no paid usage.');
  assert.equal(state.billingSyncPending, false);
  assert.equal(state.purchase, undefined);
  const { autoTopup, ...prepaid } = state.prepaid ?? {};
  assert.deepEqual(prepaid, { fundedMicros: 0, spentMicros: 0, reservedMicros: 0, availableMicros: 0 },
    'A trial must have zero prepaid funds and reservations.');
  assert.equal(autoTopup?.enabled, false, 'A trial must not have automatic funding enabled.');
  assert.equal(autoTopup?.paymentPending, false);
  for (const capability of ['manualTopUps', 'automaticTopUps', 'portal', 'planChanges']) {
    assert.equal(state.capabilities?.[capability], false, `Unpublished Dodo billing must disable ${capability}.`);
  }

  const webhook = await request('/api/billing/webhooks/dodo', {});
  assert.equal(webhook.status, 401, 'The configured Dodo webhook must reach signature verification.');
  await assertFreshBillingBootstrap({ db, request, token, subject, billing: true });
}

export async function assertFreshBillingPricing(page) {
  await page.getByRole('heading', { name: 'Free trial', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Choose (?:Standard|Pro|Lifetime)$/i }).count(), 0,
    'The fresh managed UI must not offer a paid purchase before catalog publication.');
}
