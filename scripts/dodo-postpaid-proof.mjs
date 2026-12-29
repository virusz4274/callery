// Read-only evidence check for a disposable Callery account and the real Dodo Test Mode API.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MongoClient } from 'mongodb';
import { USAGE_TERMS } from '../shared/postpaid-terms.ts';
import { utcMonthBoundary } from '../src/lib/billing/calendar.ts';

const testApi = 'https://test.dodopayments.com';
const baseMinor = 1000;
const { thresholdMinor } = USAGE_TERMS.standard;
const id = value => typeof value === 'string' && /^[\w-]{1,200}$/.test(value);
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const minor = value => Number.isSafeInteger(value) && value >= 0;
const paymentReference = value => ({ operationId: value?.operationId, paymentId: value?.paymentId });
class ProofError extends Error {}

function requireEvidence(condition, message) {
    if (!condition) throw new ProofError(message);
}

function testOrigin(value) {
    const url = typeof value === 'string' && URL.parse(value);
    requireEvidence(url?.protocol === 'https:' && url.href === url.origin + '/' && !url.username && !url.password
        && !['getcallery.com', 'app.getcallery.com'].includes(url.hostname.replace(/\.$/, '')), 'Use an isolated HTTPS Test Mode app origin.');
    return url.origin;
}

function matchesRef(config, reference, kind, expected) {
    return reference?.provider === 'dodo' && reference.environment === 'test' && reference.merchantAccount === config.business
        && reference.kind === kind && reference.id === expected;
}

function matchesCycle(cycle, start, end) {
    return cycle?.start instanceof Date && cycle.end instanceof Date && +cycle.start === +start && +cycle.end === +end;
}

function readStoragePack(manifest) {
    const pack = manifest.storagePack;
    if (pack === undefined) return undefined;
    const tier = pack?.tier;
    requireEvidence(manifest.usageMinor === 1400 && id(tier?.key) && id(tier?.version) && typeof tier?.name === 'string'
        && tier.name.length > 0 && tier.name.length <= 120 && tier.amountMinor === 400 && tier.storageBytes === 1024 ** 3
        && minor(pack.baseBytes) && pack.baseBytes < tier.storageBytes && id(pack.activationChangeId) && id(pack.removalChangeId)
        && pack.activationChangeId !== pack.removalChangeId, 'Use the USD 4, 1 GiB storage pack for the isolated USD 14 usage example.');
    return pack;
}

function readManifestFields(config, manifest) {
    requireEvidence(manifest?.schemaVersion === 1 && manifest.environment === 'test' && manifest.appOrigin === testOrigin(config.app)
        && ['subject', 'customerId', 'productId', 'authorizationId'].every(key => id(manifest[key])), 'Use the Test Mode manifest for the exact fixture.');
    const totalUsageMinor = manifest.usageMinor;
    requireEvidence([300, 1400, 2400].includes(totalUsageMinor), 'Use 300, 1400, or 2400 cents for the hosted usage example.');
    const interim = manifest.thresholds;
    requireEvidence(Array.isArray(interim) && interim.length === Math.floor(totalUsageMinor / thresholdMinor),
        'Supply the exact number of interim payment references for this usage example.');
    const remainingMinor = totalUsageMinor - interim.length * thresholdMinor;
    const storagePack = readStoragePack(manifest);
    const start = new Date(timestamp(manifest.cycleStart));
    requireEvidence(Number.isFinite(+start) && start.toISOString() === manifest.cycleStart, 'Supply the first paid boundary as a UTC ISO timestamp.');
    const boundary = utcMonthBoundary(start, 1), end = utcMonthBoundary(start, 2), removalEnd = utcMonthBoundary(start, 3);
    const priorCycle = { start, end: boundary };
    const packCycle = { start: boundary, end };
    const removalCycle = { start: end, end: removalEnd };
    const expected = [
        { ...paymentReference(manifest.initial), kind: 'initial', base: baseMinor, usage: 0 },
        ...interim.map(payment => ({ ...paymentReference(payment), kind: 'threshold', base: 0, usage: thresholdMinor, cycle: priorCycle })),
        { ...paymentReference(manifest.renewal), kind: 'renewal', base: baseMinor, usage: remainingMinor, cycle: priorCycle, nextCycle: packCycle,
            storageAddon: storagePack?.tier, changeId: storagePack?.activationChangeId },
        ...(storagePack ? [{ ...paymentReference(storagePack.removal), kind: 'renewal', base: baseMinor, usage: 0, cycle: packCycle, nextCycle: removalCycle,
            changeId: storagePack.removalChangeId }] : []),
    ];
    for (const field of ['operationId', 'paymentId']) {
        const values = expected.map(payment => payment[field]);
        requireEvidence(values.every(id) && new Set(values).size === expected.length, 'Supply distinct payment IDs and operation IDs.');
    }
    return { start, boundary, expected, currentCycle: storagePack ? removalCycle : packCycle,
        packCycle, storagePack, interimCount: interim.length, remainingMinor, totalUsageMinor };
}

