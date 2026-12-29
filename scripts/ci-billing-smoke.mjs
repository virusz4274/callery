import assert from 'node:assert/strict';
import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../shared/managed-launch-pricing.ts';

const paidPlanKeys = MANAGED_LAUNCH_OFFERS.map(offer => offer.key);
const trialLimits = { storage: 100 * 1024 ** 2, transcription: 30 * 60 };
const financialCollections = [
  'billing_usage_receipts', 'billing_financial_archive', 'billing_settlements',
  'billing_local_erased_audio', 'billing_provider_attempts', 'billing_internal_storage_expenses',
  'billing_offer_publications', 'billing_offer_pointers', 'billing_founder_sales', 'billing_provider_purchases', 'billing_provider_payment_claims',
  'billing_provider_event_inbox', 'billing_provider_reversal_cursors',
  'billing_customer_alerts', 'billing_retired_postpaid_contracts', 'billing_retired_postpaid_payments', 'billing_deleted_accounts',
];
const accountBillingFields = ['localBilling', 'billingAccount', 'billingReview', 'billingRecovery', 'storageRecovery'];

async function assertManagedSignup(db, plans, user) {
  const trial = plans.find(plan => plan.key === 'free-trial');
  const internal = plans.find(plan => plan.key === 'internal');
  assert.ok(trial?.isActive && trial.interval === 'trial' && trial.price === 0, 'The managed signup plan must be a free, one-time trial.');
  assert.deepEqual(trial.limits, trialLimits, 'The trial includes 100 MiB and 30 weighted minutes.');
  assert.ok(internal?.isActive && internal.interval === 'lifetime' && internal.price === 0,
    'Internal must be available for an administrator to grant.');
  assert.deepEqual(internal.limits, { storage: 0, transcription: 0 });
  const settings = await db.collection('system_settings').find({}, { projection: { defaultPlanId: 1 } }).toArray();
  assert.equal(settings.length, 1, 'Initialization must create one onboarding configuration.');
  assert.ok(trial._id);
  assert.deepEqual(settings[0].defaultPlanId, trial._id, 'Only Free Trial may be the managed default.');

  assert.equal(user.planKey, 'free-trial', 'Fresh managed signups, including verified admins, must start on Free Trial.');
  const grantedAt = user.billingEntitlement?.grantedAt;
  assert.ok(grantedAt instanceof Date && Number.isFinite(+grantedAt), 'A new trial needs its original grant date.');
  assert.deepEqual(user.billingEntitlement, { source: 'trial', grantedAt }, 'A new trial cannot carry a manual grant or purchase reference.');
  assert.deepEqual(user.trialEndsAt, new Date(+grantedAt + 30 * 86400_000), 'The trial expires 30 days after its original grant.');
  assert.deepEqual([user.storageAllocation, user.transcriptionAllocation], [trialLimits.storage, trialLimits.transcription]);
  assert.deepEqual([user.storageUsed, user.storagePeakUsed, user.transcriptionUsed], [0, 0, 0]);
  assert.deepEqual(user.billingSettings, { usage: { storage: false, transcription: false, monthlyLimitMinor: 0 } },
    'Both paid usage choices must be off with a zero spending limit.');
}

/** Read-only checks, invoked only by the disposable acceptance deployment. */
export async function assertFreshBillingBootstrap({ db, request, token, subject, billing }) {
  const plans = await db.collection('plans').find(billing ? {} : { key: { $in: paidPlanKeys } }).toArray();
  const expected = billing ? ['custom', 'free-trial', 'internal', ...paidPlanKeys] : [...paidPlanKeys];
  assert.deepEqual(plans.map(plan => plan.key).sort(), expected.sort(), 'Fresh initialization must create the expected installation templates.');
  for (const plan of plans) {
    const offer = MANAGED_LAUNCH_OFFERS.find(candidate => candidate.key === plan.key);
    if (offer) {
      assert.equal(plan.currency, offer.currency, `${plan.key} must use the launch currency.`);
      assert.equal(plan.price, offer.price, `${plan.key} must have the launch price.`);
      assert.deepEqual(plan.limits, { storage: offer.storageBytes, transcription: offer.weightedMinutes * 60 },
        `${plan.key} must store launch allowances in bytes and weighted seconds.`);
      assert.deepEqual(plan.tariff, offer.tariff, `${plan.key} must store USD rates per weighted minute and GiB.`);
    } else {
      assert.equal(plan.price, 0, `${plan.key} must have no paid price.`);
      assert.equal(Object.hasOwn(plan, 'tariff'), false, `${plan.key} must have no paid usage tariff.`);
    }
    if (offer?.interval === 'monthly') {
      assert.deepEqual(plan.storagePacks, MANAGED_STORAGE_PACKS, `${plan.key} must store launch pack sizes and prices in cents.`);
    } else {
      assert.equal(Object.hasOwn(plan, 'storagePacks'), false, `${plan.key} must not offer monthly storage packs.`);
    }
  }
  const counts = await Promise.all(financialCollections.map(name => db.collection(name).countDocuments()));
  assert.deepEqual(counts, financialCollections.map(() => 0), 'Fresh initialization must not manufacture financial evidence or funding.');

  const user = await db.collection('users').findOne({ authSubject: subject });
  assert.ok(user, 'Fresh signup must have an application profile.');
  assert.equal(accountBillingFields.some(field => field in user), false,
    'Signup must not manufacture a payment provider identity or paid ownership.');
  assert.equal(['subscription', 'lifetime'].includes(user.billingEntitlement?.source), false,
    'A seed or signup is not payment proof.');
  if (billing) await assertManagedSignup(db, plans, user);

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
  assert.ok(after, 'Rejected purchases must preserve the signup profile.');
  for (const field of [...accountBillingFields, 'billingSettings', 'billingEntitlement', 'planKey', 'trialEndsAt',
    'storageAllocation', 'transcriptionAllocation', 'storageUsed', 'storagePeakUsed', 'transcriptionUsed']) {
    assert.deepEqual(after[field], user[field], `Rejected purchases must preserve ${field}.`);
  }

  const pricing = await request('/pricing');
  assert.equal(pricing.status, billing ? 200 : 404, 'Pricing visibility must follow the deployment profile.');
  if (billing) {
    const html = await pricing.text();
    assert.match(html, /data-plan-key="free-trial"/, 'Fresh managed pricing must show the free trial.');
    assert.doesNotMatch(html, /data-plan-key="(?:standard|pro|lifetime|internal|custom)"/,
      'Fresh managed pricing must hide unpublished paid offers and administrator-only plans.');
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
  assert.equal(state.subscription, undefined);
  assert.equal(state.storageAddons, undefined);
  assert.equal(state.usagePricing, undefined);
  assert.equal(state.replacementSubscription, undefined);
  assert.equal(state.postpaidOverage, undefined, 'Trial signup must not create a postpaid account.');
  assert.equal(state.capabilities?.portal, false, 'A trial without a payment account must not open the provider portal.');

  const webhook = await request('/api/billing/webhooks/dodo', {});
  assert.equal(webhook.status, 401, 'The configured Dodo webhook must reach signature verification.');
  await assertFreshBillingBootstrap({ db, request, token, subject, billing: true });
}

export async function assertFreshBillingPricing(page) {
  await page.getByRole('heading', { name: 'Free trial', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Choose (?:Standard|Pro|Founder(?: Lifetime Access)?|Lifetime|Internal|Custom)$/i }).count(), 0,
    'The fresh managed UI must not offer a paid purchase before catalog publication.');
}
