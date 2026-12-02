import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '../src/lib/billing/catalog.ts';
import { readOfferPublication } from '../src/lib/billing/offer-catalog.ts';
import { utcMonthBoundary } from '../src/lib/billing/calendar.ts';
import { dodoFixture, readDodoFixtureCharge, settleDodoFixtureCharge, settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';
import { assertPaidDodoBillingUi, withDodoFixtureBrowser } from './ci-dodo-billing-ui.mjs';
import { assertDodoAdminCatalogUi } from './ci-dodo-admin-ui.mjs';
import { assertDodoIncludedStorage } from './ci-dodo-storage-smoke.mjs';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';

const allowance = { storageBytes: 2 * 1024 ** 3, transcriptionSeconds: 3600 };
const minuteWorker = '/api/cron/process-postpaid-usage';
const purchasePath = operationId => '/api/billing/purchases/' + operationId;

export function assertPaidDodoBilling({ browser, ...fixtures }) {
  return withDodoFixtureBrowser(browser, '/admin/plans', page => exercisePaidDodoBilling({ ...fixtures, page }));
}

async function exercisePaidDodoBilling({ db, request, subject, token, observerToken, observerSubject, page, storage, audio }) {
  const stateDir = process.env.CALLERY_DODO_PAID_SMOKE_STATE_DIR;
  const cronSecret = process.env.CRON_SECRET;
  assert.ok(stateDir && path.isAbsolute(stateDir) && cronSecret && observerToken !== token);
  assert.match(db.databaseName, /^callery_api_[a-f0-9]{32}$/);
  const scope = { provider: 'dodo', environment: 'test', merchantAccount: dodoFixture.businessId };
  const users = db.collection('users');
  const inbox = db.collection('billing_provider_event_inbox');
  const readUser = (owner = subject) => users.findOne({ authSubject: owner });
  const readState = async () => (await readUser()).billingAccount.postpaidUsage;
  const tariff = { storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' };
  const draft = {
    offers: [
      { key: 'standard', name: 'Standard', description: 'Monthly acceptance fixture', features: [], interval: 'month',
        amountMinor: 1000, storageBytes: allowance.storageBytes, weightedSeconds: allowance.transcriptionSeconds, ...tariff, postpaid: true },
      { key: 'lifetime', name: 'Lifetime', description: 'Lifetime acceptance fixture', features: [], interval: 'lifetime',
        amountMinor: 4000, storageBytes: 0, weightedSeconds: 0, ...tariff, postpaid: true, lifetimeUsageProductId: dodoFixture.lifetimeUsageProductId },
    ],
    bindings: [{ key: 'standard', productId: dodoFixture.baseProductId }, { key: 'lifetime', productId: dodoFixture.lifetimeProductId }],
  };

  await assertDodoAdminCatalogUi(page, draft, async () => {
    assert.equal(await readOfferPublication(db, scope), null);
    assert.equal(await db.collection('billing_offer_publications').countDocuments(), 0);
  });
  const publication = await readOfferPublication(db, scope);
  assert.ok(publication);
  assert.equal(await db.collection('admin_logs').countDocuments({ 'details.publicationId': publication._id }), 1);
  const snapshotResponse = await request('/api/public/pricing');
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.sourceAppOrigin, dodoFixture.appOrigin);
  assert.deepEqual(Object.fromEntries(snapshot.pricing.plans.map(plan => [plan.key, plan.price])), { standard: 10, lifetime: 40 });
  assert.equal(JSON.stringify(snapshot).includes(dodoFixture.baseProductId), false);

  async function status(session = token) {
    const response = await request('/api/billing/status', undefined, session);
    assert.equal(response.status, 200);
    return response.json();
  }

  async function runWorker(endpoint) {
    const response = await request(endpoint, undefined, cronSecret);
    assert.equal(response.status, 200, endpoint);
    const summary = await response.json();
    if (endpoint === minuteWorker) assert.equal(summary.failed, 0);
    else {
      assert.equal(summary.provider.collectionStatus, 'ready');
      assert.equal(summary.provider.events.review, 0);
    }
  }

  async function openCheckout(planKey, session, replacementSubscription) {
    const { catalogVersion } = publication.offers.find(offer => offer.planKey === planKey);
    const body = { planKey, catalogVersion, ...(replacementSubscription ? { replacementSubscription } : {}) };
    const response = await request('/api/billing/checkout', body, session);
    assert.equal(response.status, 200, 'The eligible customer must receive the hosted checkout.');
    const purchase = await response.json();
    assert.equal(new URL(purchase.url).origin, 'https://test.checkout.dodopayments.com');
    assert.equal(purchase.status, 'checkout_ready');
    const repeated = await request('/api/billing/checkout', body, session);
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), purchase, 'The active operation must be reused.');
    return purchase.operationId;
  }

  async function deliver(payment, verifyGuards = false) {
    const eventId = 'acceptance_' + payment.payment_id;
    const { event, raw, send } = dodoFixtureWebhook(request, eventId, 'payment.succeeded',
      { payment_id: payment.payment_id, ...(payment.subscription_id ? { subscription_id: payment.subscription_id } : {}) });
    const query = { 'event.eventId': eventId };
    if (verifyGuards) {
      const wrongBrand = JSON.stringify({ ...event, data: { ...event.data, brand_id: 'another_brand' } });
      assert.equal((await send(JSON.stringify(event), raw)).status, 401);
      assert.equal((await send(wrongBrand)).status, 401);
      assert.equal(await inbox.countDocuments(query), 0);
    }
    for (let retry = 0; retry < 2; retry++) assert.equal((await send()).status, 204);
    assert.equal(await inbox.countDocuments(query), 1);
    await runWorker('/api/cron/process-usage');
    assert.equal((await inbox.findOne(query)).status, 'processed');
  }

  const initial = await openCheckout('standard', token);
  assert.equal((await status()).usageReady, false, 'Pending checkout must preserve trial access.');
  const initialPayment = await settleDodoFixtureCheckout(stateDir, initial);
  assert.equal(initialPayment.total_amount - initialPayment.tax, 1000, 'First month is charged upfront.');
  await deliver(initialPayment, true);
  assert.equal((await request(purchasePath(initial), undefined, observerToken)).status, 404);
  const paid = await readUser();
  assert.equal(paid.localBilling.contractId, initial);
  assert.deepEqual(paid.localBilling.allowance, allowance);
  assert.equal((await status()).usageReady, true);
  const storedBytes = await assertDodoIncludedStorage({ db, request, subject, token, storage, audio });
  await assertPaidDodoBillingUi(page, storedBytes);
  assert.equal((await request('/api/billing/settings', { allowOverage: true }, token, { method: 'PATCH' })).status, 200);

  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : nextResolve(specifier, context);
  } });
  try {
    const { createTranscriptionReceipt, settleCanonicalTranscription } = await import('../src/lib/billing-runtime/transcription-receipt.ts');
    const weightedSeconds = allowance.transcriptionSeconds + 3200 * 15;
    const { model, multiplier } = MANAGED_TRANSCRIPTION_PROVIDERS.elevenlabs;
    const receipt = await createTranscriptionReceipt(await readUser(), 'acceptance-transcription', 'test-attempt',
      'elevenlabs', model, weightedSeconds / multiplier, 1024, db);
    assert.equal(receipt.retailMicros, 8_000_000);
    await settleCanonicalTranscription(subject, receipt, db);
    await settleCanonicalTranscription(subject, receipt, db);
  } finally { hook.deregister(); }
  assert.equal((await readState()).outstandingMicros, 8_000_000);

  async function collect(kind, amountMinor) {
    await runWorker(minuteWorker);
    const { pending } = await readState();
    assert.equal(pending.kind, kind);
    const charge = await readDodoFixtureCharge(stateDir, pending.operationId);
    assert.equal(charge.amountMinor, amountMinor);
    assert.equal(charge.authorizationId, initialPayment.subscription_id);
    const payment = await settleDodoFixtureCharge(stateDir, pending.operationId);
    await deliver(payment);
    assert.equal((await readState()).pending, undefined);
  }

  // Only fixture dates move. The production worker still creates, submits,
  // verifies and applies the charge against the same provider authorization.
  async function makeBoundaryDue() {
    const end = new Date(Date.now() - 1000);
    end.setUTCDate(Math.min(end.getUTCDate(), 28));
    const start = utcMonthBoundary(end, -1);
    assert.equal(+utcMonthBoundary(start, 1), +end, 'Fixture must use a contiguous UTC month.');
    await users.updateOne({ authSubject: subject }, { $set: {
      'localBilling.paidThrough.start': start, 'localBilling.paidThrough.end': end,
      'billingAccount.postpaidUsage.anchorAt': start, 'billingAccount.postpaidUsage.cycle': { start, end },
      'billingAccount.postpaidUsage.nextCheckAt': end,
    } });
    return end;
  }

  await collect('threshold', 500);
  assert.equal((await readState()).outstandingMicros, 3_000_000);
  assert.deepEqual((await readUser()).localBilling.paidThrough, paid.localBilling.paidThrough);
  const end = await makeBoundaryDue();
  await collect('renewal', 1300);
  assert.deepEqual((await readState()).cycle, { start: end, end: utcMonthBoundary(end, 1) });
  assert.equal((await readState()).outstandingMicros, 0);
  assert.equal(Object.keys((await readState()).receipts).length, 2);

  assert.equal((await request('/api/billing/subscription/cancel', {}, token)).status, 200);
  assert.equal((await status()).usageReady, true);
  await makeBoundaryDue();
  await runWorker(minuteWorker);
  assert.equal((await readUser()).localBilling.state, 'ended');
  assert.ok((await readState()).closedAt);
  const replacement = await openCheckout('standard', token, true);
  await deliver(await settleDodoFixtureCheckout(stateDir, replacement));
  assert.equal((await readUser()).localBilling.contractId, replacement);
  assert.equal((await status()).usageReady, true);

  assert.equal((await readUser(observerSubject)).planKey, 'free-trial');
  const lifetime = await openCheckout('lifetime', observerToken);
  await deliver(await settleDodoFixtureCheckout(stateDir, lifetime));
  const ownership = await readUser(observerSubject);
  assert.equal(ownership.localBilling.source, 'lifetime');
  assert.equal((await status(observerToken)).usageReady, false);
  const setup = await request('/api/billing/settings', { allowOverage: true }, observerToken, { method: 'PATCH' });
  assert.equal(setup.status, 200);
  const authorization = await settleDodoFixtureCheckout(stateDir, (await setup.json()).operationId);
  assert.equal(authorization.total_amount, 0, 'Lifetime usage setup authorizes a payment method.');
  await deliver(authorization);
  assert.equal((await status(observerToken)).usageReady, true);
  assert.equal((await readUser(observerSubject)).billingAccount.postpaidUsage.baseMinor, 0);
  assert.equal((await readUser()).localBilling.contractId, replacement);
}
