import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { offerPublicationInput, readOfferPublication } from '../src/lib/billing/offer-catalog.ts';
import { dodoFixture, refundDodoFixtureWallet, settleDodoFixtureCheckout } from './dodo-acceptance-transport.mjs';
import { assertPaidDodoBillingUi, withDodoFixtureBrowser } from './ci-dodo-billing-ui.mjs';
import { assertDodoAdminCatalogUi } from './ci-dodo-admin-ui.mjs';
import { assertAutomaticDodoBilling } from './ci-dodo-automatic-smoke.mjs';
import { assertEarlyDodoRenewal } from './ci-dodo-renewal-smoke.mjs';
import { assertDodoIncludedStorage } from './ci-dodo-storage-smoke.mjs';
import { assertDodoTerminalSubscription } from './ci-dodo-terminal-smoke.mjs';
import { dodoFixtureWebhook } from './ci-dodo-webhook.mjs';

const purchasePath = operationId => '/api/billing/purchases/' + operationId;
const statusPath = '/api/billing/status';
const monthlyAllowance = { storageBytes: 2 * 1024 ** 3, transcriptionSeconds: 3600 };

/** Drive a disposable app through its public billing routes under a synthetic provider. */
export function assertPaidDodoBilling({ browser, ...fixtures }) {
  return withDodoFixtureBrowser(browser, '/admin/plans', page => exercisePaidDodoBilling({ ...fixtures, page }));
}

