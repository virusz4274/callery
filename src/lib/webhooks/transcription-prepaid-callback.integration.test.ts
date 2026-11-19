import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ObjectId } from 'mongodb';
import { checkTranscriptionAccess } from '@/lib/access-control-transcription';
import { getPrepaidState, ledgerKey } from '@/lib/billing-runtime/account-ledger';
import { applyPurchasedBilling } from '@/lib/billing-runtime/fulfillment';
import { createTranscriptionReceipt, rememberProviderReference } from '@/lib/billing-runtime/transcription-receipt';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { Recording, User } from '@/lib/db/types';
import { IntegrationCollections } from '@/lib/integrations/database';
import type { IngestionJob } from '@/lib/integrations/jobs';
import { Collections, getMongoClient, getMongoDb } from '@/lib/mongodb';
import { userFixture } from '@/lib/stripe/test-support';

const subject = 'prepaid-callback-fixture';
const webhookSecret = 'synthetic-prepaid-transcription-callback';
const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'fixture-merchant' } as const;
const customer = externalReference(scope, 'customer', 'fixture-customer');
const subscription = externalReference(scope, 'subscription', 'fixture-subscription');
const basePayment = externalReference(scope, 'payment', 'fixture-base-payment');
const walletPayment = externalReference(scope, 'payment', 'fixture-wallet-payment');

