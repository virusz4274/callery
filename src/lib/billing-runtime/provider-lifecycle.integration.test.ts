import assert from 'node:assert/strict';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import test from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { localServiceCovers } from '@/lib/billing/local-account';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog, readOfferPublication } from '@/lib/billing/offer-catalog';
import { acceptProviderEvent, processProviderEvents, reportStuckProviderEvents, requeueReviewedProviderEvent } from '@/lib/billing/provider-events';
import {
    externalReference, PaymentProviderError, type CheckoutSnapshot, type PaymentProviderAdapter, type PaymentSnapshot,
    type ProviderEvent, type SubscriptionSnapshot,
} from '@/lib/billing/providers/contract';
import { getProviderPurchaseStatus, startProviderPurchase } from '@/lib/billing/purchases';
import { getPrepaidState } from './account-ledger';
import { sweepAutomaticTopups } from './automatic-topups';
import { localContractClosureState, retainLocalContractClosure } from './contract-closures';
import { processLocalBillingRecovery } from './local-billing-recovery';
import { completeLocalUploadUsage, reserveLocalUploadUsage } from './local-usage-ledger';
import { startLocalWalletCheckout } from './local-wallet-checkout';
import { reconcilePaymentProvider } from './reconciliation';
import { ensurePaidServiceForNewWork } from './service-coverage';
import { createTranscriptionReceipt, releaseTranscriptionReservation, settleCanonicalTranscription } from './transcription-receipt';
import { readUsageStatement } from './usage-statement';
import { previewWalletRefund, readWalletRefund, startWalletRefund } from './wallet-refunds';

const GiB = 1024 ** 3;
const scope = { provider: 'independent-fixture', merchantAccount: 'registry://fixtures/merchant#18', environment: 'test' } as const;
const reference = <K extends Parameters<typeof externalReference>[1]>(kind: K, id: string) => externalReference(scope, kind, id);
const customer = reference('customer', 'buyers/004.51');
const subscription = reference('subscription', 'agreement:12#recurring');
const offer = reference('offer', 'products:workspace/standard#2026.11');
const walletOffer = reference('offer', 'products:credit/USD#5');
const initialStart = new Date('2026-11-01T00:00:00.000Z');
const renewalStart = new Date('2026-12-01T00:00:00.000Z');
const paidEnd = new Date('2027-01-01T00:00:00.000Z');
const money = (amountMinor: number) => ({ currency: 'USD', amountMinor });
const appUrl = 'https://app.example.test/settings';
const testSign = (body: Uint8Array) => createHmac('sha256', 'synthetic fixture signing key').update(body).digest();