async function exercisePaidDodoBilling({ db, request, subject, token, observerToken, observerSubject, observerBrowser, page, storage, audio }) {
  const stateDir = process.env.CALLERY_DODO_PAID_SMOKE_STATE_DIR;
  const { DODO_PAYMENTS_WEBHOOK_KEY: webhookKey, CRON_SECRET: cronSecret } = process.env;
  assert.ok(stateDir && path.isAbsolute(stateDir) && webhookKey && cronSecret, 'Select the isolated Dodo fixture state and webhook and worker credentials.');
  assert.match(db.databaseName, /^vosift_api_[a-f0-9]{32}$/);
  assert.ok(observerToken && observerToken !== token, 'Use a second authenticated fixture for ownership checks.');
  const { businessId: merchantAccount, baseProductId } = dodoFixture;
  const scope = { provider: 'dodo', environment: 'test', merchantAccount };
  const users = db.collection('users');
  const inbox = db.collection('billing_provider_event_inbox');
  const paymentClaims = db.collection('billing_provider_payment_claims');
  const user = () => users.findOne({ authSubject: subject });

  // The driver uses real neutral usage admission and settlement for accepted audio.
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : next(specifier, context);
  } });
  try {
    const draft = { offers: [{ key: 'standard', name: 'Standard', description: 'Paid acceptance fixture', features: [],
      interval: 'month', amountMinor: 1000, storageBytes: monthlyAllowance.storageBytes, weightedSeconds: monthlyAllowance.transcriptionSeconds,
      storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }], bindings: [{ key: 'standard', productId: baseProductId }] };
    const publicationAudits = db.collection('admin_logs').find({ action: 'PLAN_UPDATE', 'details.purpose': 'local_offer_publication' });
    await assertDodoAdminCatalogUi(page, draft, async () => {
      assert.equal(await readOfferPublication(db, scope), null, 'A mismatched provider price must not publish the catalog.');
      assert.equal(await db.collection('billing_offer_publications').countDocuments(), 0);
      assert.equal(await db.collection('billing_offer_pointers').countDocuments(), 0);
      assert.equal(await db.collection('admin_logs').countDocuments({ 'details.purpose': 'local_offer_publication' }), 0);
    });
    const publication = await readOfferPublication(db, scope);
    const actor = (await user())._id.toString();
    assert.ok(publication, 'The admin browser must activate the verified offer publication.');
    assert.equal(publication.publishedBy, actor);
    assert.deepEqual(offerPublicationInput(publication), draft);
    const audit = await publicationAudits.toArray();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].adminId, actor);
    assert.equal(audit[0].targetId, publication._id);
    assert.equal(audit[0].targetType, 'PLAN');
    assert.deepEqual(audit[0].details, { purpose: 'local_offer_publication', provider: 'dodo', environment: 'test', publicationId: publication._id });

    const pricing = await request('/pricing');
    assert.equal(pricing.status, 200);
    assert.match(await pricing.text(), /data-plan-key="standard"/, 'Published Dodo offers must appear through app pricing.');
    const pricingExport = await request('/api/public/pricing');
    assert.equal(pricingExport.status, 200, 'Published Dodo offers must appear in the public pricing export.');
    const snapshot = await pricingExport.json();
    assert.equal(snapshot.sourceAppOrigin, dodoFixture.appOrigin);
    assert.deepEqual(snapshot.pricing.plans.map(({ key, price, available }) => ({ key, price, available })),
      [{ key: 'standard', price: 10, available: true }]);
    assert.equal(JSON.stringify(snapshot).includes(baseProductId), false, 'The website snapshot must contain only public terms.');
    const offer = publication.offers[0];
    const status = async () => {
      const response = await request(statusPath, undefined, token);
      assert.equal(response.status, 200);
      return response.json();
    };
    const runWorker = async () => {
      const response = await request('/api/cron/process-usage', undefined, cronSecret);
      assert.equal(response.status, 200, 'The isolated billing worker must reconcile successfully.');
      const summary = await response.json();
      assert.equal(summary.provider.collectionStatus, 'ready');
      assert.equal(summary.provider.reversalDiscovery.failed, 0);
      assert.equal(summary.provider.purchases.failed, 0);
      assert.equal(summary.provider.events.retried, 0);
      assert.equal(summary.provider.events.review, 0);
    };
    const openCheckout = async (route, body) => {
      const response = await request(route, body, token);
      assert.equal(response.status, 200);
      const purchase = await response.json();
      assert.equal(new URL(purchase.url).origin, 'https://test.checkout.dodopayments.com');
      assert.equal(purchase.status, 'checkout_ready');
      assert.match(purchase.operationId, /^[a-f0-9-]{36}$/);
      const repeated = await request(route, body, token);
      assert.equal(repeated.status, 200);
      assert.deepEqual(await repeated.json(), purchase, 'An open purchase must be reused.');
      return purchase.operationId;
    };
    const enqueueDelivery = async ({ paymentId, refundId }, checkRejections = false) => {
      const eventId = `acceptance_${refundId || paymentId}`;
      const { event, raw, send } = dodoFixtureWebhook(request, eventId, refundId ? 'refund.succeeded' : 'payment.succeeded',
        { payment_id: paymentId, ...(refundId ? { refund_id: refundId } : {}) });
      if (checkRejections) {
        const wrong = JSON.stringify({ ...event, data: { ...event.data, brand_id: 'another_brand' } });
        assert.equal((await send(JSON.stringify(event), raw)).status, 401, 'Changing the signed bytes must fail.');
        assert.equal((await send(wrong)).status, 401, 'A different brand must not enqueue a signed event.');
        assert.equal(await inbox.countDocuments({ 'event.eventId': eventId }), 0);
      }
      const duplicate = async () => assert.deepEqual((await Promise.all([send(), send()]))
        .map(response => response.status), [204, 204]);
      await duplicate();
      const query = { 'event.eventId': eventId };
      assert.equal(await inbox.countDocuments(query), 1);
      const saved = await inbox.findOne(query);
      assert.equal(saved.status, 'pending');
      const payment = { ...scope, kind: 'payment', id: paymentId };
      assert.deepEqual(saved.event.resource, refundId ? { ...scope, kind: 'refund', id: refundId } : payment);
      if (refundId) {
        assert.deepEqual(saved.event.relatedPayment, payment);
        assert.equal(saved.event.reversalStatus, 'reversed');
      }
      return { duplicate, query };
    };
    const verifyPaidPurchase = async (operationId, delivery, claims) => {
      const response = await request(purchasePath(operationId), undefined, token);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'paid');
      assert.equal((await request(purchasePath(operationId), undefined, observerToken)).status, 404,
        'Another signed-in customer cannot inspect a purchase.');
      assert.equal((await inbox.findOne(delivery.query)).status, 'processed');
      assert.equal(await paymentClaims.countDocuments({ fulfilledAt: { $exists: true } }), claims);
    };

    assert.equal((await status()).collection, 'ready');
    const baseOperation = await openCheckout('/api/billing/checkout', { planKey: offer.planKey, catalogVersion: offer.catalogVersion });
    await runWorker();
    assert.equal((await status()).usageReady, false, 'An unpaid checkout must not grant the plan.');
    assert.equal((await user()).planKey, 'free-trial');
    const basePayment = await settleDodoFixtureCheckout(stateDir, 'subscription');
    assert.equal(basePayment.operationId, baseOperation);
    const baseDelivery = await enqueueDelivery(basePayment, true);
    assert.equal((await user()).localBilling, undefined, 'Verification must occur after the event is durably queued.');
    assert.equal(await paymentClaims.countDocuments(), 0);
    await runWorker();
    await verifyPaidPurchase(baseOperation, baseDelivery, 1);
    const paid = await user();
    assert.equal(paid.localBilling.contractId, baseOperation);
    assert.deepEqual(paid.localBilling.allowance, monthlyAllowance);
    assert.equal(paid.storageAllocation, monthlyAllowance.storageBytes);
    assert.equal(paid.transcriptionAllocation, monthlyAllowance.transcriptionSeconds);
    assert.equal(paid.billingSettings.allowOverage, false);
    const paidStatus = await status();
    assert.equal(paidStatus.usageReady, true);
    assert.equal(paidStatus.subscription.paidThrough, paid.localBilling.paidThrough.end.toISOString());
    assert.equal(paidStatus.prepaid.fundedMicros, 0);
    const storedBytes = await assertDodoIncludedStorage({ db, request, subject, token, storage, audio });

    const walletOperation = await openCheckout('/api/billing/usage-topup', { amountMinor: 500 });
    await runWorker();
    assert.equal((await status()).prepaid.availableMicros, 0, 'Pending wallet money must stay unavailable.');
    const walletPayment = await settleDodoFixtureCheckout(stateDir, 'wallet_topup');
    assert.equal(walletPayment.operationId, walletOperation);
    const walletDelivery = await enqueueDelivery(walletPayment);
    assert.equal((await status()).prepaid.fundedMicros, 0);
    await runWorker();
    await verifyPaidPurchase(walletOperation, walletDelivery, 2);
    await baseDelivery.duplicate();
    await walletDelivery.duplicate();
    await runWorker();
    await verifyPaidPurchase(walletOperation, walletDelivery, 2);
    const { autoTopup, ...balance } = (await status()).prepaid;
    assert.deepEqual(balance, { fundedMicros: 5_000_000, spentMicros: 0, reservedMicros: 0, availableMicros: 5_000_000 });
    assert.equal(autoTopup.enabled, false);
    assert.equal((await user()).billingSettings.allowOverage, false);
    assert.deepEqual((await user()).localBilling, paid.localBilling, 'Wallet funding must preserve the paid plan and allowance.');
    const statement = await request('/api/billing/usage-statement', undefined, token);
    assert.equal(statement.status, 200);
    const { entries } = await statement.json();
    assert.deepEqual(entries.map(({ kind, amountMicros }) => ({ kind, amountMicros })), [{ kind: 'wallet_funded', amountMicros: 5_000_000 }]);
    assert.equal((await request('/api/billing/usage-statement', undefined, observerToken)).status, 404);

    await assertPaidDodoBillingUi(page, storedBytes);
    assert.equal((await user()).billingSettings.allowOverage, false);

    const refund = await refundDodoFixtureWallet(stateDir);
    assert.equal(refund.paymentId, walletPayment.paymentId);
    const refundDelivery = await enqueueDelivery(refund);
    assert.equal((await status()).prepaid.availableMicros, 5_000_000, 'A delivery alone does not update wallet accounting.');
    await runWorker();
    await refundDelivery.duplicate();
    await runWorker();
    assert.equal((await inbox.findOne(refundDelivery.query)).status, 'processed');
    assert.equal(await inbox.countDocuments(refundDelivery.query), 1);
    assert.equal(await paymentClaims.countDocuments({ fulfilledAt: { $exists: true } }), 2);
    const { autoTopup: refundAutoTopup, ...afterRefund } = (await status()).prepaid;
    assert.deepEqual(afterRefund, { fundedMicros: 0, spentMicros: 0, reservedMicros: 0, availableMicros: 0 });
    assert.equal(refundAutoTopup.enabled, false);
    const refundedAccount = (await user()).localBilling;
    const { reversalReviews, ...refundedSubscription } = refundedAccount;
    assert.deepEqual(reversalReviews ?? {}, {}, 'A verified unused-wallet refund must clear without a review hold.');
    assert.deepEqual(refundedSubscription, paid.localBilling, 'Returning wallet principal must preserve the subscription.');
    const returned = await request('/api/billing/usage-statement', undefined, token);
    assert.equal(returned.status, 200);
    const { entries: returnedEntries } = await returned.json();
    assert.deepEqual(returnedEntries.map(({ kind, amountMicros, otherReversedMicros }) => ({ kind, amountMicros, otherReversedMicros })),
      [{ kind: 'wallet_funded', amountMicros: 5_000_000, otherReversedMicros: 5_000_000 }]);

    const { createTranscriptionReceipt, settleCanonicalTranscription } = await import('../src/lib/billing-runtime/transcription-receipt.ts');
    const spendWalletBlock = async block => {
      assert.ok(block === 1 || block === 2);
      const included = block === 1 ? monthlyAllowance.transcriptionSeconds : 0;
      const weightedSeconds = included + 30_000;
      // The synthetic ElevenLabs work uses the normal usage admission and settlement paths.
      const receipt = await createTranscriptionReceipt(await user(), `acceptance-transcription-${block}`, 'test-attempt', 'elevenlabs',
        'scribe_v2', weightedSeconds / 5, 1024, db);
      assert.equal(receipt.consumedSeconds, weightedSeconds);
      assert.equal(receipt.includedSeconds, included);
      assert.equal(receipt.retailMicros, 5_000_000);
      const held = (await status()).prepaid;
      assert.equal(held.availableMicros, 0);
      assert.equal(held.reservedMicros, 5_000_000);
      await settleCanonicalTranscription(subject, receipt, db);
      await settleCanonicalTranscription(subject, receipt, db);
      const settled = (await status()).prepaid;
      assert.equal(settled.spentMicros, block * 5_000_000);
      assert.equal(settled.reservedMicros, 0);
    };
    await assertAutomaticDodoBilling({ db, request, subject, token, stateDir, spendWalletBlock });
    assert.deepEqual((await user()).localBilling, refundedAccount, 'Automatic usage funding must preserve base subscription terms.');
    const currentContract = await assertEarlyDodoRenewal({ db, request, subject, token, stateDir });

    const cancelPath = '/api/billing/subscription/cancel';
    for (let attempt = 0; attempt < 2; attempt++) {
      const cancellation = await request(cancelPath, {}, token);
      assert.equal(cancellation.status, 200);
      assert.deepEqual(await cancellation.json(), { cancelAtPeriodEnd: true });
    }
    const scheduled = await status();
    assert.equal(scheduled.usageReady, true, 'Canceling renewal must preserve already-paid service.');
    assert.equal(scheduled.subscription.cancelAtPeriodEnd, true);
    assert.equal(scheduled.subscription.paidThrough, paidStatus.subscription.paidThrough);
    assert.deepEqual((await user()).localBilling, { ...currentContract, cancelAtPeriodEnd: true });
    const activeBefore = await user();
    await assertDodoTerminalSubscription({ db, request, subject: observerSubject, token: observerToken, browser: observerBrowser, stateDir, offer });
    const activeAfter = await user();
    assert.deepEqual(activeAfter.localBilling, activeBefore.localBilling);
    assert.equal(activeAfter.storageUsed, activeBefore.storageUsed);
    assert.equal(activeAfter.transcriptionUsed, activeBefore.transcriptionUsed);
    assert.deepEqual((await status()).prepaid, scheduled.prepaid);
  } finally { hook.deregister(); }
}