const principal = payment => payment.base + payment.usage + (payment.storageAddon?.amountMinor ?? 0);

async function providerGet(config, resource, fetcher) {
    let response;
    try {
        response = await fetcher(new URL(resource, testApi), { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { Accept: 'application/json', Authorization: `Bearer ${config.key}` } });
    } catch { throw new ProofError('Dodo Test Mode could not be reached.'); }
    if (!response.ok) throw new ProofError(`A Dodo Test Mode read returned HTTP ${response.status}.`);
    try { return await response.json(); }
    catch { throw new ProofError('Dodo Test Mode returned an invalid response.'); }
}

function verifyNativePayment(config, manifest, row, expected) {
    const initial = expected.kind === 'initial';
    requireEvidence(row?.payment_id === expected.paymentId && row.business_id === config.business && row.brand_id === config.brand
        && row.customer?.customer_id === manifest.customerId && row.subscription_id === manifest.authorizationId
        && row.metadata?.callery_postpaid_operation_id === expected.operationId
        && row.metadata.callery_postpaid_purpose === (initial ? 'setup' : 'charge'), 'A Dodo payment did not match the authorized fixture operation.');
    requireEvidence(row.status === 'succeeded' && row.currency === 'USD' && minor(row.tax) && minor(row.total_amount)
        && row.total_amount - row.tax === principal(expected) && row.is_multi_subscription === false
        && row.is_update_payment_method === false && row.includes_usage === false && !row.discount_id
        && (row.discounts == null || Array.isArray(row.discounts) && row.discounts.length === 0)
        && (row.refund_status == null || row.refund_status === 'none')
        && Array.isArray(row.refunds) && row.refunds.length === 0 && Array.isArray(row.disputes) && row.disputes.length === 0,
    'A Dodo payment did not prove the exact successful, unreversed USD principal.');
    requireEvidence(initial ? ['new', 'on_demand'].includes(row.charge_type) && id(row.checkout_session_id)
        : row.charge_type === 'on_demand' && row.checkout_session_id == null,
    'Expected a paid checkout followed by scoped on-demand collections.');
    requireEvidence(Array.isArray(row.subscription_ids) && (row.subscription_ids.length === 0
        || row.subscription_ids.length === 1 && row.subscription_ids[0] === manifest.authorizationId), 'A Dodo payment refers to another subscription.');
    return timestamp(row.created_at);
}

async function verifySignedPayment(db, config, paymentId) {
    const delivery = await db.collection('billing_provider_event_inbox').findOne({
        'event.provider': 'dodo', 'event.environment': 'test', 'event.merchantAccount': config.business,
        'event.resource.provider': 'dodo', 'event.resource.environment': 'test', 'event.resource.merchantAccount': config.business,
        'event.resource.kind': 'payment', 'event.resource.id': paymentId, 'event.providerEventType': 'payment.succeeded',
        discoveryPartition: { $exists: false }, status: 'processed', completedAt: { $type: 'date' },
    }, { projection: { _id: 1 } });
    requireEvidence(delivery, 'The processed signed Dodo payment delivery is missing.');
}

