import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { managedLaunchOfferDraft, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type PaymentSnapshot, type PostpaidAuthorizationSnapshot } from '@/lib/billing/providers/contract';
import { retainedStoragePreview } from '@/lib/billing/storage-preview';
import { testProductIds, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { startDodoPlanCheckout } from './customer-routing';
import { loadConfiguredDodoRuntime } from './dodo-config';
import { claimFounderAccess, founderAccess, founderSalesReview, founderTerms, inviteFounderBuyer,
    readFounderSales, revokeFounderInvitation, setFounderMode, waiveFounderAccessFee } from './founder-sales';
import { visiblePlans } from './offer-views';
import { lifetimeUsageCovers } from '@/lib/billing/local-account';
import { financialAccountSnapshot } from './local-account-closeout';
import { reconcilePostpaidAuthorization, startPostpaidLifetimeSetup, sweepPostpaidLifetimeSetup } from './postpaid-lifetime';

const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'test-merchant' } as const;
const urls = { success: 'https://app.example.test/settings', cancel: 'https://app.example.test/settings' };

async function setup() {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const rows = memory.collection('billing_provider_purchases');
    Object.assign(rows, { createIndexes: async () => [] });
    const user = userFixture({ authSubject: new ObjectId().toHexString() });
    const other = userFixture({ authSubject: new ObjectId().toHexString(), email: 'other@example.test' });
    for (const buyer of [user, other]) {
        memory.collection('users').values.push({ ...buyer });
        memory.collection('user').values.push({ _id: new ObjectId(buyer.authSubject), email: buyer.email, emailVerified: true });
    }
    const draft = prepareOfferPublication(managedLaunchOfferDraft(testProductIds), scope);
    const publication = await publishOfferCatalog(db, draft, null, 'admin', async () => {});
    const terms = founderTerms(publication)!;
    const runtime = await loadConfiguredDodoRuntime(db, {
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'test-brand',
        DODO_PAYMENTS_API_KEY: 'dodo_test_fixture', DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
        NEXT_PUBLIC_APP_URL: 'https://app.example.test', DODO_PAYMENTS_MODE: 'test', DODO_PAYMENTS_COLLECTION_ENABLED: 'true',
    });
    assert.ok(runtime);
    assert.equal(runtime.collectionStatus, 'ready');
    const submissions: string[] = [];
    runtime.adapter.startCheckout = async request => {
        submissions.push(request.operationId);
        assert.equal(request.purpose, 'lifetime');
        assert.equal(request.price.amountMinor, 20_000);
        return { checkout: externalReference(scope, 'checkout', request.operationId), redirectUrl: 'https://checkout.example.test/session' };
    };
    const checkout = (subject = user.authSubject) => startDodoPlanCheckout(subject, 'lifetime', terms.catalogVersion, urls, db, async () => runtime);
    const review = () => founderSalesReview(db, scope, publication);
    const inviteOnly = async () => {
        await setFounderMode(db, scope, null, 'invite', 'admin');
        return (await review()).revision!;
    };
    const plans = async (buyer?: typeof user) => (await visiblePlans(db, publication, true, buyer)).map(plan => plan.key);
    return { db, memory, user, other, terms, publication, runtime, submissions, checkout, review, inviteOnly, plans, rows };
}

test('published Founder stays closed until an administrator opens sales, with isolated environment and stale update protection', async () => {
    const { db, user, plans, terms, rows, checkout, review } = await setup();
    assert.deepEqual(await plans(), ['standard', 'pro']);
    assert.equal((await review()).revision, null);
    await assert.rejects(checkout(), /unavailable/);
    await setFounderMode(db, scope, null, 'public', 'admin');
    assert.deepEqual(await plans(), ['standard', 'pro', 'lifetime']);
    const stale = await founderAccess(db, scope, terms, user);
    assert.ok(stale);
    await setFounderMode(db, scope, (await review()).revision, 'closed', 'admin');
    await assert.rejects(setFounderMode(db, scope, null, 'public', 'admin'), /changed/);
    await assert.rejects(claimFounderAccess(db, scope, user, stale), /changed/);
    assert.equal((await readFounderSales(db, { ...scope, environment: 'live' })).mode, 'closed');
    assert.deepEqual(await plans(), ['standard', 'pro']);
    assert.deepEqual(await plans(user), ['standard', 'pro']);
    await assert.rejects(checkout(), /unavailable/);
    assert.equal(rows.values.length, 0);
    await setFounderMode(db, scope, (await review()).revision, 'public', 'admin');
    assert.equal((await checkout()).status, 'checkout_ready');
});

