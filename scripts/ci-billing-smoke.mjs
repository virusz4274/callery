import assert from 'node:assert/strict';

const paidPlanKeys = ['standard', 'pro', 'lifetime'];
const financialCollections = [
  'billing_catalog_versions', 'billing_catalog_acceptance', 'billing_cost_schedules',
  'billing_operations', 'billing_prepaid_topups', 'billing_grant_transfers',
  'billing_grant_scope_operations', 'billing_usage_price_rollouts',
  'billing_usage_receipts', 'billing_financial_archive', 'billing_settlements',
  'billing_offer_publications', 'billing_offer_pointers', 'billing_provider_purchases', 'billing_provider_payment_claims',
  'billing_provider_event_inbox', 'billing_provider_reversal_cursors', 'billing_wallet_archive',
  'billing_customer_alerts', 'billing_local_contract_closures', 'billing_retired_stripe_events', 'stripe_webhook_events',
  'billing_deleted_accounts', 'usage_events',
];

/** Read-only checks, invoked only by the disposable acceptance deployment. */
export async function assertFreshBillingBootstrap({ db, request, token, subject, billing, dodoOnly = false }) {
  const plans = await db.collection('plans').find({ key: { $in: paidPlanKeys } }).toArray();
  assert.deepEqual(plans.map(plan => plan.key).sort(), [...paidPlanKeys].sort(), 'Initialization must create every paid installation template.');
  for (const plan of plans) {
    assert.equal(Boolean(plan.stripePriceId || plan.stripeStoragePriceId || plan.stripeTranscriptionPriceId), false,
      'Fresh installation templates must not contain fake Stripe prices.');
  }
  const active = await db.collection('billing_catalog_state').findOne({ _id: 'active' });
  assert.equal(Boolean(active?.bundleId), false, 'Initialization must not publish a financial catalog.');
  assert.equal(await db.collection('billing_catalog_bundles').countDocuments({ state: 'published' }), 0,
    'Fresh initialization must not manufacture a published catalog.');
  const counts = await Promise.all(financialCollections.map(name => db.collection(name).countDocuments()));
  assert.deepEqual(counts, financialCollections.map(() => 0), 'Fresh initialization must not manufacture financial evidence or funding.');

  const user = await db.collection('users').findOne({ authSubject: subject });
  assert.ok(user, 'Fresh signup must have an application profile.');
  assert.equal(Boolean(user.lifetimePurchase || user.stripeCustomerId || user.stripeSubscriptionId || user.localBilling || user.billingProviderSelection
    || user.pendingCheckout || user.localAutomaticTopup || user.billingImmediateUpgrade || user.billingMigration), false,
    'Signup must not manufacture a payment provider identity or paid ownership.');
  assert.equal(['subscription', 'lifetime'].includes(user.billingEntitlement?.source), false,
    'A seed or signup is not payment proof.');
  if (billing) assert.equal(user.planKey, 'free-trial', 'Fresh managed signups must start on Free Trial.');

  for (const planKey of paidPlanKeys) {
    const response = await request('/api/billing/checkout', { planKey, catalogVersion: 'unpublished-installation-template' }, token);
    assert.equal(response.status, dodoOnly ? 409 : billing ? 400 : 403,
      dodoOnly ? 'Dodo must reject unpublished offers at checkout.'
        : billing ? 'Unpublished installation templates must be rejected before payment provider setup.' : 'Self-hosted Checkout must remain disabled.');
    const body = await response.json();
    if (dodoOnly) assert.equal(body.error, 'Review and publish this test offer before checking out.',
      'Checkout must reach the configured Dodo Test Mode publication guard.');
    assert.equal(typeof body.error, 'string');
    assert.equal(body.url, undefined, 'No payment page may be created from an unpublished template.');
    assert.equal(body.operationId, undefined, 'No payment operation may be created from an unpublished template.');
  }
  assert.deepEqual(await Promise.all(financialCollections.map(name => db.collection(name).countDocuments())), counts,
    'Rejected purchases must not create funding, catalog evidence or financial journals.');
  const after = await db.collection('users').findOne({ authSubject: subject });
  for (const field of ['stripeCustomerId', 'stripeSubscriptionId', 'pendingCheckout', 'lifetimePurchase', 'localBilling', 'billingProviderSelection',
    'billingAccount', 'localAutomaticTopup', 'billingImmediateUpgrade', 'billingMigration']) {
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
  assert.equal(health.status, 200, 'Dodo-only app and its database must be ready.');
  assert.equal((await health.json()).status, 'ok');

  const status = await request('/api/billing/status', undefined, token);
  assert.equal(status.status, 200, 'Canonical billing status must open in Dodo-only mode.');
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
  await assertFreshBillingBootstrap({ db, request, token, subject, billing: true, dodoOnly: true });
}

export async function assertFreshBillingPricing(page) {
  await page.getByRole('heading', { name: 'Free trial', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Choose (?:Standard|Pro|Lifetime)$/i }).count(), 0,
    'The fresh managed UI must not offer a paid purchase before catalog publication.');
}