function verifyCollection(config, manifest, usage, receipts, expected, nativePayment) {
    const receipt = receipts[createHash('sha256').update(expected.operationId).digest('hex')];
    requireEvidence(receipt?.operationId === expected.operationId && receipt.kind === expected.kind && receipt.contractId === usage.contractId && !receipt.reversal
        && receipt.purchaseOperationId === manifest.initial.operationId && matchesRef(config, receipt.customer, 'customer', manifest.customerId)
        && matchesRef(config, receipt.authorization, 'authorization', manifest.authorizationId)
        && matchesRef(config, receipt.offer, 'offer', manifest.productId) && matchesRef(config, receipt.payment, 'payment', expected.paymentId)
        && matchesCycle(receipt.cycle, expected.cycle.start, expected.cycle.end) && receipt.baseMinor === expected.base && receipt.usageMinor === expected.usage
        && receipt.amountMinor === principal(expected) && receipt.grossMinor === nativePayment.total_amount
        && isDeepStrictEqual(receipt.storageAddon, expected.storageAddon) && receipt.storageAddonChangeId === expected.changeId
        && (expected.nextCycle ? matchesCycle(receipt.nextCycle, expected.nextCycle.start, expected.nextCycle.end) : receipt.nextCycle == null)
        && usage.outstandingMicros === 0, 'The Callery collection journal did not allocate the exact base and prior usage.');
}