function providerFixture() {
    const checkouts = new Map<string, CheckoutSnapshot>();
    const payments = new Map<string, PaymentSnapshot>();
    const counters = { checkout: 0, cancellation: 0, refund: 0 };
    const remote: SubscriptionSnapshot = { subscription, customer, offer, interval: 'month', status: 'active', cancelAtPeriodEnd: false,
        nextBillingAt: renewalStart.toISOString() };
    let refund: Awaited<ReturnType<NonNullable<PaymentProviderAdapter['refunds']>['retrieve']>> | undefined;
    const adapter: PaymentProviderAdapter = {
        scope,
        async startCheckout(request) {
            if (request.purpose === 'wallet_topup') {
                assert.deepEqual(request.customer, customer);
                assert.deepEqual(request.offer, walletOffer);
                assert.deepEqual(request.price, money(500));
                assert.equal(new URL(request.returnUrl).searchParams.get('paymentOperation'), request.operationId);
                assert.equal(new URL(request.cancelUrl).searchParams.get('paymentOperation'), request.operationId);
            }
            const checkout = reference('checkout', `basket/order#${++counters.checkout}`);
            checkouts.set(request.operationId, { checkout, status: 'pending' });
            return { checkout, redirectUrl: `https://checkout.example.test/${counters.checkout}` };
        },
        async retrieveCheckout(ref) {
            const checkout = Array.from(checkouts.values()).find(item => item.checkout.id === ref.id);
            assert.deepEqual(ref, checkout?.checkout);
            return structuredClone(checkout!);
        },
        async retrievePayment(ref) {
            const payment = payments.get(ref.id);
            assert.deepEqual(ref, payment?.payment);
            return structuredClone(payment!);
        },
        async verifyWebhook({ body, headers }) {
            const received = Buffer.from(headers.get('fixture-signature') ?? '', 'hex'), expected = testSign(body);
            if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
                throw new PaymentProviderError('invalid_webhook', 'Invalid fixture signature.');
            }
            return JSON.parse(Buffer.from(body).toString()) as ProviderEvent;
        },
        recurring: {
            async retrieve(ref) { assert.deepEqual(ref, subscription); return structuredClone(remote); },
            async cancelAtPeriodEnd(ref) {
                assert.deepEqual(ref, subscription);
                counters.cancellation++;
                remote.cancelAtPeriodEnd = true;
                return structuredClone(remote);
            },
        },
        paymentHistory: {
            async list(query) {
                assert.deepEqual(query.customer, customer);
                if (query.subscription) assert.deepEqual(query.subscription, subscription);
                return { payments: [...payments.values()].filter(row => (!query.status || row.status === query.status)
                    && (!query.subscription || row.subscription?.id === query.subscription.id)
                    && (!query.since || !row.createdAt || Date.parse(row.createdAt) >= +query.since)
                    && (!query.operationId || row.correlation?.operationId === query.operationId)).map(row => row.payment) };
            },
        },
        refunds: {
            async createFull(request) {
                const original = payments.get(request.payment.id);
                assert.deepEqual(request.payment, original?.payment);
                assert.deepEqual(request.customer, customer);
                counters.refund++;
                refund = { ...request, refund: reference('refund', 'credit/refund#01'), full: true, status: 'pending', amount: original!.total };
                throw new PaymentProviderError('uncertain', 'The fixture created the refund but its response was lost.');
            },
            async retrieve(ref) { assert.deepEqual(ref, refund?.refund); return structuredClone(refund!); },
        },
    };
    return { adapter, counters, remote, payments, checkouts, refund: () => refund! };
}