test('only one verified account can see and redeem a matching, unexpired Founder invitation', async () => {
    const { db, memory, user, other, terms, checkout, inviteOnly, plans, review } = await setup();
    const revision = await inviteOnly();
    await assert.rejects(inviteFounderBuyer(db, scope, revision, terms, user.email, 31, 'admin'), /duration/);
    await assert.rejects(inviteFounderBuyer(db, scope, revision, { ...terms, price: { ...terms.price, amountMinor: 100 } },
        user.email, 7, 'admin'), /\$200/);
    memory.collection('user').values[0].emailVerified = false;
    await assert.rejects(inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin'), /verified/);
    memory.collection('user').values[0].emailVerified = true;
    memory.user().disabled = true;
    await assert.rejects(inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin'), /verified/);
    memory.user().disabled = false;
    const invitation = await inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin');
    assert.equal((await review()).invitations[0].email, user.email);
    assert.deepEqual(await plans(), ['standard', 'pro']);
    assert.deepEqual(await plans(other), ['standard', 'pro']);
    await assert.rejects(checkout(other.authSubject), /unavailable/);
    assert.deepEqual(await plans(user), ['standard', 'pro', 'lifetime']);
    assert.equal(await founderAccess(db, scope, { ...terms, catalogVersion: 'changed' }, user), null);
    assert.equal(await founderAccess(db, scope, { ...terms, offer: { ...terms.offer, id: 'changed' } }, user), null);
    memory.collection('user').values[0].emailVerified = false;
    await assert.rejects(checkout(), /unavailable/);
    memory.collection('user').values[0].emailVerified = true;
    const stale = await founderAccess(db, scope, terms, user);
    assert.ok(stale);
    await memory.collection('billing_founder_sales').updateOne({}, { $set: { [`invitations.${invitation.account}.expiresAt`]: new Date(0) } });
    await assert.rejects(claimFounderAccess(db, scope, user, stale), /changed/);
    await assert.rejects(checkout(), /unavailable/);
    assert.equal((await review()).invitations[0].current, false);
});

test('revocation wins against an old claim, a later invitation has its own ID, and closing clears unused invitations', async () => {
    const { db, user, terms, checkout, inviteOnly, review } = await setup();
    const revision = await inviteOnly();
    const invite = () => inviteFounderBuyer(db, scope, revision, terms, user.email, 1, 'admin');
    const first = await invite();
    await assert.rejects(invite(), /previous/);
    const access = await founderAccess(db, scope, terms, user);
    assert.ok(access);
    await revokeFounderInvitation(db, scope, revision, first.account, first.id);
    await assert.rejects(checkout(), /unavailable/);
    const second = await invite();
    assert.notEqual(first.id, second.id);
    await assert.rejects(claimFounderAccess(db, scope, user, access), /changed/);
    await assert.rejects(revokeFounderInvitation(db, scope, revision, first.account, first.id), /changed/);
    await setFounderMode(db, scope, revision, 'closed', 'admin');
    assert.equal((await review()).invitations.length, 0);
    await assert.rejects(checkout(), /unavailable/);
});

test('duplicate attempts and closure reuse one issued checkout without affecting the existing usage product', async () => {
    const { db, user, terms, checkout, inviteOnly, review, submissions, rows, publication } = await setup();
    const revision = await inviteOnly();
    const invitation = await inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin');
    const first = await checkout();
    assert.equal(first.operationId, invitation.id);
    assert.equal(first.url, 'https://checkout.example.test/session');
    assert.deepEqual(await checkout(), first);
    assert.equal((await review()).invitations.length, 0);
    assert.equal((await review()).pending, 1);
    await assert.rejects(inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin'), /pending checkout/);
    await setFounderMode(db, scope, revision, 'closed', 'admin');
    assert.deepEqual(await checkout(), first);
    assert.deepEqual(founderTerms(publication)?.lifetimeUsageOffer, terms.lifetimeUsageOffer);
    await rows.updateOne({ _id: first.operationId }, { $unset: { activeSlot: '' }, $set: { status: 'canceled' } });
    await setFounderMode(db, scope, (await review()).revision, 'invite', 'admin');
    await assert.rejects(checkout(), /unavailable/);
    assert.equal((await review()).pending, 0);
    assert.deepEqual(submissions, [invitation.id]);
});

const usage = { storage: true, transcription: false, monthlyLimitMinor: 2000 };

test('fee waiver requires a verified trial, a distinct approver, a reason and no unresolved invitation or purchase', async () => {
    const { db, memory, checkout, user, terms, publication, inviteOnly, review } = await setup();
    const waive = () => waiveFounderAccessFee(db, scope, publication._id, user.email, 'Approved grant', 'admin');
    await assert.rejects(waiveFounderAccessFee(db, scope, publication._id, user.email, ' ', 'admin'), /reason/);
    await assert.rejects(waiveFounderAccessFee(db, scope, publication._id, user.email, 'Approved grant', user._id.toHexString()), /different/);
    await assert.rejects(waiveFounderAccessFee(db, scope, 'old-catalog', user.email, 'Approved grant', 'admin'), /Verify/);
    memory.collection('user').values[0].emailVerified = false;
    await assert.rejects(waive(), /verified/);
    memory.collection('user').values[0].emailVerified = true;
    memory.user().uploadReservations = { pending: 2 };
    await assert.rejects(waive(), /uploads/);
    delete memory.user().uploadReservations;
    const revision = await inviteOnly();
    await inviteFounderBuyer(db, scope, revision, terms, user.email, 7, 'admin');
    await assert.rejects(waive(), /invitation/);
    await checkout();
    await assert.rejects(waive(), /pending checkout/);
    assert.equal((await review()).pending, 1);
    assert.equal(memory.user().localBilling, undefined);
});

async function giftedSetup() {
    const fixture = await setup();
    const { db, memory, user, publication, runtime, terms, checkout, rows } = fixture;
    await setFounderMode(db, scope, null, 'closed', 'admin');
    const waive = () => waiveFounderAccessFee(db, scope, publication._id, user.email, 'Approved grant', 'admin');
    const grant = await waive();
    const profile = memory.user();
    assert.equal(profile.localBilling?.contractId, grant.contractId);
    assert.equal(profile.localBilling?.feeWaiver?.approvedBy, 'admin');
    assert.equal(profile.localBilling?.feeWaiver?.reason, 'Approved grant');
    assert.equal(profile.localBilling?.feeWaiver?.amountMinor, 20000);
    assert.equal(profile.localBilling?.initialPayment, undefined);
    assert.equal(profile.localBilling?.customer, undefined);
    assert.equal(profile.localBilling?.terms.price.amountMinor, 0);
    assert.deepEqual(profile.billingSettings, { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } });
    assert.equal(profile.storageAllocation, 0);
    assert.equal(profile.transcriptionAllocation, 0);
    assert.equal(lifetimeUsageCovers(profile.localBilling!), false);
    assert.equal(rows.values.length, 0);
    await assert.rejects(waive(), /trial/);
    await assert.rejects(checkout(), /already has billing/);
    const start = (preferences = usage) => startPostpaidLifetimeSetup(db, user.authSubject, urls, preferences, async () => runtime, retainedStoragePreview(profile)?.id);
    await assert.rejects(start({ ...usage, storage: false }), /Select paid/);
    await assert.rejects(start({ ...usage, monthlyLimitMinor: 0 }), /Select paid/);
    const adapter = runtime.adapter;
    assert.ok(adapter.postpaid);
    const hosted = externalReference(scope, 'checkout', 'setup-session');
    const payment = externalReference(scope, 'payment', 'zero-setup');
    const customer = externalReference(scope, 'customer', 'new-gift-customer');
    const authorization = externalReference(scope, 'authorization', 'gift-mandate');
    let submissions = 0;
    adapter.postpaid.startCheckout = async request => {
        submissions++;
        assert.deepEqual(request.customer, { email: user.email, name: user.name });
        assert.ok(request.founderSetupId && request.founderSetupId !== request.operationId);
        assert.equal(request.founderSetupId, profile.localBilling?.lifetimeUsageCheckout?.founderSetupId);
        assert.equal(request.mandateOnly, true);
        assert.deepEqual(request.offer, terms.lifetimeUsageOffer);
        assert.deepEqual(request.price, { currency: 'USD', amountMinor: 0 });
        return { checkout: hosted, redirectUrl: 'https://checkout.example.test/setup' };
    };
    adapter.postpaid.listAuthorizations = async () => { throw new Error('No known customer before setup'); };
    adapter.postpaid.listFounderSetups = async () => ({ authorizations: [authorization] });
    const first = await start();
    assert.deepEqual(await start(), first);
    await assert.rejects(start({ ...usage, monthlyLimitMinor: 500 }), /different usage settings/);
    assert.equal(submissions, 1);
    assert.equal(profile.billingSettings.usage.storage, false);
    const remote: PostpaidAuthorizationSnapshot = { authorization, customer, offer: terms.lifetimeUsageOffer!,
        founderSetupId: profile.localBilling?.lifetimeUsageCheckout?.founderSetupId,
        operationId: first.operationId, createdAt: new Date().toISOString(), status: 'ready', hasPaymentMethod: true };
    const snapshot: PaymentSnapshot = { payment, checkout: hosted, authorization, customer, status: 'succeeded',
        kind: 'authorization', total: { currency: 'USD', amountMinor: 0 }, netMinor: 0, taxMinor: 0,
        products: [{ offer: remote.offer, quantity: 1 }], servicePeriods: [], reversals: 'none',
        postpaidCorrelation: { operationId: first.operationId, purpose: 'setup' } };
    adapter.retrieveCheckout = async () => ({ checkout: hosted, payment, status: 'succeeded' });
    adapter.retrievePayment = async () => snapshot;
    adapter.postpaid.retrieveAuthorization = async () => remote;
    return { ...fixture, grant, profile, remote, snapshot, adapter, authorization, customer, hosted };
}

test('a gift binds only the exact zero-dollar checkout and matching verified mandate, once, without a purchase receipt', async () => {
    const { db, profile, remote, snapshot, adapter, authorization, customer, grant, rows } = await giftedSetup();
    const notify = () => reconcilePostpaidAuthorization(db, adapter, authorization);
    remote.hasPaymentMethod = false;
    await notify();
    assert.equal(profile.localBilling?.customer, undefined);
    remote.hasPaymentMethod = true;
    remote.customer = externalReference(scope, 'customer', 'wrong-customer');
    await notify();
    assert.equal(profile.localBilling?.customer, undefined);
    remote.customer = customer;
    snapshot.total.amountMinor = 20000;
    await notify();
    assert.equal(profile.localBilling?.customer, undefined);
    snapshot.total.amountMinor = 0;
    snapshot.postpaidCorrelation!.operationId = 'another-setup';
    await notify();
    assert.equal(profile.localBilling?.customer, undefined);
    snapshot.postpaidCorrelation!.operationId = remote.operationId!;
    await notify();
    const revision = profile.billingAccount?.revision;
    await notify();
    assert.equal(profile.billingAccount?.revision, revision);
    assert.equal(profile.localBilling?.contractId, grant.contractId);
    assert.equal(profile.localBilling?.initialPayment, undefined);
    assert.deepEqual(profile.localBilling?.customer, customer);
    assert.deepEqual(profile.billingAccount?.postpaidUsage?.authorization, authorization);
    assert.equal(profile.billingAccount?.postpaidUsage?.baseMinor, 0);
    assert.equal(profile.localBilling?.lifetimeUsageCheckout, undefined);
    assert.deepEqual(profile.billingSettings, { usage });
    assert.equal(lifetimeUsageCovers(profile.localBilling!, new Date(), profile.billingAccount?.postpaidUsage), true);
    assert.equal(rows.values.length, 0);
});

test('a mandate with no payment receipt can recover a lost checkout response only with the saved independent binding', async () => {
    const { db, profile, remote, adapter, customer, authorization } = await giftedSetup();
    const setup = profile.localBilling!.lifetimeUsageCheckout!;
    delete setup.checkout;
    delete setup.url;
    const binding = remote.founderSetupId;
    remote.founderSetupId = 'unrelated';
    await reconcilePostpaidAuthorization(db, adapter, authorization);
    assert.equal(profile.localBilling?.customer, undefined);
    assert.equal(profile.billingSettings.usage.storage, false);
    remote.founderSetupId = binding;
    const now = new Date(Date.now() + 6 * 60_000);
    assert.deepEqual(await sweepPostpaidLifetimeSetup(db, adapter, now), { checked: 1, failed: 0 });
    assert.deepEqual(profile.localBilling?.customer, customer);
    assert.equal(profile.localBilling?.initialPayment, undefined);
    assert.deepEqual(profile.billingSettings, { usage });
});

test('the Worker can recover a missed gift webhook, and erasure retains settlement evidence without restoring usage', async () => {
    for (const erased of [false, true]) {
        const { db, memory, profile, adapter, customer } = await giftedSetup();
        if (erased) {
            memory.collection('users').values.shift();
            memory.collection('billing_deleted_accounts').values.push({ ...financialAccountSnapshot(profile) });
        }
        const now = new Date(Date.now() + 6 * 60_000);
        assert.deepEqual(await sweepPostpaidLifetimeSetup(db, adapter, now), { checked: 1, failed: 0 });
        const account = erased ? memory.collection('billing_deleted_accounts').values[0] as unknown as typeof profile : profile;
        assert.deepEqual(account.localBilling?.customer, customer);
        assert.equal(account.localBilling?.lifetimeUsageCheckout, undefined);
        assert.equal(account.billingSettings.usage.storage, !erased);
        assert.equal(account.billingAccount?.postpaidUsage?.baseMinor, 0);
        assert.equal(account.localBilling?.initialPayment, undefined);
    }
});