/** Check provider and Callery evidence without initiating checkout or running a billing worker. */
export async function verifyPostpaidThreshold(config, db, manifest, fetcher = fetch) {
    requireEvidence(/^dodo_test_[\w.-]+$/.test(config.key ?? '') && id(config.business) && id(config.brand), 'Use the exact configured Dodo Test Mode key, business and brand.');
    const { start, boundary, expected, currentCycle, packCycle, storagePack, interimCount, remainingMinor, totalUsageMinor } = readManifestFields(config, manifest);
    const query = new URLSearchParams({ customer_id: manifest.customerId, brand_id: config.brand, page_number: '0', page_size: '20' });
    const [authorization, paymentHistory, ...payments] = await Promise.all([
        providerGet(config, `/subscriptions/${manifest.authorizationId}`, fetcher), providerGet(config, `/payments?${query}`, fetcher),
        ...expected.map(payment => providerGet(config, `/payments/${payment.paymentId}`, fetcher)),
    ]);
    requireEvidence(authorization?.subscription_id === manifest.authorizationId && (authorization.business_id == null || authorization.business_id === config.business)
        && authorization.brand_id === config.brand && authorization.customer?.customer_id === manifest.customerId
        && authorization.product_id === manifest.productId && authorization.on_demand === true
        && authorization.status === 'active' && authorization.has_payment_method === true && authorization.cancel_at_next_billing_date === false
        && authorization.metadata?.callery_postpaid_operation_id === manifest.initial.operationId
        && authorization.metadata.callery_postpaid_purpose === 'setup',
    'Dodo did not verify the exact active fixture mandate and its saved payment method.');
    const expectedPayments = new Set(expected.map(payment => payment.paymentId));
    requireEvidence(Array.isArray(paymentHistory?.items) && paymentHistory.items.length === expectedPayments.size
        && paymentHistory.items.every(row => row?.brand_id === config.brand && row.customer?.customer_id === manifest.customerId
            && expectedPayments.delete(row.payment_id)), 'The fixture payment history contains a missing, duplicate, or unexpected charge.');
    const paymentDates = payments.map((row, index) => verifyNativePayment(config, manifest, row, expected[index]));
    const initialAt = paymentDates[0];
    const interimDates = paymentDates.slice(1, interimCount + 1);
    requireEvidence(initialAt === +start
        && interimDates.every((at, index) => initialAt < at && at < +boundary && (index === 0 || interimDates[index - 1] <= at))
        && expected.slice(interimCount + 1).every(({ nextCycle }, index) => {
            const at = paymentDates[interimCount + 1 + index];
            return +nextCycle.start <= at && at < +nextCycle.end;
        }),
    'The paid checkout, threshold and combined collection did not occur in the expected order and periods.');

    const user = await db.collection('users').findOne({ authSubject: manifest.subject }, {
        projection: { email: 1, localBilling: 1, billingSettings: 1, localAutomaticTopup: 1, billingAccount: 1, storageUsed: 1, storageAllocation: 1 },
    });
    const contract = user?.localBilling, usage = user?.billingAccount?.postpaidUsage;
    requireEvidence(user?.email?.endsWith('@example.invalid') && contract?.source === 'subscription' && contract.terms?.postpaid === true
        && contract.terms.interval === 'month' && contract.terms.price?.currency === 'USD' && contract.terms.price.amountMinor === baseMinor
        && matchesRef(config, contract.customer, 'customer', manifest.customerId) && matchesRef(config, contract.offer, 'offer', manifest.productId)
        && matchesRef(config, contract.initialPayment, 'payment', manifest.initial.paymentId)
        && matchesRef(config, contract.paidThrough?.payment, 'payment', expected.at(-1).paymentId)
        && matchesCycle(contract.paidThrough, currentCycle.start, currentCycle.end)
        && matchesCycle(usage?.cycle, currentCycle.start, currentCycle.end) && +usage.anchorAt === +start && usage.contractId === contract.contractId
        && usage.usagePlan === 'standard' && usage.outstandingMicros === 0
        && usage.purchaseOperationId === manifest.initial.operationId && matchesRef(config, usage.customer, 'customer', manifest.customerId)
        && matchesRef(config, usage.authorization, 'authorization', manifest.authorizationId) && matchesRef(config, usage.offer, 'offer', manifest.productId)
        && user.billingSettings?.usage?.transcription === !storagePack
        && typeof user.billingSettings.usage.storage === 'boolean' && (!storagePack || !user.billingSettings.usage.storage)
        && Number.isSafeInteger(user.billingSettings.usage.monthlyLimitMinor)
        && user.billingSettings.usage.monthlyLimitMinor >= (storagePack ? 0 : totalUsageMinor) && !user.localAutomaticTopup?.enabled
        && (user.billingAccount.prepaidFundedMicros ?? 0) === 0 && (user.billingAccount.prepaidSpentMicros ?? 0) === 0
        && (user.billingAccount.prepaidReservedMicros ?? 0) === 0 && usage.reservedMicros === 0 && !usage.pending,
    'Callery did not verify the same fixture, unchanged paid cadence, and drained postpaid balance without wallet funding.');
    if (storagePack) {
        const activePeriod = Object.values(user.billingAccount.localUsage?.periods ?? {}).find(period =>
            period.contractId === contract.contractId && matchesCycle(period, packCycle.start, packCycle.end));
        requireEvidence(contract.allowance?.storageBytes === storagePack.baseBytes && user.storageAllocation === storagePack.baseBytes
            && minor(user.storageUsed) && user.storageUsed > 0 && user.storageUsed <= storagePack.baseBytes
            && !contract.paidThrough.storageAddon && !contract.scheduledStorageAddon
            && minor(activePeriod?.storagePeakBytes) && activePeriod.storagePeakBytes > storagePack.baseBytes
            && activePeriod.storagePeakBytes <= storagePack.baseBytes + storagePack.tier.storageBytes
            && activePeriod?.allowance?.storageBytes === storagePack.baseBytes + storagePack.tier.storageBytes,
        'Callery did not verify the paid storage pack allowance, retained archive, and restored base capacity.');
    }
    const receipts = usage.receipts ?? {};
    requireEvidence(Object.keys(receipts).length === expected.length - 1, 'The fixture does not have the expected postpaid settlement receipts.');
    for (const [index, collection] of expected.slice(1).entries()) {
        verifyCollection(config, manifest, usage, receipts, collection, payments[index + 1]);
    }
    await Promise.all(expected.map(payment => verifySignedPayment(db, config, payment.paymentId)));
    return { stage: storagePack ? 'dodo-postpaid-storage-pack' : 'dodo-postpaid-threshold', environment: 'test', verified: true, automaticDeliveries: expected.length,
        currency: 'USD', basePrincipalMinor: baseMinor, postpaidThresholdMinor: thresholdMinor,
        thresholdPayments: interimCount, thresholdPrincipalMinor: interimCount * thresholdMinor,
        renewalPrincipalMinor: principal(expected[interimCount + 1]), renewalOveragePrincipalMinor: remainingMinor,
        ...(storagePack ? { renewalStoragePackPrincipalMinor: storagePack.tier.amountMinor, removalRenewalPrincipalMinor: principal(expected.at(-1)) } : {}),
        totalOveragePrincipalMinor: totalUsageMinor, outstandingMicros: 0 };
}