test('an opaque-ID provider runs the local paid billing lifecycle on standalone MongoDB',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async t => {
        t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T00:00:00.000Z') });
        const previousBilling = process.env.NEXT_PUBLIC_ENABLE_BILLING;
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
        t.after(() => {
            if (previousBilling === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
            else process.env.NEXT_PUBLIC_ENABLE_BILLING = previousBilling;
        });
        const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 5_000 }).connect();
        const db = client.db(`vt_provider_lifecycle_${randomUUID().replaceAll('-', '')}`);
        t.after(async () => { await db.dropDatabase(); await client.close(); });
        const { adapter, counters, remote, payments, checkouts, refund } = providerFixture();
        const users = db.collection<User>(Collections.USERS);
        const subject = 'opaque-billing-owner', _id = new ObjectId();
        await users.insertOne({ _id, authSubject: subject, email: 'owner@example.test', firstName: 'Fixture', lastName: 'Owner', name: 'Fixture Owner',
            phoneNumber: '', createdAt: initialStart, updatedAt: initialStart, planKey: 'free-trial', role: 'user', timezone: 'UTC',
            notificationSettings: { activityDigest: 'off' }, transcriptionSettings: { autoTranscribe: false }, storageSettings: { deletionPolicy: 'never' },
            storageUsed: 0, storageAllocation: 0, storagePeakUsed: 0, transcriptionUsed: 0, transcriptionAllocation: 0,
            totalContacts: 0, totalRecordings: 0, totalDuration: 0, billingSettings: { allowOverage: false },
            billingEntitlement: { source: 'trial', grantedAt: initialStart },
            googleSync: { status: 'not_connected' },
        });
        const owner = async () => (await users.findOne({ _id }))!;
        const balance = async () => getPrepaidState(await owner());
        const status = (id: string) => getProviderPurchaseStatus(subject, id, db);
        const urls = { returnUrl: appUrl, cancelUrl: appUrl };
        const walletUrls = { success: appUrl, cancel: appUrl };
        const walletConnection = { adapter, collectionEnabled: true, manualWalletOffer: walletOffer };

        function signedEvent(eventId: string, identity: Pick<ProviderEvent, 'resource' | 'relatedPayment' | 'reversalStatus'>) {
            const body = Buffer.from(JSON.stringify({ ...scope, eventId, occurredAt: new Date().toISOString(), ...identity }));
            return { body, headers: new Headers({ 'fixture-signature': testSign(body).toString('hex') }) };
        }
        async function deliver(eventId: string, identity: Parameters<typeof signedEvent>[1]) {
            const event = signedEvent(eventId, identity);
            await acceptProviderEvent(event, { db, adapter });
            await acceptProviderEvent(event, { db, adapter });
            const result = await reconcilePaymentProvider(db, adapter);
            assert.deepEqual(result.events, { processed: 1, retried: 0, review: 0 });
            return result;
        }

        const draft = prepareOfferPublication({ offers: [{ key: 'standard', name: 'Standard', description: '', features: [], amountMinor: 1_000,
            interval: 'month', storageBytes: GiB, weightedSeconds: 60, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
        bindings: [{ key: 'standard', productId: offer.id }] }, scope);
        await publishOfferCatalog(db, draft, null, 'fixture-admin', async terms => { assert.deepEqual(terms.offer, offer); });
        const published = await readOfferPublication(db, scope);
        assert.ok(published);
        const terms = findPublishedOffer(published, 'standard', draft.offers[0].catalogVersion);
        assert.deepEqual(terms.offer, offer);

        const baseOperation = randomUUID();
        const base = { subject, offerVersion: terms.catalogVersion, terms, request: { ...urls, customer: { email: 'owner@example.test' },
            operationId: baseOperation, purpose: 'subscription' as const, offer, price: terms.price, interval: 'month' as const } };
        assert.equal((await startProviderPurchase(base, { db, adapter })).status, 'checkout_ready');
        assert.deepEqual(await startProviderPurchase(base, { db, adapter }), await status(baseOperation));
        assert.equal(counters.checkout, 1);
        assert.equal(await getProviderPurchaseStatus('another-account', baseOperation, db), null);
        remote.cancelAtPeriodEnd = true;
        await deliver('subscription/cancellation-before-payment', { resource: subscription });
        assert.equal((await owner()).localBilling, undefined);
        const first = reference('payment', 'payments/billing#001');
        const initial: PaymentSnapshot = { payment: first, customer, subscription, checkout: checkouts.get(baseOperation)!.checkout,
            kind: 'subscription_start', status: 'succeeded', total: money(1_050), netMinor: 1_000, taxMinor: 50, reversals: 'none',
            products: [], correlation: { operationId: baseOperation, purpose: 'subscription' },
            servicePeriods: [{ subscription, startsAt: initialStart.toISOString(), endsAt: renewalStart.toISOString() }] };
        checkouts.set(baseOperation, { checkout: initial.checkout!, status: 'succeeded', payment: first });
        payments.set(first.id, initial);
        const signed = signedEvent('initial/payment#001', { resource: first });
        await assert.rejects(acceptProviderEvent({ ...signed, body: Buffer.from('tampered') }, { db, adapter }), { code: 'invalid_webhook' });
        await acceptProviderEvent(signed, { db, adapter });
        assert.equal((await owner()).localBilling, undefined);
        const otherMerchant = { ...adapter, scope: { ...scope, merchantAccount: 'registry://fixtures/merchant#19' } };
        assert.equal((await reconcilePaymentProvider(db, otherMerchant)).events.processed, 0);
        assert.equal((await owner()).localBilling, undefined);
        assert.deepEqual(await reportStuckProviderEvents(db, scope), []);
        const [due] = await reportStuckProviderEvents(db, scope, { minimumAgeMinutes: 0 });
        assert.equal(due.status, 'pending');
        assert.equal(due.reviewToken, undefined);

        // Exhaust the bounded retries during an adapter outage. A genuine repeat
        // delivery must still deduplicate, with no implied operator approval.
        for (let attempt = 1; attempt <= 6; attempt++) {
            const pass = await processProviderEvents({ db, scope, resolveAdapter: () => null,
                reconcile: async () => assert.fail('An unavailable adapter cannot settle the payment.') });
            assert.deepEqual(pass, { processed: 0, retried: attempt < 6 ? 1 : 0, review: attempt === 6 ? 1 : 0 });
            if (attempt < 6) t.mock.timers.setTime(Date.now() + 86_400_000);
        }
        await acceptProviderEvent(signed, { db, adapter });
        const parked = await processProviderEvents({ db, scope, resolveAdapter: () => adapter,
            reconcile: async () => assert.fail('A duplicate delivery cannot release a parked event.') });
        assert.deepEqual(parked, { processed: 0, retried: 0, review: 0 });
        assert.equal((await owner()).localBilling, undefined);
        const [stuck] = await reportStuckProviderEvents(db, scope);
        assert.equal(stuck.rowId, due.rowId);
        assert.equal(stuck.status, 'needs_review');
        assert.equal(stuck.attempts, 6);
        assert.equal(stuck.lastFailure?.reason, 'adapter_unavailable');
        assert.match(stuck.reviewToken!, /^[a-f\d]{64}$/);
        assert.doesNotMatch(JSON.stringify(stuck), /initial\/payment|payments\/billing|registry:\/\/fixtures/);
        const decision = { rowId: stuck.rowId, expectedReview: stuck.reviewToken!, operator: 'billing-operator', caseId: 'incident/fixture-1' };
        for (const wrongScope of [otherMerchant.scope, { ...scope, environment: 'live' as const }, { ...scope, discoveryPartition: 'different-brand' }]) {
            assert.deepEqual(await reportStuckProviderEvents(db, wrongScope), []);
            assert.equal(await requeueReviewedProviderEvent(db, wrongScope, decision), false);
        }
        assert.equal(await requeueReviewedProviderEvent(db, scope, { ...decision, expectedReview: '0'.repeat(64) }), false);
        const concurrent = await Promise.all([requeueReviewedProviderEvent(db, scope, decision), requeueReviewedProviderEvent(db, scope, decision)]);
        assert.equal(concurrent.filter(Boolean).length, 1);
        assert.equal((await owner()).localBilling, undefined);
        assert.deepEqual((await reconcilePaymentProvider(db, adapter)).events, { processed: 1, retried: 0, review: 0 });
        await acceptProviderEvent(signed, { db, adapter });
        assert.equal((await reconcilePaymentProvider(db, adapter)).events.processed, 0);
        await deliver('initial/another-type', { resource: first });
        const saved = await db.collection<{ _id: string; attempts: number; attemptsBeforeReplay: number; replayAudit: unknown[] }>(
            'billing_provider_event_inbox').findOne({ _id: stuck.rowId });
        assert.equal(saved?.attempts, 7);
        assert.equal(saved?.attemptsBeforeReplay, 6);
        assert.deepEqual(saved?.replayAudit, [{
            at: new Date(), operator: decision.operator, caseId: decision.caseId, reviewToken: decision.expectedReview,
            priorAttempts: 6, priorFailure: stuck.lastFailure,
        }]);
        assert.deepEqual(await reportStuckProviderEvents(db, scope, { rowId: stuck.rowId }), []);
        assert.equal(await requeueReviewedProviderEvent(db, scope, decision), false);
        assert.deepEqual(await status(baseOperation), { operationId: baseOperation, status: 'paid' });
        assert.equal(counters.checkout, 1);
        const activated = await owner();
        assert.equal(activated.localBilling?.cancelAtPeriodEnd, true);
        assert.deepEqual(activated.localBilling?.paidThrough, { start: initialStart, end: renewalStart, payment: first });
        assert.equal(localServiceCovers(activated.localBilling!), true);
        assert.equal(activated.storageAllocation, GiB);
        assert.equal(activated.transcriptionAllocation, 60);
        assert.equal((await balance()).availableMicros, 0);

        remote.cancelAtPeriodEnd = false;
        await deliver('subscription/resumed', { resource: subscription });
        assert.equal((await owner()).localBilling?.cancelAtPeriodEnd, false);
        await deliver('initial/payment-replayed-after-resume', { resource: first });
        assert.equal((await owner()).localBilling?.cancelAtPeriodEnd, false);

        const renewed = reference('payment', 'payments/billing#002');
        const renewal: PaymentSnapshot = { payment: renewed, customer, subscription, kind: 'renewal', status: 'succeeded', total: money(1_050),
            netMinor: 1_000, taxMinor: 50, products: [{ offer, quantity: 1 }], reversals: 'none', createdAt: new Date().toISOString(),
            servicePeriods: [{ subscription, startsAt: renewalStart.toISOString(), endsAt: paidEnd.toISOString() }] };
        payments.set(renewed.id, renewal);
        await deliver('renewal/paid-early', { resource: renewed });
        await deliver('renewal/paid-early-duplicate', { resource: renewed });
        assert.deepEqual((await owner()).localBilling?.pendingRenewal, { start: renewalStart, end: paidEnd, payment: renewed });
        assert.deepEqual((await owner()).localBilling?.paidThrough, activated.localBilling?.paidThrough);
        assert.equal((await owner()).transcriptionAllocation, 60);
        assert.equal((await balance()).availableMicros, 0);
        await ensurePaidServiceForNewWork(await owner());

        t.mock.timers.setTime(+renewalStart);
        renewal.status = 'pending';
        await deliver('renewal/waiting', { resource: renewed });
        assert.deepEqual((await owner()).localBilling?.paidThrough?.payment, first);
        const current = await owner();
        assert.throws(() => ensurePaidServiceForNewWork(current), /Paid service/);
        await assert.rejects(startLocalWalletCheckout(db, subject, 500, walletUrls, async () => walletConnection), { code: 'unsupported' });
        renewal.status = 'succeeded';
        remote.nextBillingAt = paidEnd.toISOString();
        t.mock.timers.setTime(+renewalStart + 5 * 60_000);
        // No new event and payment history excludes this capture. The durable marker
        // wakes exact payment retrieval when the paid boundary is reached.
        const listed = await adapter.paymentHistory!.list({ customer, subscription, since: new Date(+renewalStart - 7 * 86_400_000) });
        assert.equal(listed.payments.some(row => row.id === renewed.id), false);
        assert.deepEqual((await reconcilePaymentProvider(db, adapter)).renewals, { checked: 1, failed: 0 });
        await deliver('renewal/second-delivery', { resource: renewed });
        assert.deepEqual((await owner()).localBilling?.paidThrough, { start: renewalStart, end: paidEnd, payment: renewed });
        assert.equal((await owner()).localBilling?.pendingRenewal, undefined);
        assert.deepEqual((await owner()).localBilling?.activatedAt, initialStart);
        assert.equal((await balance()).fundedMicros, 0);
        await ensurePaidServiceForNewWork(await owner());

        t.mock.timers.setTime(+new Date('2026-12-11T00:00:00.000Z'));
        async function loadWallet(block: number) {
            const started = await startLocalWalletCheckout(db, subject, 500, walletUrls, async (_db, savedCustomer) => {
                assert.deepEqual(savedCustomer, customer);
                return walletConnection;
            });
            assert.equal(started.status, 'checkout_ready');
            assert.deepEqual(await startLocalWalletCheckout(db, subject, 500, walletUrls, async () => walletConnection), started);
            const { operationId } = started;
            const payment = reference('payment', `payments/wallet#${block}`);
            const checkout = checkouts.get(operationId)!.checkout;
            const captured: PaymentSnapshot = { payment, customer, checkout, kind: 'one_time', status: 'succeeded', total: money(550),
                netMinor: 500, taxMinor: 50, products: [{ offer: walletOffer, quantity: 1 }], servicePeriods: [], reversals: 'none',
                correlation: { operationId, purpose: 'wallet_topup' } };
            checkouts.set(operationId, { checkout, payment, status: 'succeeded' });
            payments.set(payment.id, captured);
            await deliver(`wallet/paid#${block}`, { resource: payment });
            assert.deepEqual(await status(operationId), { operationId, status: 'paid' });
            return captured;
        }

        await users.updateOne({ _id }, { $set: { 'billingSettings.allowOverage': true } });
        await assert.rejects(reserveLocalUploadUsage(subject, 'storage-recording', 2 * GiB, new Date(), db), /Add prepaid usage credit/);
        assert.deepEqual(await sweepAutomaticTopups(db, adapter, true), { checked: 0, failed: 0 });
        await assert.rejects(startLocalWalletCheckout(db, subject, 500, walletUrls, async () => ({ ...walletConnection, collectionEnabled: false })),
            { code: 'unsupported' });
        await assert.rejects(startLocalWalletCheckout(db, subject, 500, walletUrls, async () => ({ adapter, collectionEnabled: true })),
            { code: 'unsupported' });
        const spentBlock = await loadWallet(1);
        assert.equal((await balance()).fundedMicros, 5_000_000);
        const audio = await createTranscriptionReceipt(await owner(), 'first-recording', 'attempt-1', 'gemini', 'gemini-3.5-transcribe', 60, 1024, db);
        assert.equal(audio.consumedSeconds, 180);
        assert.equal(audio.includedSeconds, 60);
        assert.equal(audio.retailMicros, 20_000);
        assert.ok(audio.localUsage);
        await reserveLocalUploadUsage(subject, 'storage-recording', 2 * GiB, new Date(), db);
        assert.deepEqual(await balance(), { fundedMicros: 5_000_000, reservedMicros: 220_000, spentMicros: 0, availableMicros: 4_780_000 });
        await settleCanonicalTranscription(subject, audio, db);
        await settleCanonicalTranscription(subject, audio, db);
        await completeLocalUploadUsage(subject, 'storage-recording', 2 * GiB, 30, new Date(), db);
        await completeLocalUploadUsage(subject, 'storage-recording', 2 * GiB, 30, new Date(), db);
        const dropped = await createTranscriptionReceipt(await owner(), 'untouched-recording', 'attempt-2', 'soniox', 'stt-async-v5', 15, 1024, db);
        assert.equal((await balance()).reservedMicros, 10_000);
        await releaseTranscriptionReservation(subject, dropped, db);
        assert.deepEqual(await balance(), { fundedMicros: 5_000_000, reservedMicros: 0, spentMicros: 220_000, availableMicros: 4_780_000 });
        assert.equal((await owner()).storageUsed, 2 * GiB);
        assert.equal((await owner()).transcriptionUsed, 180);

        const refundableBlock = await loadWallet(2);
        const withoutRefunds = { ...adapter, refunds: undefined };
        await assert.rejects(previewWalletRefund(db, withoutRefunds, subject, refundableBlock.payment), { code: 'unsupported' });
        await assert.rejects(previewWalletRefund(db, adapter, subject, spentBlock.payment), /whole unspent wallet deposit/);
        assert.deepEqual(await previewWalletRefund(db, adapter, subject, refundableBlock.payment),
            { currency: 'USD', principalMicros: 5_000_000, grossMinor: 550 });
        const request = { subject, payment: refundableBlock.payment, operationId: randomUUID(), grossMinor: 550 };
        assert.equal((await startWalletRefund(db, adapter, request)).state, 'submitting');
        assert.equal((await balance()).reservedMicros, 5_000_000);
        assert.equal((await startWalletRefund(db, adapter, request)).state, 'submitting');
        assert.equal(counters.refund, 1);
        refund().status = 'reversed';
        refundableBlock.reversals = 'full';
        refundableBlock.reversalDetails = [{ reference: refund().refund, status: 'reversed', full: true, amount: money(500) }];
        await deliver('wallet/refunded', { resource: refund().refund, relatedPayment: refundableBlock.payment, reversalStatus: 'reversed' });
        await deliver('wallet/refund-replay', { resource: refund().refund, relatedPayment: refundableBlock.payment, reversalStatus: 'reversed' });
        assert.equal((await readWalletRefund(db, request))?.state, 'refunded');
        assert.equal((await startWalletRefund(db, adapter, request)).state, 'refunded');
        assert.equal(counters.refund, 1);
        assert.deepEqual(await balance(), { fundedMicros: 5_000_000, reservedMicros: 0, spentMicros: 220_000, availableMicros: 4_780_000 });
        const statement = await readUsageStatement(db, await owner());
        assert.equal(statement.entries.filter(row => row.kind === 'wallet_funded').length, 2);
        assert.deepEqual(statement.entries.filter(row => row.kind === 'wallet_refunded').map(row => row.amountMicros), [5_000_000]);
        assert.deepEqual(statement.entries.filter(row => row.kind === 'transcription').map(row => row.amountMicros), [20_000]);
        assert.deepEqual(statement.entries.filter(row => row.kind === 'storage').map(row => row.amountMicros), [200_000]);

        await retainLocalContractClosure(db, subscription, customer);
        assert.equal((await reconcilePaymentProvider(db, { ...adapter, recurring: undefined })).closures.scheduled, 0);
        assert.equal((await reconcilePaymentProvider(db, adapter)).closures.scheduled, 1);
        assert.equal((await reconcilePaymentProvider(db, adapter)).closures.scheduled, 0);
        assert.equal(counters.cancellation, 1);
        await deliver('subscription/scheduled-end', { resource: subscription });
        assert.equal((await owner()).localBilling?.cancelAtPeriodEnd, true);
        assert.equal(localServiceCovers((await owner()).localBilling!), true);
        assert.equal(await localContractClosureState(db, subscription, customer), 'scheduled');

        t.mock.timers.setTime(+paidEnd + 1);
        remote.status = 'ended';
        remote.terminalForReplacement = true;
        assert.equal((await deliver('subscription/ended', { resource: subscription })).closures.ended, 1);
        assert.equal(await localContractClosureState(db, subscription, customer), 'ended');
        const ended = await owner();
        assert.throws(() => ensurePaidServiceForNewWork(ended), /Paid service/);
        const removeObject = async () => { assert.fail('The retained archive is still inside the recovery window.'); };
        assert.equal((await processLocalBillingRecovery(db, { ...adapter, paymentHistory: undefined }, 15, removeObject)).deferred, 1);
        assert.equal((await owner()).billingRecovery, undefined);
        assert.equal((await processLocalBillingRecovery(db, adapter, 15, removeObject)).started, 1);
        assert.equal((await owner()).billingRecovery?.localReason, 'contract_ended');
        assert.deepEqual(counters, { checkout: 3, cancellation: 1, refund: 1 });
        assert.equal((await owner()).billingAccount?.prepaidSpentMicros, 220_000);
    });
