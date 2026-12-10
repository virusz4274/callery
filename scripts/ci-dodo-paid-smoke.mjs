import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '../src/lib/billing/catalog.ts';
import { readOfferPublication } from '../src/lib/billing/offer-catalog.ts';
import { utcMonthBoundary } from '../src/lib/billing/calendar.ts';
import { dodoFixture, listDodoFixtureCharges, readDodoFixtureCharge, settleDodoFixtureCharge, settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';
import { assertPaidDodoBillingUi, withDodoFixtureBrowser } from './ci-dodo-billing-ui.mjs';
import { assertDodoAdminCatalogUi } from './ci-dodo-admin-ui.mjs';
import { assertDodoIncludedStorage, createDodoRecordingUploader } from './ci-dodo-storage-smoke.mjs';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';

const allowance = { storageBytes: 2 * 1024 ** 3, transcriptionSeconds: 3600 };
const packFixture = { key: 'archive', name: 'Archive pack', storageBytes: 1024 ** 3, amountMinor: 400 };
const packBaseBytes = 1;
const minuteWorker = '/api/cron/process-postpaid-usage';
const purchasePath = operationId => '/api/billing/purchases/' + operationId;

export function assertPaidDodoBilling({ browser, ...fixtures }) {
  return withDodoFixtureBrowser(browser, '/admin/plans', page => exercisePaidDodoBilling({ ...fixtures, page }));
}

async function exercisePaidDodoBilling({ db, request, subject, token, observerToken, observerSubject, packToken, packSubject, page, storage, audio }) {
  const stateDir = process.env.CALLERY_DODO_PAID_SMOKE_STATE_DIR;
  const cronSecret = process.env.CRON_SECRET;
  assert.ok(stateDir && path.isAbsolute(stateDir) && cronSecret && new Set([token, observerToken, packToken]).size === 3);
  assert.equal(new Set([subject, observerSubject, packSubject]).size, 3);
  assert.match(db.databaseName, /^callery_api_[a-f0-9]{32}$/);
  const scope = { provider: 'dodo', environment: 'test', merchantAccount: dodoFixture.businessId };
  const users = db.collection('users');
  const inbox = db.collection('billing_provider_event_inbox');
  const readUser = (owner = subject) => users.findOne({ authSubject: owner });
  const readState = async owner => (await readUser(owner)).billingAccount.postpaidUsage;
  const tariff = { storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' };
  const draft = {
    offers: [
      { key: 'standard', name: 'Standard', description: 'Monthly acceptance fixture', features: [], interval: 'month',
        amountMinor: 1000, storageBytes: allowance.storageBytes, weightedSeconds: allowance.transcriptionSeconds, ...tariff, postpaid: true },
      { key: 'pro', name: 'Pro', description: 'Storage pack acceptance fixture', features: [], interval: 'month',
        amountMinor: 1000, storageBytes: packBaseBytes, weightedSeconds: allowance.transcriptionSeconds, ...tariff, postpaid: true },
      { key: 'lifetime', name: 'Lifetime', description: 'Lifetime acceptance fixture', features: [], interval: 'lifetime',
        amountMinor: 4000, storageBytes: 0, weightedSeconds: 0, ...tariff, postpaid: true, lifetimeUsageProductId: dodoFixture.lifetimeUsageProductId },
    ],
    bindings: [{ key: 'standard', productId: dodoFixture.baseProductId }, { key: 'pro', productId: dodoFixture.proProductId },
      { key: 'lifetime', productId: dodoFixture.lifetimeProductId }],
    storageAddons: [packFixture],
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
  assert.deepEqual(Object.fromEntries(snapshot.pricing.plans.map(plan => [plan.key, plan.price])), { standard: 10, pro: 10, lifetime: 40 });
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
  const setOverage = async (session, allowOverage) => {
    assert.equal((await request('/api/billing/settings', { allowOverage }, session, { method: 'PATCH' })).status, 200);
  };

  async function earnTranscriptionOverage(owner, amountMinor = 1100, recording = 'first') {
    const user = await readUser(owner);
    const priorOutstanding = user.billingAccount.postpaidUsage.outstandingMicros;
    const hook = registerHooks({ resolve(specifier, context, nextResolve) {
      return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : nextResolve(specifier, context);
    } });
    try {
      const { createTranscriptionReceipt, settleCanonicalTranscription } = await import('../src/lib/billing-runtime/transcription-receipt.ts');
      const weightedSeconds = user.localBilling.allowance.transcriptionSeconds + amountMinor * 4 * 15;
      const { model, multiplier } = MANAGED_TRANSCRIPTION_PROVIDERS.elevenlabs;
      const receipt = await createTranscriptionReceipt(user, `acceptance-transcription-${owner}-${recording}`, 'test-attempt',
        'elevenlabs', model, weightedSeconds / multiplier, 1024, db);
      assert.equal(receipt.retailMicros, amountMinor * 10_000);
      const delivery = { ...receipt, readyAt: new Date() };
      await settleCanonicalTranscription(owner, delivery, db);
      await settleCanonicalTranscription(owner, delivery, db);
    } finally { hook.deregister(); }
    assert.equal((await readState(owner)).outstandingMicros, priorOutstanding + amountMinor * 10_000);
  }

  async function submitCollection(kind, amountMinor, owner, authorizationId) {
    await runWorker(minuteWorker);
    const { pending } = await readState(owner);
    assert.equal(pending.kind, kind);
    const charge = await readDodoFixtureCharge(stateDir, pending.operationId);
    assert.equal(charge.amountMinor, amountMinor);
    assert.equal(charge.authorizationId, authorizationId);
    return pending;
  }

  async function settleCollection(pending, owner) {
    const payment = await settleDodoFixtureCharge(stateDir, pending.operationId);
    await deliver(payment);
    assert.equal((await readState(owner)).pending, undefined);
    assert.equal(Object.values((await readState(owner)).receipts).filter(receipt => receipt.operationId === pending.operationId).length, 1);
  }

  async function collect(kind, amountMinor, owner = subject, authorizationId = initialPayment.subscription_id) {
    const pending = await submitCollection(kind, amountMinor, owner, authorizationId);
    await settleCollection(pending, owner);
  }

  // Only fixture dates move. The production worker still creates, submits,
  // verifies and applies the charge against the same provider authorization.
  async function makeBoundaryDue(owner = subject) {
    const end = new Date(Date.now() - 1000);
    end.setUTCDate(Math.min(end.getUTCDate(), 28));
    const start = utcMonthBoundary(end, -1);
    assert.equal(+utcMonthBoundary(start, 1), +end, 'Fixture must use a contiguous UTC month.');
    const { source, scheduledStorageAddon } = (await readUser(owner)).localBilling;
    await users.updateOne({ authSubject: owner }, { $set: {
      ...(source === 'subscription' ? { 'localBilling.paidThrough.start': start, 'localBilling.paidThrough.end': end } : {}),
      'billingAccount.postpaidUsage.anchorAt': start, 'billingAccount.postpaidUsage.cycle': { start, end },
      'billingAccount.postpaidUsage.nextCheckAt': end,
      ...(scheduledStorageAddon ? { 'localBilling.scheduledStorageAddon.effectiveAt': end } : {}),
      ...(source === 'lifetime' || scheduledStorageAddon ? { 'localBilling.usageAnchorAt': start } : {}),
    } });
    return end;
  }

  await setOverage(token, true);
  assert.equal((await status()).postpaidOverage.thresholdMinor, 800);
  await earnTranscriptionOverage(subject);
  await collect('threshold', 800);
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
  assert.equal((await status(observerToken)).postpaidOverage.thresholdMinor, 5_000);
  const setup = await request('/api/billing/settings', { allowOverage: true }, observerToken, { method: 'PATCH' });
  assert.equal(setup.status, 200);
  const authorization = await settleDodoFixtureCheckout(stateDir, (await setup.json()).operationId);
  assert.equal(authorization.total_amount, 0, 'Lifetime usage setup authorizes a payment method.');
  await deliver(authorization);
  assert.equal((await status(observerToken)).usageReady, true);
  assert.equal((await readUser(observerSubject)).billingAccount.postpaidUsage.baseMinor, 0);
  assert.equal((await readUser()).localBilling.contractId, replacement);
  for (let recording = 1; recording <= 4; recording++) await earnTranscriptionOverage(observerSubject, 1000, recording);
  await runWorker(minuteWorker);
  assert.deepEqual(await listDodoFixtureCharges(stateDir, authorization.subscription_id), [], 'Lifetime waits at USD 40 before a billing boundary.');
  await earnTranscriptionOverage(observerSubject, 1000, 'fifth');
  await collect('threshold', 5_000, observerSubject, authorization.subscription_id);
  await earnTranscriptionOverage(observerSubject, 750, 'monthly-remainder');
  const belowLifetimeMinimum = (await status(observerToken)).postpaidOverage;
  assert.equal(belowLifetimeMinimum.unpaidMinor, 750);
  assert.equal(belowLifetimeMinimum.nextChargeMinor, 0);
  const carryEnd = await makeBoundaryDue(observerSubject);
  await runWorker(minuteWorker);
  const carried = await readState(observerSubject);
  assert.equal(carried.outstandingMicros, 7_500_000);
  assert.deepEqual(carried.cycle, { start: carryEnd, end: utcMonthBoundary(carryEnd, 1) });
  assert.equal((await listDodoFixtureCharges(stateDir, authorization.subscription_id)).length, 1);
  await earnTranscriptionOverage(observerSubject, 50, 'monthly-minimum');
  assert.equal((await status(observerToken)).postpaidOverage.nextChargeMinor, 800);
  await makeBoundaryDue(observerSubject);
  await collect('renewal', 800, observerSubject, authorization.subscription_id);
  assert.equal((await readState(observerSubject)).outstandingMicros, 0);

  const packInitial = await openCheckout('pro', packToken);
  const packPayment = await settleDodoFixtureCheckout(stateDir, packInitial);
  assert.equal(packPayment.total_amount - packPayment.tax, 1000);
  await deliver(packPayment);
  const packAuthorization = packPayment.subscription_id;
  const packStatus = async () => (await status(packToken)).storageAddons;
  const { tiers: [tier], effectiveBytes } = await packStatus();
  assert.deepEqual(tier, { ...packFixture, version: tier.version });
  assert.equal(effectiveBytes, packBaseBytes);

  async function schedulePack(version) {
    const current = await packStatus();
    assert.equal(current.canSelect, true);
    const response = await request('/api/billing/storage-addon', {
      version, expectedRenewalAt: current.renewalAt, expectedChangeId: current.scheduled?.id ?? null,
    }, packToken, { method: 'PATCH' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
    return (await packStatus()).scheduled;
  }

  const uploader = await createDodoRecordingUploader({ request, token: packToken, audio, key: 'acceptance-dodo-pack-upload',
    name: 'dodo-pack-recording.wav', scopes: ['recordings:upload', 'recordings:download'] });
  const assertQuotaBlocked = async key => {
    const response = await uploader.submit(key);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'storage_quota_exceeded');
  };
  await assertQuotaBlocked('acceptance-dodo-pack-before');
  const scheduled = await schedulePack(tier.version);
  assert.deepEqual(scheduled.tier, tier);
  assert.equal(scheduled.effectiveAt, (await packStatus()).renewalAt);
  await assertQuotaBlocked('acceptance-dodo-pack-scheduled');
  assert.deepEqual(await listDodoFixtureCharges(stateDir, packAuthorization), [], 'Scheduling must not submit a separate payment.');

  await setOverage(packToken, true);
  await earnTranscriptionOverage(packSubject);
  const packThreshold = await submitCollection('threshold', 800, packSubject, packAuthorization);
  assert.equal(packThreshold.storageAddon, undefined);
  await settleCollection(packThreshold, packSubject);
  assert.equal((await readState(packSubject)).outstandingMicros, 3_000_000);
  await setOverage(packToken, false);
  const packEnd = await makeBoundaryDue(packSubject);
  const packedRenewal = await submitCollection('renewal', 1700, packSubject, packAuthorization);
  assert.deepEqual(packedRenewal.storageAddon, tier);
  assert.equal(packedRenewal.storageAddonChangeId, scheduled.id);
  assert.equal((await readUser(packSubject)).localBilling.paidThrough.storageAddon, undefined);
  await settleCollection(packedRenewal, packSubject);
  const paidPack = await packStatus();
  assert.deepEqual(paidPack.active, tier);
  assert.equal(paidPack.effectiveBytes, packBaseBytes + packFixture.storageBytes);
  assert.equal(paidPack.scheduled, undefined);
  assert.equal(paidPack.renewalAt, utcMonthBoundary(packEnd, 1).toISOString());
  const packedReceipt = (await status(packToken)).postpaidOverage.receipts.find(receipt => receipt.operationId === packedRenewal.operationId);
  assert.deepEqual([packedReceipt.baseMinor, packedReceipt.storageAddonMinor, packedReceipt.usageMinor], [1000, 400, 300]);

  const uploaded = await uploader.submit();
  assert.equal(uploaded.status, 201);
  const { data: recording } = await uploaded.json();
  const replay = await uploader.submit();
  assert.equal(replay.status, 201);
  assert.deepEqual((await replay.json()).data, recording);
  assert.equal((await readUser(packSubject)).storageUsed, audio.length);
  assert.equal(await db.collection('recordings').countDocuments({ authSubject: packSubject }), 1);
  assert.equal((await readState(packSubject)).outstandingMicros, 0);

  const removal = await schedulePack(null);
  assert.equal(removal.tier, null);
  assert.deepEqual((await packStatus()).active, tier, 'Scheduled removal keeps the currently paid capacity.');
  await makeBoundaryDue(packSubject);
  const plainRenewal = await submitCollection('renewal', 1000, packSubject, packAuthorization);
  assert.equal(plainRenewal.storageAddon, undefined);
  assert.equal(plainRenewal.storageAddonChangeId, removal.id);
  await settleCollection(plainRenewal, packSubject);
  const removedPack = await packStatus();
  assert.equal(removedPack.active, undefined);
  assert.equal(removedPack.scheduled, undefined);
  assert.equal(removedPack.effectiveBytes, packBaseBytes);
  assert.equal((await readUser(packSubject)).storageUsed, audio.length);
  await assertQuotaBlocked('acceptance-dodo-pack-removed');
  const download = await request(`/api/v1/recordings/${recording.recordingId}/download`, undefined, uploader.secret);
  assert.equal(download.status, 200);
  const { data: { url } } = await download.json();
  assert.equal(new URL(url).origin, new URL(process.env.VOSIFT_TEST_STORAGE_ENDPOINT).origin);
  const playback = await fetch(url, { redirect: 'error' });
  assert.equal(playback.status, 200);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), audio);
  const objects = await storage.client.send(new ListObjectsV2Command({ Bucket: storage.bucket }));
  assert.equal(objects.Contents?.length, 2, 'Only the Standard and Pro WAV recordings may remain in the bucket.');
  const charges = await listDodoFixtureCharges(stateDir, packAuthorization);
  assert.deepEqual(new Set(charges.map(charge => charge.operationId)),
    new Set([packThreshold.operationId, packedRenewal.operationId, plainRenewal.operationId]));
}