async function readPrivate(filename, message) {
    try {
        const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await file.stat();
            requireEvidence(stat.isFile() && !(stat.mode & 0o077) && stat.size <= 8192
                && (typeof process.getuid !== 'function' || stat.uid === process.getuid()), message);
            return await file.readFile('utf8');
        } finally { await file.close(); }
    } catch { throw new ProofError(message); }
}

async function readConfig(env) {
    const values = ['CALLERY_DODO_TEST_APP_URL', 'CALLERY_DODO_TEST_MONGODB_URI', 'DODO_PAYMENTS_BUSINESS_ID', 'DODO_PAYMENTS_BRAND_ID'];
    const missing = values.filter(name => !env[name]?.trim());
    if (!env.DODO_PAYMENTS_API_KEY?.trim() && !env.CALLERY_DODO_TEST_KEY_FILE?.trim()) missing.push('DODO_PAYMENTS_API_KEY or CALLERY_DODO_TEST_KEY_FILE');
    requireEvidence(missing.length === 0, `Missing dedicated Test Mode settings: ${missing.join(', ')}.`);
    const mongo = URL.parse(env.CALLERY_DODO_TEST_MONGODB_URI), keyFile = env.CALLERY_DODO_TEST_KEY_FILE?.trim();
    requireEvidence(mongo && ['mongodb:', 'mongodb+srv:'].includes(mongo.protocol) && /^\/callery_dodo_[\w]+$/.test(mongo.pathname),
        'Use a dedicated callery_dodo_ Test Mode database.');
    requireEvidence(!keyFile || !env.DODO_PAYMENTS_API_KEY?.trim(), 'Supply the Test Mode key directly or through a private file.');
    const key = keyFile ? (await readPrivate(keyFile, 'Use a private file for the Dodo Test Mode API key.')).trim() : env.DODO_PAYMENTS_API_KEY.trim();
    const business = env.DODO_PAYMENTS_BUSINESS_ID.trim(), brand = env.DODO_PAYMENTS_BRAND_ID.trim();
    requireEvidence(/^dodo_test_[\w.-]+$/.test(key) && id(business) && id(brand), 'Use the exact configured Dodo Test Mode key, business and brand.');
    return { app: testOrigin(env.CALLERY_DODO_TEST_APP_URL), mongo: mongo.href, database: mongo.pathname.slice(1), business, brand, key };
}

async function main() {
    const [input, ...extra] = process.argv.slice(2);
    requireEvidence(input && extra.length === 0, 'Supply --check or a private callery-dodo-postpaid-*.json proof manifest.');
    const config = await readConfig(process.env);
    if (input === '--check') {
        console.log(JSON.stringify({ environment: 'test', configured: true, hostedVerification: 'pending' }));
        return;
    }
    const filename = path.resolve(input), message = 'Use an owner-only callery-dodo-postpaid-*.json proof manifest directly under the system temporary directory.';
    requireEvidence(path.dirname(filename) === path.resolve(tmpdir()) && /^callery-dodo-postpaid-[\w.-]+\.json$/.test(path.basename(filename)), message);
    const raw = await readPrivate(filename, message);
    let manifest;
    try { manifest = JSON.parse(raw); }
    catch { throw new ProofError('Use a valid JSON proof manifest.'); }
    readManifestFields(config, manifest);
    const client = await MongoClient.connect(config.mongo, { serverSelectionTimeoutMS: 5000 });
    try { console.log(JSON.stringify(await verifyPostpaidThreshold(config, client.db(config.database), manifest))); }
    finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error instanceof ProofError ? error.message : 'The isolated MongoDB evidence check did not complete.');
        process.exitCode = 1;
    });
}