test('signed ElevenLabs delivery settles weighted prepaid overage once after the accepted coverage ends',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI, timeout: 30_000 }, async t => {
        const uri = new URL(process.env.VOSIFT_TEST_MONGODB_URI!);
        uri.pathname = `/vt_prepaid_callback_${randomUUID().replaceAll('-', '')}`;
        for (const [name, value] of Object.entries({ MONGODB_URI: uri.toString(), NEXT_PUBLIC_ENABLE_BILLING: 'true',
            ELEVENLABS_WEBHOOK_SECRET: webhookSecret })) {
            const previous = process.env[name];
            process.env[name] = value;
            t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
        }
        t.mock.method(globalThis, 'fetch', async () => assert.fail('Synthetic callbacks must not call an external provider'));

        // The route runs outside Next.js's request context. Its awaited handler,
        // database, receipt and dispatch remain real. Leave enrichment queued.
        const nextServer = import.meta.resolve('next/server');
        const routeModule = `export { NextResponse } from ${JSON.stringify(nextServer)}; export function after() {}`;
        const hook = registerHooks({ resolve(specifier, context, next) {
            return specifier === 'next/server' && context.parentURL?.endsWith('/api/webhooks/elevenlabs/route.ts')
                ? { url: `data:text/javascript,${encodeURIComponent(routeModule)}`, shortCircuit: true } : next(specifier, context);
        } });
        const { POST } = await import('@/app/api/webhooks/elevenlabs/route').finally(() => hook.deregister());

        const db = await getMongoDb(), client = await getMongoClient();
        try {
            const users = db.collection<User>(Collections.USERS);
            const recordings = db.collection<Recording>(Collections.RECORDINGS);
            const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
            const owner = userFixture({ authSubject: subject, storageUsed: 1024, billingProviderSelection: scope.provider });
            delete owner.stripeCustomerId;
            delete owner.billingUsageTariffs;
            await users.insertOne(owner);
            const readUser = async () => (await users.findOne({ _id: owner._id }))!;

            const paidEnd = new Date(Date.now() + 5000);
            const monthlyStart = utcMonthBoundary(paidEnd, -1);
            const monthly = +utcMonthBoundary(monthlyStart, 1) === +paidEnd;
            const paidStart = monthly ? monthlyStart : utcMonthBoundary(paidEnd, -12);
            const { offers: [commercialOffer], bindings: [binding] } = prepareOfferPublication({ offers: [{ key: 'standard', name: 'Standard', description: '', features: [],
                interval: monthly ? 'month' : 'year', amountMinor: 1000, storageBytes: 10_000, weightedSeconds: 60,
                storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
            }], bindings: [{ key: 'standard', productId: 'fixture-offer' }] }, scope);
            const terms = { ...commercialOffer, offer: externalReference(scope, 'offer', binding.productId) };
            const commonProof = { scope, subject, customer, offer: terms.offer, offerVersion: terms.catalogVersion };
            await applyPurchasedBilling({ ...commonProof, purpose: 'subscription', operationId: 'fixture-contract', terms,
                payment: basePayment, receiptId: providerPurchaseReceiptId(basePayment, 'subscription'), price: terms.price, subscription,
                periodStart: paidStart, periodEnd: paidEnd, cancelAtPeriodEnd: true,
            }, db);
            await applyPurchasedBilling({ ...commonProof, purpose: 'wallet_topup', operationId: 'fixture-wallet',
                payment: walletPayment, receiptId: providerPurchaseReceiptId(walletPayment, 'wallet_topup'), price: { currency: 'USD', amountMinor: 500 },
                amountMicros: 5_000_000,
            }, db);
            await users.updateOne({ _id: owner._id }, { $set: { 'billingSettings.allowOverage': true } });

            const _id = new ObjectId(), recordingId = _id.toHexString(), jobId = 'paid-job', attemptId = 'paid-attempt', resultId = 'paid-provider-result';
            const receipt = await createTranscriptionReceipt(await readUser(), recordingId, attemptId, 'elevenlabs', 'scribe_v2', 60, 1024, db);
            assert.equal(receipt.consumedSeconds, 300);
            assert.equal(receipt.includedSeconds, 60);
            assert.equal(receipt.retailMicros, 40_000);
            assert.ok(receipt.localUsage && receipt.acceptedAt < paidEnd);
            assert.equal(receipt.billing, null);
            await rememberProviderReference(receipt, resultId, db);
            await recordings.insertOne({ _id, authSubject: subject, contactId: null, contactName: null, phoneNumber: '', normalizedPhoneNumber: '',
                r2Key: 'synthetic/accepted.wav', fileName: 'accepted.wav', standardizedDisplayName: 'Accepted recording', fileSize: 1024,
                mimeType: 'audio/wav', duration: 60, recordedAt: receipt.acceptedAt, createdAt: receipt.acceptedAt, updatedAt: receipt.acceptedAt,
                transcriptionStatus: 'processing', transcriptionReceipt: receipt, transcriptionProvider: 'elevenlabs', transcriptionModel: receipt.model,
                transcriptionCostMultiplier: receipt.multiplier, transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
                externalTranscriptionId: resultId, tags: [], isStarred: false, isArchived: false,
            });
            await jobs.insertOne({ _id: jobId, owner: subject, recordingId, attemptId, automatic: false, state: 'submitted',
                createdAt: receipt.acceptedAt, submittedAt: receipt.acceptedAt, leaseUntil: new Date(0),
                options: { provider: 'elevenlabs', model: receipt.model },
            });
            assert.deepEqual(getPrepaidState(await readUser()), { fundedMicros: 5_000_000, reservedMicros: 40_000, spentMicros: 0, availableMicros: 4_960_000 });

            await wait(Math.max(0, +paidEnd - Date.now() + 1));
            const expired = await readUser();
            assert.equal(checkTranscriptionAccess(expired, 15).allowed, false);
            await assert.rejects(createTranscriptionReceipt(expired, recordingId, 'new-request', 'elevenlabs', receipt.model, 60, 1024, db), /Paid service/);

            function deliver(incomingAttempt: string) {
                const body = JSON.stringify({ request_id: resultId, transcription_id: resultId, status: 'success', language_code: 'en',
                    webhook_metadata: { recordingId, authSubject: subject, jobId, attemptId: incomingAttempt },
                    words: [{ text: 'Synthetic result', start: 0, end: 1, speaker_id: 'speaker_0', type: 'word' }],
                });
                const timestamp = Math.floor(Date.now() / 1000);
                const signature = createHmac('sha256', webhookSecret).update(`${timestamp}.${body}`).digest('hex');
                return POST(new Request('https://app.example.test/api/webhooks/elevenlabs', { method: 'POST', body,
                    headers: { 'elevenlabs-signature': `t=${timestamp},v0=${signature}` },
                }));
            }

            const stale = await deliver('wrong-attempt');
            assert.equal(stale.status, 200);
            assert.equal((await stale.json()).status, 'ignored_stale_attempt');
            assert.deepEqual(getPrepaidState(await readUser()), getPrepaidState(expired));
            assert.equal(await db.collection(Collections.TRANSCRIPTION_WEBHOOK_EVENTS).countDocuments(), 0);

            const accepted = await deliver(attemptId);
            assert.equal(accepted.status, 200);
            assert.equal((await accepted.json()).status, 'queued');
            const duplicate = await deliver(attemptId);
            assert.equal(duplicate.status, 200);
            assert.equal((await duplicate.json()).status, 'already_processed');
            const settled = await readUser();
            assert.deepEqual(getPrepaidState(settled), { fundedMicros: 5_000_000, reservedMicros: 0, spentMicros: 40_000, availableMicros: 4_960_000 });
            assert.deepEqual(settled.localBilling, expired.localBilling);
            assert.equal(settled.transcriptionUsed, expired.transcriptionUsed);
            assert.equal(settled.storageUsed, expired.storageUsed);
            const ledger = settled.billingAccount!;
            assert.equal(ledger.localUsage?.periods[receipt.localUsage.periodId].consumedSeconds, 300);
            assert.equal(ledger.receipts[ledgerKey(receipt.id)].periodId, receipt.localUsage.periodId);
            assert.equal(ledger.receipts[ledgerKey(receipt.id)].chargedMicros, 40_000);
            assert.equal(Object.keys(ledger.receipts).length, 1);
            assert.deepEqual(ledger.outbox, {});
            const saved = await recordings.findOne({ _id });
            assert.equal(saved?.transcriptionResultAttemptId, attemptId);
            assert.equal(saved?.transcriptionUsageReportId, receipt.id);
            assert.equal(saved?.fullTranscript?.[0].text, 'Synthetic result');
            assert.equal((await jobs.findOne({ _id: jobId }))?.enrichmentContinuation, true);
            assert.equal(await db.collection(Collections.TRANSCRIPTION_WEBHOOK_EVENTS).countDocuments({ status: 'processed', attempts: 1 }), 1);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    });
