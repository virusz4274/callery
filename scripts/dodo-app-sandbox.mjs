// Opt-in acceptance against a dedicated app, MongoDB database and the real Dodo sandbox.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashPassword } from 'better-auth/crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { utcMonthBoundary } from '../src/lib/billing/calendar.ts';
import { walletBalance } from '../src/lib/billing/retail-wallet.ts';

const owner = 'callery-dodo-app-sandbox';
const marker = 'dodoSandboxFixtureRunId';
const planStages = ['renewal', 'verify-renewal', 'schedule', 'confirm-schedule', 'verify-schedule',
    'replacement', 'immediate', 'confirm-immediate', 'verify-immediate'];
const retryStages = ['verify-renewal-decline', 'preview-renewal-retry', 'confirm-renewal-retry', 'verify-renewal-retry'];
const readOnlyStages = ['verify-decline', 'verify-refund', 'verify-operator-refund', 'verify-auto-repeat', 'verify-cancel'];
const stages = ['inspect', 'preflight', 'checkout', 'topup', 'mandate', 'resume', 'verify', 'auto', 'cancel', 'portal', 'lifetime', 'verify-lifetime', ...readOnlyStages, ...planStages, ...retryStages];
const sandboxApi = 'https://test.dodopayments.com';
const portalTestOrigin = 'https://test.customer.dodopayments.com';
const invoiceTestOrigins = ['https://test.checkout.dodopayments.com', portalTestOrigin];
const dodoWebhookPath = '/api/billing/webhooks/dodo';
const requiredWebhookEvents = ['payment.succeeded', 'payment.failed', 'subscription.active', 'refund.succeeded', 'subscription.cancelled', 'subscription.expired'];
const webhookPageLimit = 50;
const webhookPageBudget = 5;
const subscriptionCancelRoute = '/api/billing/subscription/cancel';
const renewalRecoveryRoute = '/api/billing/subscription/recovery';
const productRoles = ['standard', 'manualCredit', 'automaticMandate'];
const isId = value => typeof value === 'string' && /^[\w-]{1,200}$/.test(value);
const isTestKey = value => typeof value === 'string' && /^dodo_test_[\w.-]+$/.test(value);
const isRefundOperation = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const isMinor = value => Number.isSafeInteger(value) && value >= 0;
const isoNow = () => new Date().toISOString();

class DiagnosticError extends Error {}

async function readPrivate(filename, maxBytes = 65_536) {
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        assert.ok(stat.isFile() && !(stat.mode & 0o077) && stat.size <= maxBytes
            && (typeof process.getuid !== 'function' || stat.uid === process.getuid()), 'Use a private regular file owned by the current user.');
        return file.readFile('utf8');
    } finally { await file.close(); }
}

async function readTestKey() {
    const fromEnv = process.env.DODO_PAYMENTS_API_KEY?.trim();
    const filename = process.env.CALLERY_DODO_TEST_KEY_FILE?.trim();
    assert.ok(!filename || !fromEnv, 'Choose the test key environment variable or a private key file.');
    const key = filename ? (await readPrivate(filename, 4096)).trim() : fromEnv;
    assert.ok(isTestKey(key), 'Supply a Dodo test-mode API key.');
    return key;
}

async function providerGet(key, resource, id, fetcher = fetch) {
    assert.ok(isId(id), 'Invalid Dodo sandbox resource identifier.');
    return providerRead(key, resource, new URL(`/${resource}/${id}`, sandboxApi), fetcher);
}

async function providerRead(key, resource, url, fetcher = fetch) {
    let response;
    try {
        response = await fetcher(url, {
            method: 'GET', headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
    } catch { throw new DiagnosticError('Could not reach the Dodo sandbox.'); }
    if (!response.ok) throw new DiagnosticError(`Dodo sandbox ${resource} read returned HTTP ${response.status}.`);
    try { return await response.json(); }
    catch { throw new DiagnosticError('Dodo returned an invalid sandbox response.'); }
}

function billingInterval(value, count) {
    return ['Day', 'Week', 'Month', 'Year'].includes(value) && Number.isSafeInteger(count) && count > 0
        ? { unit: value, count } : null;
}

function inspectedProduct(product, id, role) {
    assert.ok(product?.product_id === id && isId(product.business_id) && isId(product.brand_id)
        && typeof product.is_recurring === 'boolean' && product.price, 'Dodo returned a different or incomplete product.');
    const price = product.price;
    const currency = typeof price.currency === 'string' && /^[A-Z]{3}$/.test(price.currency) ? price.currency : null;
    const amountMinor = isMinor(price.price) ? price.price : null;
    const billingFrequency = billingInterval(price.payment_frequency_interval, price.payment_frequency_count);
    const subscriptionTerm = billingInterval(price.subscription_period_interval, price.subscription_period_count);
    const taxInclusive = typeof price.tax_inclusive === 'boolean' ? price.tax_inclusive : null;
    const type = ['recurring_price', 'one_time_price', 'usage_based_price'].includes(price.type) ? price.type : null;
    const payWhatYouWant = price.pay_what_you_want === true;
    const issues = [];
    const recurring = role !== 'manualCredit';
    if (type !== (recurring ? 'recurring_price' : 'one_time_price') || product.is_recurring !== recurring || currency !== 'USD') issues.push('unexpected_price_type_or_currency');
    if (!Array.isArray(product.credit_entitlements) || product.credit_entitlements.length || product.addons?.length
        || product.entitlements?.length || product.license_key_enabled === true) issues.push('provider_entitlements_or_addons');
    if (price.discount || price.discount_bps || price.purchasing_power_parity || price.trial_period_days) issues.push('discounted_localized_or_trial_price');
    if (role !== 'automaticMandate' && taxInclusive !== false) issues.push('tax_exclusive_principal_not_explicit');
    const months = interval => !interval ? 0 : interval.unit === 'Year' ? 12 * interval.count : interval.unit === 'Month' ? interval.count : 0;
    if (role === 'standard' && (amountMinor === null || amountMinor === 0 || payWhatYouWant
        || billingFrequency?.count !== 1 || months(billingFrequency) === 0 || months(subscriptionTerm) <= months(billingFrequency))) issues.push('standard_price_or_renewal_term');
    if (role === 'manualCredit' && (amountMinor === null || (payWhatYouWant ? amountMinor > 500 : amountMinor !== 500))) issues.push('manual_product_cannot_sell_500_minor_units');
    if (role === 'automaticMandate' && (amountMinor === null || !billingFrequency || !subscriptionTerm)) issues.push('incomplete_mandate_product_terms');
    return { productId: id, currency, amountMinor, type, recurring: product.is_recurring, taxInclusive,
        payWhatYouWant, billingFrequency, subscriptionTerm, issues };
}

export async function inspectDodoProducts(manifest, key, fetcher = fetch) {
    assert.ok(isTestKey(key), 'Supply a Dodo test-mode API key.');
    assert.ok(manifest?.environment === 'test' && productRoles.every(role => isId(manifest[role]))
        && new Set(productRoles.map(role => manifest[role])).size === productRoles.length, 'Use a test manifest with three distinct product IDs.');
    const rows = await Promise.all(productRoles.map(role => providerGet(key, 'products', manifest[role], fetcher)));
    const products = Object.fromEntries(productRoles.map((role, index) => [role, inspectedProduct(rows[index], manifest[role], role)]));
    const [{ business_id: businessId, brand_id: brandId }] = rows;
    assert.ok(rows.every(row => row.business_id === businessId && row.brand_id === brandId), 'The Dodo products do not share one business and brand.');
    return { stage: 'inspect', environment: 'test', businessId, brandId, products };
}

function isolatedAppOrigin(input) {
    const app = typeof input === 'string' && URL.parse(input);
    assert.ok(app?.protocol === 'https:' && app.href === app.origin + '/' && !app.username && !app.password
        && !['getcallery.com', 'app.getcallery.com'].includes(app.hostname.replace(/\.$/, '')),
    'Supply the isolated HTTPS test app origin.');
    return app.origin;
}

async function inspectDodoWebhook(key, app, fetcher) {
    const endpoint = new URL(dodoWebhookPath, app).href;
    const url = new URL('/webhooks', sandboxApi);
    url.searchParams.set('limit', String(webhookPageLimit));
    const cursors = new Set();
    let matching;
    let configured = false;
    for (let page = 0; page < webhookPageBudget; page++) {
        const result = await providerRead(key, 'webhooks', url, fetcher);
        assert.ok(Array.isArray(result?.data) && result.data.length <= webhookPageLimit && typeof result.done === 'boolean',
            'Dodo returned an invalid webhook list.');
        for (const row of result.data) {
            if (typeof row?.url !== 'string' || URL.parse(row.url)?.href !== endpoint) continue;
            configured = true;
            assert.ok(row.disabled == null || typeof row.disabled === 'boolean', 'Dodo returned an invalid webhook status.');
            if (row.disabled === true) continue;
            assert.ok(!matching, 'More than one enabled Dodo webhook targets this app route.');
            matching = row;
        }
        if (result.done) {
            assert.ok(configured, 'Register the Dodo Test Mode webhook at the exact isolated app route.');
            assert.ok(matching, 'Enable the Dodo Test Mode webhook for the isolated app.');
            const filters = matching.filter_types;
            assert.ok(filters == null || Array.isArray(filters) && filters.every(event => typeof event === 'string'),
                'Dodo returned invalid webhook event filters.');
            const missing = filters == null ? [] : requiredWebhookEvents.filter(event => !filters.includes(event));
            if (missing.length) throw new DiagnosticError(`The Dodo Test Mode webhook is missing required event filters: ${missing.join(', ')}.`);
            return { configured: true, requiredEvents: [...requiredWebhookEvents], signedDelivery: 'pending' };
        }
        const cursor = result.iterator;
        assert.ok(typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 4096 && !cursors.has(cursor),
            'Dodo returned an invalid webhook pagination cursor.');
        cursors.add(cursor);
        url.searchParams.set('iterator', cursor);
    }
    throw new DiagnosticError('Dodo webhook pagination exceeded the preflight read budget.');
}

export async function preflightDodoSandbox(manifest, key, appOrigin, fetcher = fetch) {
    const app = isolatedAppOrigin(appOrigin);
    const products = await inspectDodoProducts(manifest, key, fetcher);
    assert.ok(Object.values(products.products).every(product => product.issues.length === 0),
        'A Dodo Test Mode product does not match its fixture role. Run inspect for product details.');
    const webhook = await inspectDodoWebhook(key, app, fetcher);
    return { ...products, stage: 'preflight', webhook };
}

async function readConfig(readOnly = false) {
    const app = isolatedAppOrigin(process.env.CALLERY_DODO_TEST_APP_URL);
    const mongo = new URL(process.env.CALLERY_DODO_TEST_MONGODB_URI || '');
    const business = process.env.DODO_PAYMENTS_BUSINESS_ID?.trim();
    const brand = process.env.DODO_PAYMENTS_BRAND_ID?.trim();
    const key = await readTestKey();
    const cron = process.env.CRON_SECRET?.trim();
    assert.match(mongo.pathname, /^\/callery_dodo_[\w]+$/, 'Use a dedicated callery_dodo_ test database.');
    assert.ok(isId(business), 'Supply the test Dodo business ID.');
    if (readOnly || brand) assert.ok(isId(brand), 'Supply the test Dodo brand ID.');
    if (!readOnly) assert.ok(cron && cron.length >= 24, 'Supply the isolated app cron secret.');
    return { app, mongo: mongo.href, business, brand, key, cron };
}

async function readState(filename, config, create = true) {
    const file = path.resolve(filename);
    assert.equal(path.dirname(file), path.resolve(tmpdir()), 'Keep the private run state directly under the temporary directory.');
    assert.match(path.basename(file), /^callery-dodo-[\w.-]+\.json$/);
    try {
        const state = JSON.parse(await readPrivate(file));
        assert.equal(state.owner, owner);
        assert.equal(state.origin, config.app);
        assert.equal(state.business, config.business);
        if (state.brand) assert.equal(state.brand, config.brand);
        assert.equal(state.database, new URL(config.mongo).pathname);
        return { file, state };
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) throw new DiagnosticError('The existing private sandbox state file is required.');
        const run = randomUUID();
        const state = {
            owner, run, origin: config.app, business: config.business, ...(config.brand ? { brand: config.brand } : {}), database: new URL(config.mongo).pathname,
            subject: new ObjectId().toHexString(), credential: new ObjectId().toHexString(),
            email: `callery-dodo-${run}@example.invalid`, password: randomBytes(32).toString('base64url'), checks: [],
        };
        await writeFile(file, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
        return { file, state };
    }
}

async function save(file, state) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
}

async function appResponse(config, pathname, method = 'GET', body, token, fetcher = fetch) {
    const result = await fetcher(new URL(pathname, config.app), {
        method, redirect: 'manual', signal: AbortSignal.timeout(90_000),
        headers: { Origin: config.app, ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!result.ok) throw new DiagnosticError(`${method} ${pathname} returned HTTP ${result.status}`);
    return result;
}

async function request(config, pathname, method, body, token, fetcher) {
    return (await appResponse(config, pathname, method, body, token, fetcher)).json();
}

async function profileFor(db, state) {
    const profile = await db.collection('users').findOne({ authSubject: state.subject, email: state.email, [marker]: state.run });
    assert.ok(profile, 'The isolated application must own this exact fixture profile.');
    return profile;
}

async function signIn(config, db, state) {
    const identity = new ObjectId(state.subject);
    const credential = new ObjectId(state.credential);
    const existing = await db.collection('user').findOne({ _id: identity });
    const now = new Date();
    if (existing) {
        assert.equal(existing[marker], state.run);
        assert.equal(existing.email, state.email);
    } else {
        await db.collection('user').insertOne({ _id: identity, email: state.email, name: 'Callery Dodo fixture',
            emailVerified: true, createdAt: now, updatedAt: now, [marker]: state.run });
    }
    const account = await db.collection('account').findOne({ _id: credential });
    if (account) {
        assert.equal(account.userId.toString(), state.subject);
        assert.equal(account[marker], state.run);
    } else {
        await db.collection('account').insertOne({ _id: credential, userId: identity, accountId: state.subject, providerId: 'credential',
            password: await hashPassword(state.password), createdAt: now, updatedAt: now, [marker]: state.run });
    }
    let token;
    if (typeof state.sessionToken === 'string' && state.sessionToken) {
        const session = await request(config, '/api/auth/get-session', 'GET', undefined, state.sessionToken).catch(error => {
            if (error instanceof DiagnosticError && /returned HTTP (401|403)$/.test(error.message)) return null;
            throw error;
        });
        if (session?.user) {
            assert.equal(session.user.id, state.subject);
            token = state.sessionToken;
        }
    }
    if (!token) {
        const login = await request(config, '/api/auth/sign-in/email', 'POST', { email: state.email, password: state.password });
        assert.equal(login.user.id, state.subject);
        assert.ok(typeof login.token === 'string' && login.token);
        token = state.sessionToken = login.token;
    }
    const marked = await db.collection('users').updateOne({ authSubject: state.subject, email: state.email,
        $or: [{ [marker]: { $exists: false } }, { [marker]: state.run }] }, { $set: { [marker]: state.run } });
    assert.equal(marked.matchedCount, 1, 'The app and this program must share the dedicated fixture database.');
    return token;
}

function hosted(result, invoice = false) {
    const url = new URL(result.url);
    assert.ok(!url.username && !url.password && (invoice ? invoiceTestOrigins.includes(url.origin)
        : url.origin === 'https://test.checkout.dodopayments.com'), 'Only follow Dodo test-mode checkout.');
    return url.href;
}

async function publishedOffer(db, config, plan) {
    const key = createHash('sha256').update(JSON.stringify(['dodo', config.business, 'test'])).digest('hex');
    const pointer = await db.collection('billing_offer_pointers').findOne({ _id: key });
    const publication = pointer && await db.collection('billing_offer_publications').findOne({
        _id: pointer.publicationId, 'scope.provider': 'dodo', 'scope.environment': 'test', 'scope.merchantAccount': config.business,
    });
    const offer = publication?.offers.find(row => row.planKey === plan && ['month', 'year'].includes(row.interval));
    const productId = publication?.bindings.find(row => row.offerVersion === offer?.catalogVersion)?.productId;
    assert.ok(offer && isId(productId), 'Publish the selected recurring offer and product binding in the isolated Dodo catalog first.');
    return { ...offer, productId };
}

export async function refreshPending(db, state) {
    const pending = state.pending;
    assert.ok(pending, 'Start a staged checkout first.');
    if (['replacement', 'immediate'].includes(pending.stage)) delete pending.url;
    const profile = await profileFor(db, state);
    if (pending.stage === 'renewal') {
        if (pending.failedRenewal && profile.localBilling?.renewalRecovery) {
            captureSavedRetry(profile, pending, state);
        }
        return pending;
    }
    if (pending.stage === 'schedule' || pending.stage === 'immediate') {
        const immediate = pending.stage === 'immediate';
        const operation = immediate ? profile.billingImmediateUpgrade : profile.localBilling?.planChange;
        if (operation && operation.id !== pending.previousOperationId && operation.target?.catalogVersion === pending.offerVersion
            && operation.target.offer?.id === pending.productId
            && (pending.operationId || new Date(immediate ? operation.quoteExpiresAt : operation.expiresAt) > new Date(pending.intentAt)) && (immediate
                ? operation.sourceContractId === pending.source.contractId && operation.sourcePayment?.id === pending.source.paidPaymentId
                : profile.localBilling?.contractId === pending.source.contractId && operation.sourceVersion === pending.source.catalogVersion
                    && +operation.effectiveAt === Date.parse(pending.source.paidThrough))) {
            assert.ok(!pending.operationId || pending.operationId === operation.id, 'The saved plan-change operation was replaced.');
            pending.operationId = operation.id;
            if (immediate) {
                if (pending.grossMinor !== undefined) assert.ok(pending.grossMinor === operation.terms.gross.amountMinor && pending.taxMinor === operation.taxMinor,
                    'The saved immediate upgrade amount changed.');
                pending.grossMinor = operation.terms.gross.amountMinor;
                pending.taxMinor = operation.taxMinor;
            }
        }
    } else if (pending.stage === 'mandate') {
        const funding = profile.localAutomaticTopup;
        const enrollment = funding?.enrollment;
        if (!pending.operationId && enrollment?.startedAt >= new Date(pending.intentAt)) pending.operationId = enrollment.operationId;
        if (enrollment?.operationId === pending.operationId && enrollment?.url) pending.url = hosted(enrollment);
    } else {
        const purpose = ['checkout', 'replacement'].includes(pending.stage) ? 'subscription' : pending.stage === 'lifetime' ? 'lifetime' : 'wallet_topup';
        const purchase = await db.collection('billing_provider_purchases').findOne({
            subject: state.subject, purpose, ...(pending.operationId ? { _id: pending.operationId } : { createdAt: { $gte: new Date(pending.intentAt) } }),
            ...(pending.offerVersion ? { offerVersion: pending.offerVersion } : {}),
            ...(pending.stage === 'lifetime' ? { 'terms.conversion.sourceContractId': pending.sourceContractId } : {}),
            ...(pending.stage === 'replacement' ? { 'terms.replacement.sourceContractId': pending.source.contractId } : {}),
            'scope.provider': 'dodo', 'scope.environment': 'test', 'scope.merchantAccount': state.business,
        }, { sort: { createdAt: 1 } });
        if (purchase) {
            pending.operationId = purchase._id;
            // Replacement continuation must use the app's fresh source verification.
            if (pending.stage !== 'replacement' && purchase.url) pending.url = hosted(purchase);
        }
    }
    return pending;
}

async function requireDelivery(db, config, reference, providerEventType, relatedPayment) {
    const delivery = await db.collection('billing_provider_event_inbox').findOne({
        'event.provider': 'dodo', discoveryPartition: { $exists: false },
        'event.merchantAccount': config.business, 'event.resource.id': reference, 'event.providerEventType': providerEventType,
        'event.environment': 'test', status: 'processed',
        ...(relatedPayment ? { 'event.relatedPayment.id': relatedPayment } : {}),
    });
    assert.ok(delivery, 'The expected signed Dodo delivery has not been processed.');
}

function isOwnedReference(config, reference, kind) {
    return reference?.provider === 'dodo' && reference.environment === 'test' && reference.merchantAccount === config.business
        && reference.kind === kind && isId(reference.id);
}

function testReference(config, kind, id) {
    assert.ok(isId(id), 'Dodo omitted the test resource ID.');
    return { provider: 'dodo', merchantAccount: config.business, environment: 'test', kind, id };
}

async function retrievePayment(config, ref, customer, expectedStatus = 'succeeded', fetcher = fetch) {
    assert.ok(isOwnedReference(config, ref, 'payment'), 'The payment must belong to the exact Dodo test account.');
    const payment = await providerGet(config.key, 'payments', ref.id, fetcher);
    assert.equal(payment.business_id, config.business);
    if (config.brand) assert.equal(payment.brand_id, config.brand);
    assert.ok(isId(payment.customer?.customer_id), 'Dodo omitted the payment customer.');
    if (customer) assert.ok(isOwnedReference(config, customer, 'customer') && payment.customer.customer_id === customer.id,
        'The payment belongs to a different fixture customer.');
    assert.equal(payment.payment_id, ref.id);
    if (expectedStatus !== null) assert.equal(payment.status, expectedStatus);
    return payment;
}

function prepaidLots(profile) {
    return Object.values(profile.billingAccount?.fundingLots ?? {}).filter(lot => lot.kind === 'prepaid');
}

const equalTime = (left, right) => left != null && right != null && +new Date(left) === +new Date(right);

function walletTotals(profile) {
    return Object.fromEntries(['prepaidFundedMicros', 'prepaidSpentMicros', 'prepaidReservedMicros'].map(field => [field, profile.billingAccount?.[field] ?? 0]));
}

function snapshotSubscription(config, profile) {
    const local = profile.localBilling, coverage = local?.paidThrough;
    assert.ok(local?.source === 'subscription' && isId(local.contractId) && coverage
        && isOwnedReference(config, local.customer, 'customer') && isOwnedReference(config, local.subscription, 'subscription')
        && isOwnedReference(config, local.offer, 'offer') && isOwnedReference(config, coverage.payment, 'payment')
        && isOwnedReference(config, local.initialPayment, 'payment') && +coverage.start < +coverage.end,
    'Use an already verified recurring test subscription for this stage.');
    assert.ok(config.brand && !profile.localAutomaticTopup?.enabled && !profile.localAutomaticTopup?.charge && !profile.localAutomaticTopup?.enrollment,
        'Supply the test brand and keep automatic usage funding off for subscription verification.');
    return {
        contractId: local.contractId, customer: local.customer, subscription: local.subscription, offer: local.offer,
        initialPayment: local.initialPayment, catalogVersion: local.terms.catalogVersion, planKey: local.terms.planKey,
        principalMinor: local.terms.price.amountMinor, allowance: local.allowance,
        interval: local.terms.interval, usageAnchor: (local.usageAnchorAt ?? local.activatedAt)?.toISOString(),
        paidFrom: coverage.start.toISOString(), paidThrough: coverage.end.toISOString(), paidPaymentId: coverage.payment.id,
        wallet: walletTotals(profile),
    };
}

function assertSavedSubscription(config, local, source) {
    assert.ok(local?.source === 'subscription' && local.contractId === source.contractId
        && isOwnedReference(config, local.customer, 'customer') && local.customer.id === source.customer.id
        && isOwnedReference(config, local.subscription, 'subscription') && local.subscription.id === source.subscription.id,
    'The app no longer owns the originally staged test subscription.');
}

async function nativeSubscription(config, reference, customer, fetcher = fetch) {
    assert.ok(config.brand && isOwnedReference(config, reference, 'subscription') && isOwnedReference(config, customer, 'customer'),
        'The subscription must belong to the exact Dodo test account.');
    const row = await providerGet(config.key, 'subscriptions', reference.id, fetcher);
    assert.ok(row.subscription_id === reference.id && row.brand_id === config.brand && row.customer?.customer_id === customer.id && row.on_demand === false,
        'The native subscription does not match this fixture.');
    return row;
}

/** Dodo's dynamic link is opaque. Only check its documented origin and any visible identities. */
function testPortalLink(value, config, customerId) {
    const url = typeof value === 'string' ? URL.parse(value) : null;
    assert.ok(url?.protocol === 'https:' && url.origin === portalTestOrigin && !url.username && !url.password,
        'The app must return an HTTPS Dodo Test Mode portal link.');
    const loginTenant = /^\/login\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    assert.ok((!loginTenant || loginTenant === config.business) && url.searchParams.getAll('business_id').every(id => id === config.business)
        && url.searchParams.getAll('customer_id').every(id => id === customerId), 'The portal link names a different test business or customer.');
    assert.ok((url.pathname !== '/' && !loginTenant) || url.search || url.hash, 'The app must return a dynamic portal session link.');
    return url.href;
}

export async function launchDodoTestPortal(config, db, state, fetcher = fetch, now = new Date()) {
    const profile = await profileFor(db, state), local = profile.localBilling, coverage = local?.paidThrough;
    assert.ok(!state.pending && isId(config.brand) && local?.source === 'subscription' && local.state === 'active' && coverage?.end > now
        && !local.cancelAtPeriodEnd && isOwnedReference(config, local.customer, 'customer') && isOwnedReference(config, local.subscription, 'subscription')
        && isOwnedReference(config, local.offer, 'offer') && isOwnedReference(config, local.initialPayment, 'payment')
        && isOwnedReference(config, coverage.payment, 'payment')
        && state.checks.some(check => ['checkout', 'replacement'].includes(check.stage) && check.automaticDelivery === true
            && check.paymentId === local.initialPayment.id), 'Use a verified active recurring fixture before opening the test portal.');
    const token = state.sessionToken;
    assert.ok(typeof token === 'string' && token, 'Use the existing authenticated fixture session from the checkout verification.');
    const session = await request(config, '/api/auth/get-session', 'GET', undefined, token, fetcher);
    assert.ok(session?.user?.id === state.subject && session.user.email === state.email, 'The app session does not belong to the verified fixture.');
    const status = await request(config, '/api/billing/status', 'GET', undefined, token, fetcher);
    assert.ok(status.capabilities?.portal === true && status.usageReady === true && status.renewalRecovery?.state !== 'pending'
        && !status.subscription?.cancelAtPeriodEnd && equalTime(status.subscription?.paidThrough, coverage.end),
    'The app must advertise the portal for the owned, fully paid test subscription.');

    const [nativeCustomer, subscription, payment] = await Promise.all([
        providerGet(config.key, 'customers', local.customer.id, fetcher),
        nativeSubscription(config, local.subscription, local.customer, fetcher),
        retrievePayment(config, coverage.payment, local.customer, 'succeeded', fetcher),
    ]);
    assert.ok(nativeCustomer.customer_id === local.customer.id && nativeCustomer.business_id === config.business
        && nativeCustomer.email === state.email && nativeCustomer.blocked_at == null,
    'The native Dodo customer does not match the existing fixture in this test business.');
    assert.ok(subscription.status === 'active' && subscription.product_id === local.offer.id && subscription.has_payment_method === true
        && subscription.cancel_at_next_billing_date === false && equalTime(subscription.next_billing_date, coverage.end),
    'The native Dodo subscription does not match the fixture’s paid coverage and payment-method baseline.');
    assertNativeRecurringPayment(payment, { subscriptionId: local.subscription.id, startsAt: coverage.start, endsAt: coverage.end,
        principalMinor: local.terms.price.amountMinor, productId: local.offer.id, kinds: ['new', 'renewal', 'plan_change'] });

    const response = await appResponse(config, '/api/billing/portal', 'POST', { returnUrl: '/settings?tab=billing' }, token, fetcher);
    const cache = response.headers.get('cache-control')?.toLowerCase().split(',').map(directive => directive.trim()) ?? [];
    assert.ok(cache.includes('private') && cache.includes('no-store'), 'The app portal response must keep the customer session private and out of caches.');
    const url = testPortalLink((await response.json())?.url, config, local.customer.id);
    const after = await profileFor(db, state);
    assert.deepEqual(after.localBilling, local, 'Opening the portal must preserve paid coverage and subscription settings.');
    assert.deepEqual(after.billingEntitlement, profile.billingEntitlement, 'Opening the portal must preserve the fixture entitlement.');
    assert.deepEqual(after.billingAccount, profile.billingAccount, 'Opening the portal must preserve the wallet and usage accounting.');
    const launchedAt = now.toISOString();
    return {
        privateSession: { url, launchedAt },
        proof: { stage: 'portal', portalLaunchVerified: true, environment: 'test', hostedOrigin: portalTestOrigin, browserReview: 'pending',
            requiredBrowserChecks: [
                'Open directly as the fixture customer and review the expected subscription and downloadable receipt.',
                'Confirm payment-method management and the return link to the isolated Callery billing settings.',
                'Confirm cancellation is available only at the next billing date and paid access stays available to that date.',
                'Confirm immediate cancellation, plan changes, pausing, retention offers and customer-initiated retries are disabled.',
            ] },
    };
}

async function listPaymentIds(config, customer, { subscription, since, status, requireUnique = false } = {}, fetcher = fetch) {
    assert.ok(config.brand && isOwnedReference(config, customer, 'customer')
        && (!subscription || isOwnedReference(config, subscription, 'subscription') || isOwnedReference(config, subscription, 'authorization')),
        'Payment history must use the exact test customer and brand.');
    const ids = new Set();
    for (let page = 0; page < 3; page++) {
        const url = new URL('/payments', sandboxApi);
        url.search = new URLSearchParams({ customer_id: customer.id, brand_id: config.brand, page_number: String(page), page_size: '20',
            ...(subscription ? { subscription_id: subscription.id } : {}),
            ...(since ? { created_at_gte: new Date(since).toISOString() } : {}), ...(status ? { status } : {}) });
        const response = await providerRead(config.key, 'payments', url, fetcher);
        assert.ok(Array.isArray(response.items), 'Dodo did not return a bounded payment list.');
        for (const item of response.items) {
            assert.ok(isId(item.payment_id) && item.brand_id === config.brand && item.customer?.customer_id === customer.id,
                'The payment list includes a different test scope.');
            assert.ok(!requireUnique || !ids.has(item.payment_id), 'The native payment listing repeats a payment identifier.');
            ids.add(item.payment_id);
        }
        if (response.items.length < 20) return [...ids];
    }
    throw new DiagnosticError('The fixture history is too large to verify that only the expected payment was collected.');
}

function noPaymentReversals(payment) {
    return Array.isArray(payment.refunds) && payment.refunds.length === 0 && Array.isArray(payment.disputes) && payment.disputes.length === 0
        && (payment.refund_status == null || payment.refund_status === 'none');
}

async function readAutomaticTopupLot(db, profile, state, config, paymentId) {
    const scoped = createHash('sha256').update(JSON.stringify(['dodo', config.business, 'test', paymentId])).digest('hex');
    const receiptId = `wallet-payment:${scoped}`;
    const key = createHash('sha256').update(receiptId).digest('hex');
    const lot = profile.billingAccount?.fundingLots?.[key] ?? (await db.collection('billing_wallet_archive').findOne({
        _id: `funding:${key}`, authSubject: state.subject, kind: 'funding',
    }))?.data;
    assert.ok(lot?.id === receiptId && lot.kind === 'prepaid' && lot.source === 'dodo' && lot.reference === paymentId
        && lot.amountMicros === 5_000_000 && lot.creditedMicros === 0 && !lot.revokedMicros && !lot.refundHeldMicros
        && !lot.reversalReceipts?.length && (lot.spentMicros === undefined || isMinor(lot.spentMicros) && lot.spentMicros <= lot.amountMicros)
        && Number.isFinite(+new Date(lot.createdAt)), 'Each verified Dodo purchase must have exactly one original USD 5 wallet lot.');
    return lot;
}

/** Verify two ordinary low-balance blocks under the existing mandate. This stage never runs a worker. */
export async function verifyRepeatedAutomaticTopups(config, db, profile, state, fetcher = fetch) {
    const funding = profile.localAutomaticTopup, customer = profile.localBilling?.customer, authorization = funding?.authorization;
    const first = state.checks.find(check => check.stage === 'auto' && check.automaticDelivery === true && isId(check.paymentId));
    assert.ok(!state.pending && first && state.checks.some(check => check.stage === 'mandate' && check.automaticDelivery === true)
        && !state.checks.some(check => check.stage === 'topup') && isOwnedReference(config, customer, 'customer')
        && isOwnedReference(config, authorization, 'authorization') && isId(funding.authorizedEnrollmentId),
    'Verify the original test mandate and first automatic purchase before checking a repeat.');
    assert.ok(funding.enabled === true && profile.billingSettings?.allowOverage === true && !funding.enrollment && !funding.charge && !funding.issue
        && !funding.demand && funding.coverRequestedUsage !== true && funding.coverStorageUploads !== true
        && funding.amountMinor === 500 && isMinor(funding.thresholdMinor) && funding.thresholdMinor < 500
        && funding.dailyCapMinor === 500 && funding.monthlyCapMinor === 1000,
    'Use the settled threshold-only fixture with the original USD 5 daily and USD 10 monthly limits.');

    const [nativeMandate, ids] = await Promise.all([
        providerGet(config.key, 'subscriptions', authorization.id, fetcher),
        listPaymentIds(config, customer, { subscription: authorization, requireUnique: true }, fetcher),
    ]);
    assert.ok(nativeMandate.subscription_id === authorization.id && nativeMandate.brand_id === config.brand
        && nativeMandate.customer?.customer_id === customer.id && nativeMandate.on_demand === true && nativeMandate.status === 'active'
        && nativeMandate.has_payment_method === true && nativeMandate.cancel_at_next_billing_date === false
        && nativeMandate.metadata?.callery_purpose === 'funding_authorization'
        && nativeMandate.metadata.callery_operation_id === funding.authorizedEnrollmentId, 'Dodo has not proved the same active test mandate.');
    const all = await Promise.all(ids.map(id => retrievePayment(config, testReference(config, 'payment', id), customer, null, fetcher)));
    const charges = all.filter(row => !(row.metadata?.callery_purpose === 'funding_authorization'
        && row.metadata.callery_operation_id === funding.authorizedEnrollmentId && row.subscription_id === authorization.id
        && row.total_amount === 0 && row.status === 'succeeded' && noPaymentReversals(row)));
    assert.ok(charges.length === 2 && charges.every(row => row.charge_type === 'on_demand' && row.subscription_id === authorization.id
        && row.status === 'succeeded' && row.metadata?.callery_purpose === 'wallet_topup' && isId(row.metadata.callery_operation_id)
        && row.currency === 'USD' && isMinor(row.tax) && isMinor(row.total_amount) && row.total_amount - row.tax === 500
        && row.is_update_payment_method === false && row.is_multi_subscription === false && row.includes_usage === false
        && Array.isArray(row.subscription_ids) && (row.subscription_ids.length === 0
            || row.subscription_ids.length === 1 && row.subscription_ids[0] === authorization.id)
        && Array.isArray(row.service_periods) && row.service_periods.length === 0 && !row.discount_id && !row.discounts?.length
        && noPaymentReversals(row) && typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at)))
        && new Set(charges.map(row => row.metadata.callery_operation_id)).size === 2,
    'The complete mandate history must show exactly two distinct successful USD 5 principal purchases and no additional charge attempts.');
    const [earlier, later] = charges.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const dates = [earlier, later].map(row => new Date(row.created_at).toISOString().slice(0, 10));
    const month = dates[0].slice(0, 7);
    assert.ok(earlier.payment_id === first.paymentId && dates[0] !== dates[1] && dates[1].slice(0, 7) === month
        && Date.parse(first.verifiedAt) < Date.parse(later.created_at), 'Verify the first charge before using credit again on a later UTC day of the same month.');
    if (first.capCounters) assert.ok(first.capCounters.daily?.period === dates[0] && first.capCounters.daily.amountMinor === 500
        && first.capCounters.monthly?.period === month && first.capCounters.monthly.amountMinor === 500,
    'The saved first-charge cap counters do not match the original USD 5 principal.');
    assert.ok(funding.daily?.period === dates[1] && funding.daily.amountMinor === 500
        && funding.monthly?.period === month && funding.monthly.amountMinor === 1000,
    'The repeat must use the next UTC daily allowance and reach the monthly cap using principal before tax.');

    const firstLot = await readAutomaticTopupLot(db, profile, state, config, earlier.payment_id);
    const secondLot = await readAutomaticTopupLot(db, profile, state, config, later.payment_id);
    assert.ok(Date.parse(earlier.created_at) <= +new Date(firstLot.createdAt) && +new Date(firstLot.createdAt) <= Date.parse(first.verifiedAt)
        && Date.parse(later.created_at) <= +new Date(secondLot.createdAt),
    'The first paid wallet receipt must settle before the second charge is created.');
    await Promise.all(charges.map(row => requireDelivery(db, config, row.payment_id, 'payment.succeeded')));
    const { prepaidFundedMicros, prepaidSpentMicros, prepaidReservedMicros } = walletTotals(profile);
    const hotLots = prepaidLots(profile);
    assert.ok(hotLots.every(lot => [firstLot.id, secondLot.id].includes(lot.id)) && new Set(hotLots.map(lot => lot.id)).size === hotLots.length
        && prepaidFundedMicros === 10_000_000 && prepaidSpentMicros === (firstLot.spentMicros ?? 0) + (secondLot.spentMicros ?? 0)
        && (firstLot.spentMicros ?? 0) >= (500 - funding.thresholdMinor) * 10_000 && isMinor(prepaidReservedMicros)
        && prepaidFundedMicros >= prepaidSpentMicros + prepaidReservedMicros,
    'Spend the first deposit down through ordinary fixture use and verify exactly USD 10 credited once across both receipts.');
    return { stage: 'verify-auto-repeat', verified: true, automaticDelivery: true, purchases: 2, principalPerPurchaseMinor: 500,
        grossTotalMinor: earlier.total_amount + later.total_amount, currency: 'USD', utcChargeDays: dates,
        firstCapCountersObserved: Boolean(first.capCounters), daily: { period: dates[1], amountMinor: 500, capMinor: 500 },
        monthly: { period: month, amountMinor: 1000, capMinor: 1000 } };
}

export function assertNativeRecurringPayment(payment, { subscriptionId, startsAt, endsAt, principalMinor, kinds, productId }) {
    const period = payment.service_periods?.[0];
    assert.ok(kinds.includes(payment.charge_type) && payment.status === 'succeeded' && payment.currency === 'USD'
        && isMinor(payment.total_amount) && isMinor(payment.tax) && payment.total_amount - payment.tax === principalMinor
        && payment.is_multi_subscription === false && payment.includes_usage === false && payment.is_update_payment_method === false
        && payment.subscription_ids?.length === 1 && payment.subscription_ids[0] === subscriptionId
        && payment.service_periods?.length === 1 && period.subscription_id === subscriptionId
        && equalTime(period.starts_at, startsAt) && equalTime(period.ends_at, endsAt) && new Date(endsAt) > new Date(startsAt)
        && (payment.product_cart == null || Array.isArray(payment.product_cart) && (payment.product_cart.length === 0 || payment.product_cart.length === 1
            && payment.product_cart[0].product_id === productId && payment.product_cart[0].quantity === 1)) && noPaymentReversals(payment),
    'The native payment does not prove the exact recurring principal, subscription and service dates.');
}

export async function verifyInitialDodoCheckout(config, profile, pending, purchase, payment, fetcher = fetch) {
    const local = profile.localBilling, coverage = local?.paidThrough, terms = purchase?.terms;
    assert.ok(isId(config.brand) && local?.source === 'subscription' && local.contractId === pending.operationId
        && purchase?._id === pending.operationId && purchase.purpose === 'subscription' && purchase.offerVersion === pending.offerVersion
        && terms?.planKey === pending.plan && ['month', 'year'].includes(terms.interval) && terms.interval === local.terms?.interval
        && (purchase.price?.currency ?? '').toUpperCase() === 'USD' && isMinor(purchase.price.amountMinor) && purchase.price.amountMinor > 0
        && isOwnedReference(config, local.offer, 'offer') && isOwnedReference(config, purchase.offer, 'offer') && local.offer.id === purchase.offer.id
        && isOwnedReference(config, local.subscription, 'subscription') && isOwnedReference(config, local.customer, 'customer')
        && isOwnedReference(config, local.initialPayment, 'payment') && local.initialPayment.id === payment.payment_id
        && isOwnedReference(config, coverage?.payment, 'payment') && isOwnedReference(config, purchase.checkout, 'checkout')
        && payment.business_id === config.business && payment.brand_id === config.brand && payment.customer?.customer_id === local.customer.id
        && payment.checkout_session_id === purchase.checkout.id && payment.metadata?.callery_operation_id === pending.operationId
        && payment.metadata.callery_purpose === 'subscription',
    'The initial native payment and saved checkout do not match the exact fixture, subscription and offer.');

    const startsAt = local.activatedAt;
    const endsAt = utcMonthBoundary(startsAt, terms.interval === 'year' ? 12 : 1);
    const stillInitial = coverage.payment.id === payment.payment_id;
    assert.ok(coverage.end > coverage.start && (stillInitial
        ? equalTime(coverage.start, startsAt) && equalTime(coverage.end, endsAt) : coverage.start >= endsAt),
    'The app does not retain the full original subscription period.');
    if (stillInitial || local.terms.catalogVersion === purchase.offerVersion) {
        const allowance = terms.allowance;
        assert.ok(isMinor(allowance?.storageBytes) && isMinor(allowance?.transcriptionSeconds)
            && local.allowance?.storageBytes === allowance.storageBytes && local.allowance.transcriptionSeconds === allowance.transcriptionSeconds
            && profile.storageAllocation === allowance.storageBytes && profile.transcriptionAllocation === allowance.transcriptionSeconds,
        'The app has not opened the purchased storage and transcription allowances.');
    }
    assertNativeRecurringPayment(payment, { subscriptionId: local.subscription.id, startsAt, endsAt,
        principalMinor: purchase.price.amountMinor, kinds: ['new'], productId: purchase.offer.id });
    const factor = payment.service_periods[0].proration_factor;
    assert.ok(factor == null || /^1(?:\.0+)?$/.test(factor), 'The initial native payment must cover an unprorated period.');

    const native = await nativeSubscription(config, local.subscription, local.customer, fetcher);
    assert.ok(native.product_id === purchase.offer.id && native.payment_frequency_count === 1
        && native.payment_frequency_interval === (terms.interval === 'year' ? 'Year' : 'Month'),
    'The native subscription must retain the purchased product and payment cadence.');
    const previousBilling = Date.parse(native.previous_billing_date ?? ''), nextBilling = Date.parse(native.next_billing_date ?? '');
    const agreesWithInitial = previousBilling === +startsAt && nextBilling === +endsAt;
    const advanced = previousBilling >= +endsAt && nextBilling > previousBilling;
    assert.ok((agreesWithInitial || advanced) && nextBilling >= +coverage.end,
        'The native subscription billing dates do not support the original paid coverage.');
}

async function readDodoCancellationEvidence(config, local, fetcher) {
    const coverage = local.paidThrough;
    const [native, payment] = await Promise.all([
        nativeSubscription(config, local.subscription, local.customer, fetcher),
        retrievePayment(config, coverage.payment, local.customer, 'succeeded', fetcher),
    ]);
    assert.ok(native.status === 'active' && native.product_id === local.offer.id
        && (native.business_id == null || native.business_id === config.business)
        && typeof native.cancel_at_next_billing_date === 'boolean' && equalTime(native.previous_billing_date, coverage.start)
        && equalTime(native.next_billing_date, coverage.end),
    'Dodo must show the same active subscription, product and future paid term.');
    assert.ok(payment.subscription_id == null || payment.subscription_id === local.subscription.id,
        'The native payment must belong to the exact paid subscription.');
    assertNativeRecurringPayment(payment, { subscriptionId: local.subscription.id, startsAt: coverage.start, endsAt: coverage.end,
        principalMinor: local.terms.price.amountMinor, productId: local.offer.id, kinds: ['new', 'renewal', 'plan_change'] });
    return { scheduled: native.cancel_at_next_billing_date, paidGrossMinor: payment.total_amount, paidTaxMinor: payment.tax, chargeType: payment.charge_type };
}

export async function verifyDodoCancellation(config, db, state, profile, token, fetcher = fetch, now = new Date()) {
    isolatedAppOrigin(config.app);
    assert.ok(isTestKey(config.key) && isId(config.business) && isId(config.brand), 'Supply the exact Dodo Test Mode credentials and scope.');
    assert.ok(typeof token === 'string' && token, 'Use the authenticated Dodo Test Mode fixture session.');
    const local = profile.localBilling, coverage = local?.paidThrough, principal = local?.terms?.price?.amountMinor;
    assert.ok(!state.pending && local?.source === 'subscription' && local.state === 'active' && isId(local.contractId)
        && coverage?.start <= now && now < coverage.end && isMinor(principal) && principal > 0
        && isOwnedReference(config, local.customer, 'customer') && isOwnedReference(config, local.subscription, 'subscription')
        && isOwnedReference(config, local.offer, 'offer') && isOwnedReference(config, local.initialPayment, 'payment')
        && isOwnedReference(config, coverage.payment, 'payment')
        && state.checks.some(check => ['checkout', 'replacement'].includes(check.stage) && check.automaticDelivery === true
            && check.paymentId === local.initialPayment.id), 'Verify the owned paid recurring fixture before scheduling cancellation.');

    const [before, retained] = await Promise.all([readDodoCancellationEvidence(config, local, fetcher), retainedArchive(db, state.subject)]);
    // The existing app route reconciles its local flag after a confirmed provider schedule.
    if (!before.scheduled || local.cancelAtPeriodEnd !== true) {
        const accepted = await request(config, subscriptionCancelRoute, 'POST', undefined, token, fetcher);
        assert.equal(accepted?.cancelAtPeriodEnd, true, 'The app has not acknowledged period-end cancellation.');
    }

    const updated = (await profileFor(db, state)).localBilling;
    assertSavedSubscription(config, updated, local);
    assert.ok(updated.state === 'active' && updated.cancelAtPeriodEnd === true && isOwnedReference(config, updated.offer, 'offer')
        && updated.offer.id === local.offer.id && isOwnedReference(config, updated.initialPayment, 'payment')
        && updated.initialPayment.id === local.initialPayment.id && isOwnedReference(config, updated.paidThrough?.payment, 'payment')
        && updated.paidThrough.payment.id === coverage.payment.id && equalTime(updated.paidThrough.start, coverage.start)
        && equalTime(updated.paidThrough.end, coverage.end), 'Cancellation must preserve the app’s original paid subscription and coverage.');
    const after = await readDodoCancellationEvidence(config, updated, fetcher);
    assert.ok(after.scheduled && after.paidGrossMinor === before.paidGrossMinor && after.paidTaxMinor === before.paidTaxMinor
        && after.chargeType === before.chargeType, 'Dodo has not proved the future cancellation and the unchanged original payment.');

    const status = await request(config, '/api/billing/status', 'GET', undefined, token, fetcher);
    assert.ok(status.usageReady === true && status.subscription?.cancelAtPeriodEnd === true
        && equalTime(status.subscription.paidThrough, coverage.end), 'The authenticated fixture must keep paid access through the scheduled cancellation.');
    return { stage: 'cancel', cancelAtPeriodEnd: true, providerVerified: true, paidThrough: coverage.end.toISOString(), verifiedAt: now.toISOString(),
        source: { contractId: local.contractId, customer: local.customer, subscription: local.subscription, offer: local.offer,
            payment: coverage.payment, paidFrom: coverage.start.toISOString(), principalMinor: principal, paymentEvidence: before,
            wallet: walletTotals(profile), retained } };
}

async function existingCancellationSession(config, state, fetcher) {
    const ownsSession = user => user?.id === state.subject && user.email === state.email;
    if (typeof state.sessionToken === 'string' && state.sessionToken) {
        const session = await request(config, '/api/auth/get-session?disableRefresh=true', 'GET', undefined, state.sessionToken, fetcher).catch(error => {
            if (error instanceof DiagnosticError && /returned HTTP (401|403)$/.test(error.message)) return null;
            throw error;
        });
        if (session?.user) {
            assert.ok(ownsSession(session.user), 'The existing session does not belong to the saved cancellation fixture.');
            return state.sessionToken;
        }
    }
    assert.ok(typeof state.email === 'string' && /^callery-dodo-[\w-]+@example\.invalid$/.test(state.email)
        && typeof state.password === 'string' && state.password.length >= 24, 'The original isolated fixture login is required.');
    const login = await request(config, '/api/auth/sign-in/email', 'POST', { email: state.email, password: state.password }, undefined, fetcher);
    assert.ok(ownsSession(login?.user) && typeof login.token === 'string' && login.token, 'The signed-in session does not belong to the saved cancellation fixture.');
    return login.token;
}

async function verifyTerminalInvoiceHistory(config, source, payments, fetcher) {
    const unsettled = new Set([...payments].filter(([, payment]) => ['failed', 'cancelled'].includes(payment.status)).map(([id]) => id));
    const seen = new Set();
    for (let page = 0; page < 3; page++) {
        const url = new URL('/billing/invoices', sandboxApi);
        url.search = new URLSearchParams({ customer_id: source.customer.id, subscription_id: source.subscription.id,
            page_number: String(page), page_size: '20' });
        const { items } = await providerRead(config.key, 'subscription invoices', url, fetcher);
        assert.ok(Array.isArray(items) && items.length <= 20, 'Dodo did not return a bounded subscription invoice list.');
        for (const invoice of items) {
            assert.ok(isId(invoice?.invoice_id) && !seen.has(invoice.invoice_id) && invoice.business_id === config.business
                && invoice.customer?.customer_id === source.customer.id && invoice.subscription_ids?.length === 1
                && invoice.subscription_ids[0] === source.subscription.id, 'The native invoice history includes a different or duplicate subscription scope.');
            seen.add(invoice.invoice_id);
            const attempts = invoice.payments ?? [];
            const successful = Array.isArray(attempts) ? attempts.filter(row => row.status === 'succeeded') : [];
            assert.ok(invoice.next_retry_at == null && invoice.amount_due === 0 && invoice.amount_refunded === 0 && Array.isArray(attempts)
                && new Set(attempts.map(row => row.payment_id)).size === attempts.length
                && (invoice.status === 'void' && invoice.amount_paid === 0 && attempts.every(row => ['failed', 'cancelled'].includes(row.status))
                    || invoice.status === 'paid' && successful.length === 1 && invoice.amount_paid === successful[0].amount),
            'Dodo still shows a collectible or unverified invoice on the cancelled subscription.');
            for (const attempt of attempts) {
                const payment = payments.get(attempt.payment_id);
                assert.ok(payment && payment.status === attempt.status && payment.total_amount === attempt.amount
                    && (payment.invoice_id === invoice.invoice_id || payment.invoice_id == null && payment.status === 'succeeded'),
                'The native invoice contains a payment without matching ownership or settlement evidence.');
                unsettled.delete(attempt.payment_id);
            }
            if (invoice.status === 'paid') {
                const [period] = payments.get(successful[0].payment_id).service_periods;
                const [line] = invoice.lines ?? [];
                assert.ok(invoice.lines?.length === 1 && line.kind === 'subscription' && line.subscription_id === source.subscription.id
                    && equalTime(line.period_start, period.starts_at) && equalTime(line.period_end, period.ends_at),
                'A closed native invoice does not explain the exact paid subscription interval.');
            }
        }
        if (items.length < 20) {
            assert.equal(unsettled.size, 0, 'A failed subscription payment has no verified closed invoice.');
            return;
        }
    }
    throw new DiagnosticError('The fixture subscription invoice history exceeds the verification budget.');
}

async function verifyTerminalPaymentHistory(config, { source, paidThrough }, fetcher) {
    const ids = await listPaymentIds(config, source.customer, { subscription: source.subscription, requireUnique: true }, fetcher);
    assert.ok(ids.length <= 59 && ids.includes(source.payment.id), 'A bounded Dodo payment history must contain the exact original paid receipt.');
    const payments = new Map();
    for (const id of ids) {
        const payment = await retrievePayment(config, testReference(config, 'payment', id), source.customer, null, fetcher);
        assert.ok((payment.subscription_id == null || payment.subscription_id === source.subscription.id)
            && payment.subscription_ids?.length === 1 && payment.subscription_ids[0] === source.subscription.id
            && noPaymentReversals(payment), 'Dodo returned a payment outside the verified subscription or with an unresolved reversal.');
        payments.set(id, payment);
        if (id === source.payment.id) {
            assertNativeRecurringPayment(payment, { subscriptionId: source.subscription.id, startsAt: source.paidFrom, endsAt: paidThrough,
                principalMinor: source.principalMinor, productId: source.offer.id, kinds: [source.paymentEvidence.chargeType] });
            assert.ok(payment.total_amount === source.paymentEvidence.paidGrossMinor && payment.tax === source.paymentEvidence.paidTaxMinor,
                'The original payment value changed after cancellation.');
        } else if (payment.status === 'succeeded') {
            const [period] = payment.service_periods ?? [];
            assert.ok(payment.service_periods?.length === 1 && period.subscription_id === source.subscription.id
                && Date.parse(period.starts_at) < Date.parse(period.ends_at) && Date.parse(period.ends_at) <= Date.parse(source.paidFrom)
                && ['new', 'renewal', 'plan_change'].includes(payment.charge_type),
            'Dodo has a successor, overlapping, or unverified successful subscription payment.');
        } else {
            assert.ok(['failed', 'cancelled'].includes(payment.status) && payment.charge_type === 'renewal' && isId(payment.invoice_id),
                'Dodo still shows a possible or unresolved subscription payment.');
        }
    }
    await verifyTerminalInvoiceHistory(config, source, payments, fetcher);
}

async function readTerminalCancellation(config, { source, paidThrough }, fetcher) {
    const row = await nativeSubscription(config, source.subscription, source.customer, fetcher);
    assert.ok(['cancelled', 'expired'].includes(row.status) && row.product_id === source.offer.id
        && (row.business_id == null || row.business_id === config.business) && !row.scheduled_change
        && Date.parse(row.next_billing_date ?? '') <= Date.parse(paidThrough),
    'Dodo must show the exact subscription terminal with no later billing boundary or scheduled change.');
    return row.status;
}

export async function verifyDodoTerminalCancellation(config, db, state, fetcher = fetch, now = new Date()) {
    isolatedAppOrigin(config.app);
    assert.ok(isTestKey(config.key) && isId(config.business) && isId(config.brand), 'Supply the exact Dodo Test Mode credentials and scope.');
    const saved = state.checks.findLast(check => check.stage === 'cancel' && check.providerVerified === true && check.source);
    const source = saved?.source, paidThrough = Date.parse(saved?.paidThrough ?? ''), savedAt = Date.parse(saved?.verifiedAt ?? '');
    assert.ok(!state.pending && saved?.cancelAtPeriodEnd === true && source && Date.parse(source.paidFrom) <= savedAt
        && savedAt < paidThrough && paidThrough <= +now && isOwnedReference(config, source.customer, 'customer')
        && isOwnedReference(config, source.subscription, 'subscription') && isOwnedReference(config, source.offer, 'offer')
        && isOwnedReference(config, source.payment, 'payment'), 'Run the verified cancellation stage before the original paid boundary and await its end.');
    const expectedWallet = walletBalance(source.wallet);
    assert.ok(source.retained?.recordings?.length > 0 && expectedWallet.availableMicros > 0,
        'Use a saved recording and positive available wallet funds before scheduling cancellation to prove preservation.');
    await profileFor(db, state);

    const status = await readTerminalCancellation(config, saved, fetcher);
    const eventType = `subscription.${status}`;
    const rows = await db.collection('billing_provider_event_inbox').find({ status: 'processed', discoveryPartition: { $exists: false },
        'event.provider': 'dodo', 'event.environment': 'test', 'event.merchantAccount': config.business, 'event.providerEventType': eventType,
        'event.resource.kind': 'subscription', 'event.resource.id': source.subscription.id, 'event.resource.provider': 'dodo',
        'event.resource.environment': 'test', 'event.resource.merchantAccount': config.business,
    }).sort({ receivedAt: -1 }).limit(20).toArray();
    assert.ok(rows.some(row => row.status === 'processed' && row.discoveryPartition === undefined && row.event?.provider === 'dodo'
        && row.event.environment === 'test' && row.event.merchantAccount === config.business && row.event.providerEventType === eventType
        && isOwnedReference(config, row.event.resource, 'subscription') && row.event.resource.id === source.subscription.id
        && Date.parse(row.event.occurredAt) >= paidThrough && Date.parse(row.event.occurredAt) <= +now),
    'Await the processed signed Dodo terminal subscription event for this exact paid boundary.');
    await verifyTerminalPaymentHistory(config, saved, fetcher);
    assert.equal(await readTerminalCancellation(config, saved, fetcher), status, 'The provider terminal status changed while reading the evidence.');

    const token = await existingCancellationSession(config, state, fetcher);
    const app = await request(config, '/api/billing/status', 'GET', undefined, token, fetcher);
    assert.ok(app.usageReady === false && equalTime(app.subscription?.paidThrough, saved.paidThrough)
        && app.prepaid?.availableMicros === expectedWallet.availableMicros,
    'The original paid access must end while the app still reports the preserved wallet and paid boundary.');
    const profile = await profileFor(db, state);
    const local = profile.localBilling;
    assertSavedSubscription(config, local, source);
    assert.ok(isOwnedReference(config, local.offer, 'offer') && local.offer.id === source.offer.id
        && isOwnedReference(config, local.paidThrough?.payment, 'payment') && local.paidThrough.payment.id === source.payment.id
        && equalTime(local.paidThrough.start, source.paidFrom) && equalTime(local.paidThrough.end, saved.paidThrough),
    'The app must retain the exact original paid term after cancellation.');
    assert.deepEqual(walletTotals(profile), source.wallet, 'Cancellation changed the saved wallet balances.');
    const retained = assertArchivePreserved(profile, source.retained, await retainedArchive(db, state.subject), now);
    return { stage: 'verify-cancel', verified: true, terminalStatus: status, signedEvent: eventType, paidThrough: saved.paidThrough,
        walletAvailableMicros: expectedWallet.availableMicros, ...retained };
}

async function assertSingleBoundaryPayment(config, source, expectedId, fetcher = fetch) {
    const ids = await listPaymentIds(config, source.customer, { subscription: source.subscription,
        status: 'succeeded', since: Date.parse(source.paidThrough) - 7 * 86_400_000 }, fetcher);
    const intervalPayments = [];
    for (const id of ids) {
        const payment = await retrievePayment(config, testReference(config, 'payment', id), source.customer, 'succeeded', fetcher);
        if (payment.service_periods?.some(period => period.subscription_id === source.subscription.id
            && Date.parse(period.starts_at) >= Date.parse(source.paidThrough))) intervalPayments.push(id);
    }
    if (expectedId === undefined) assert.equal(intervalPayments.length, 0,
        'A declined renewal must not have a successful payment from the intended boundary.');
    else assert.ok(intervalPayments.length === 1 && intervalPayments[0] === expectedId,
        'The native history must show one completed payment from the intended boundary.');
}

export async function verifyRenewalBoundary(config, db, profile, pending, fetcher = fetch) {
    const { source } = pending, local = profile.localBilling, coverage = local?.paidThrough;
    assertSavedSubscription(config, local, source);
    assert.ok(coverage && equalTime(coverage.start, source.paidThrough) && coverage.payment.id !== source.paidPaymentId,
        'Wait for the app to verify the first renewal at the saved boundary.');
    const scheduled = pending.stage === 'schedule';
    const phase = local.planChange;
    const principalMinor = scheduled ? pending.targetPriceMinor : source.principalMinor;
    const productId = scheduled ? pending.productId : source.offer.id;
    if (scheduled) {
        assert.ok(pending.operationId && phase?.state === 'applied' && phase.id === pending.operationId
            && phase.appliedPayment?.id === coverage.payment.id && local.terms.catalogVersion === pending.offerVersion
            && local.terms.planKey === pending.plan && equalTime(phase.effectiveAt, source.paidThrough),
        'Wait for the saved plan change to apply after its paid boundary.');
        assert.deepEqual(local.allowance, pending.targetAllowance, 'The renewed plan allowance must match the published target.');
    } else {
        assert.equal(local.terms.catalogVersion, source.catalogVersion, 'The non-plan-change renewal must keep the saved offer version.');
        assert.deepEqual(local.allowance, source.allowance, 'Renewal changed the commercial allowance.');
    }
    assert.ok(isOwnedReference(config, local.offer, 'offer') && local.offer.id === productId, 'The app adopted an unexpected recurring offer.');
    assert.equal(local.terms.price.amountMinor, principalMinor);
    assert.deepEqual(walletTotals(profile), source.wallet, 'The base renewal must not change prepaid wallet totals.');
    const payment = await retrievePayment(config, coverage.payment, source.customer, 'succeeded', fetcher);
    assertNativeRecurringPayment(payment, { subscriptionId: source.subscription.id, startsAt: coverage.start, endsAt: coverage.end,
        principalMinor, kinds: scheduled ? ['plan_change', 'renewal'] : ['renewal'], productId });
    if (scheduled) assert.ok(payment.metadata?.callery_plan_change_id == null || payment.metadata.callery_plan_change_id === pending.operationId,
        'The native payment belongs to a different plan change.');
    const subscription = await nativeSubscription(config, source.subscription, source.customer, fetcher);
    assert.ok(subscription.status === 'active' && subscription.product_id === productId && !subscription.scheduled_change
        && equalTime(subscription.next_billing_date, coverage.end), 'The native contract has not adopted the verified plan or paid period.');
    await assertSingleBoundaryPayment(config, source, coverage.payment.id, fetcher);
    await requireDelivery(db, config, coverage.payment.id, 'payment.succeeded');
    return { stage: scheduled ? 'verify-schedule' : 'verify-renewal', ...(scheduled ? { operationId: pending.operationId } : {}),
        paymentId: coverage.payment.id, automaticDelivery: true, verifiedAt: isoNow() };
}

function expectedRetryPeriod(source) {
    const anchor = new Date(source.usageAnchor), starts = new Date(source.paidThrough);
    assert.ok(['month', 'year'].includes(source.interval) && Number.isFinite(+anchor) && Number.isFinite(+starts) && starts >= anchor,
        'Start the renewal checkpoint with the original test usage anchor.');
    const month = (date, count = 0) => date.getUTCFullYear() * 12 + date.getUTCMonth() + count;
    function boundary(offset) {
        const result = new Date(anchor), originalDay = result.getUTCDate();
        result.setUTCDate(1);
        result.setUTCMonth(result.getUTCMonth() + offset);
        const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
        result.setUTCDate(Math.min(originalDay, last));
        return result;
    }
    const offset = month(starts) - month(anchor);
    assert.ok(equalTime(boundary(offset), starts), 'The saved paid boundary must still align to the app usage anchor.');
    return { startsAt: starts.toISOString(), endsAt: boundary(offset + (source.interval === 'year' ? 12 : 1)).toISOString() };
}

async function retainedArchive(db, subject) {
    const [recordings, exports] = await Promise.all([
        db.collection('recordings').find({ authSubject: subject }, { projection: { _id: 1 } }).limit(101).toArray(),
        db.collection('export_jobs').find({ authSubject: subject, abortedAt: { $exists: false }, cleanedAt: { $exists: false },
            cleanupPending: { $ne: true } }, { projection: { _id: 1, status: 1, archiveExpiresAt: 1 } }).limit(101).toArray(),
    ]);
    assert.ok(recordings.length <= 100 && exports.length <= 100, 'Use a small dedicated fixture when verifying retained archive state.');
    return { recordings: recordings.map(row => row._id.toString()), exports: exports.map(row => ({
        id: row._id.toString(), status: row.status, ...(row.archiveExpiresAt ? { expiresAt: row.archiveExpiresAt.toISOString() } : {}),
    })) };
}

function assertArchivePreserved(profile, pinned, observed, now) {
    assert.ok(!profile.billingRecovery?.purgingAt && !profile.billingRecovery?.purgedAt, 'This billing boundary must not start archive deletion.');
    assert.ok(pinned.recordings.every(id => observed.recordings.includes(id)), 'This billing boundary removed a saved recording.');
    const retainedExports = pinned.exports.filter(row => !row.expiresAt || new Date(row.expiresAt) > now);
    assert.ok(retainedExports.every(saved => observed.exports.some(row => row.id === saved.id && (saved.status !== 'completed' || row.status === 'completed'))),
        'This billing boundary removed or revoked a previously retained export.');
    return { retainedRecordings: pinned.recordings.length, retainedExports: retainedExports.length };
}

function assertUnpaidSource(config, profile, source, now) {
    const local = profile.localBilling;
    assertSavedSubscription(config, local, source);
    assert.ok(new Date(source.paidThrough) <= now && equalTime(local.paidThrough?.start, source.paidFrom)
        && equalTime(local.paidThrough?.end, source.paidThrough) && isOwnedReference(config, local.paidThrough?.payment, 'payment')
        && local.paidThrough.payment.id === source.paidPaymentId && local.terms.catalogVersion === source.catalogVersion
        && isOwnedReference(config, local.offer, 'offer') && local.offer.id === source.offer.id,
    'The fixture must retain only the original paid coverage before renewal proof.');
    assert.deepEqual(walletTotals(profile), source.wallet, 'An unpaid renewal must not debit the usage wallet.');
    assert.deepEqual(local.allowance, source.allowance, 'An unpaid renewal must not change the contracted allowance.');
}

async function nativeRetryState(config, failedPaymentId, fetcher) {
    assert.ok(isId(failedPaymentId), 'Use the exact original failed test payment.');
    const row = await providerRead(config.key, 'manual retry', new URL(`/payments/${failedPaymentId}/retry`, sandboxApi), fetcher);
    assert.ok(typeof row.can_retry === 'boolean' && isMinor(row.sends_used) && isMinor(row.sends_allowed),
        'The provider did not expose the retry send counter.');
    return row;
}

export function assertNativeRenewalInvoice(config, source, invoice, { invoiceId, startsAt, endsAt }) {
    const item = invoice.lines?.[0];
    assert.ok(invoice.invoice_id === invoiceId && invoice.business_id === config.business && invoice.customer?.customer_id === source.customer.id
        && invoice.billing_mode === 'normal' && invoice.collection_method === 'auto_charge'
        && invoice.subscription_ids?.length === 1 && invoice.subscription_ids[0] === source.subscription.id
        && invoice.lines?.length === 1 && item.kind === 'subscription' && item.subscription_id === source.subscription.id
        && item.product_id === source.offer.id && item.quantity === 1 && item.tax_inclusive === false && item.unit_amount === source.principalMinor
        && equalTime(item.period_start, startsAt) && equalTime(item.period_end, endsAt)
        && invoice.currency === 'USD' && isMinor(invoice.tax) && isMinor(invoice.total_amount)
        && invoice.total_amount - invoice.tax === source.principalMinor && source.principalMinor > 0
        && invoice.credits === 0 && Array.isArray(invoice.discount_ids) && invoice.discount_ids.length === 0 && invoice.amount_refunded === 0
        && Array.isArray(invoice.payments) && invoice.payments.every(row => isId(row.payment_id))
        && new Set(invoice.payments.map(row => row.payment_id)).size === invoice.payments.length, 'The native invoice does not prove the exact unpaid renewal period and terms.');
}

function assertOpenUnpaidInvoice(invoice) {
    assert.ok(['open', 'past_due'].includes(invoice.status) && invoice.amount_paid === 0 && invoice.amount_due === invoice.total_amount
        && invoice.payments.length > 0 && invoice.payments.every(row => ['failed', 'cancelled'].includes(row.status)),
    'The exact renewal invoice must remain unpaid with no active payment attempt.');
}

function assertFailedPayment(payment, source, evidence) {
    assert.ok(payment.charge_type === 'renewal' && payment.status === 'failed' && payment.invoice_id === evidence.invoiceId
        && payment.currency === 'USD' && payment.total_amount === evidence.amountMinor && payment.tax === evidence.taxMinor
        && payment.subscription_ids?.length === 1 && payment.subscription_ids[0] === source.subscription.id
        && payment.is_multi_subscription === false && payment.includes_usage === false && payment.is_update_payment_method === false
        && new Date(payment.created_at) >= new Date(evidence.startsAt) && noPaymentReversals(payment),
    'The failed payment does not match the original full-price subscription renewal.');
}

export async function verifyFailedRenewal(config, db, profile, pending, failedPaymentId, fetcher = fetch, now = new Date()) {
    assert.ok(pending.stage === 'renewal' && pending.retained && isId(failedPaymentId), 'Checkpoint the original renewal before the native decline.');
    const source = pending.source;
    assertUnpaidSource(config, profile, source, now);
    const period = expectedRetryPeriod(source);
    const fail = await retrievePayment(config, testReference(config, 'payment', failedPaymentId), source.customer, 'failed', fetcher);
    assert.ok(isId(fail.invoice_id), 'The native decline must link to a renewal invoice.');
    const invoice = await providerGet(config.key, 'billing/invoices', fail.invoice_id, fetcher);
    const evidence = { ...period, failedPaymentId, invoiceId: fail.invoice_id, amountMinor: invoice.total_amount, taxMinor: invoice.tax };
    assertNativeRenewalInvoice(config, source, invoice, evidence);
    assertOpenUnpaidInvoice(invoice);
    assertFailedPayment(fail, source, evidence);
    assert.ok(invoice.payments.some(row => row.payment_id === failedPaymentId && row.status === 'failed'), 'The exact failed attempt is absent from its open invoice.');
    const subscription = await nativeSubscription(config, source.subscription, source.customer, fetcher);
    assert.ok(['on_hold', 'past_due'].includes(subscription.status) && subscription.product_id === source.offer.id
        && !subscription.cancel_at_next_billing_date && !subscription.scheduled_change, 'The native subscription has not reached the expected overdue state.');
    await requireDelivery(db, config, failedPaymentId, 'payment.failed');
    const retained = assertArchivePreserved(profile, pending.retained, await retainedArchive(db, pending.subject), now);
    return { ...evidence, ...retained };
}

function captureSavedRetry(profile, pending, scope) {
    const operation = profile.localBilling?.renewalRecovery, evidence = pending.failedRenewal, source = pending.source;
    if (!operation || !evidence) return;
    const quote = operation.quote, target = operation.target;
    assert.ok(isId(operation.id) && isOwnedReference(scope, quote.invoice, 'invoice') && quote.invoice.id === evidence.invoiceId
        && isOwnedReference(scope, quote.failedPayment, 'payment') && quote.failedPayment.id === evidence.failedPaymentId
        && quote.due.currency === 'USD' && quote.due.amountMinor === evidence.amountMinor && isMinor(quote.sendsUsed)
        && isOwnedReference(scope, target.subscription, 'subscription') && target.subscription.id === source.subscription.id
        && isOwnedReference(scope, target.customer, 'customer') && target.customer.id === source.customer.id
        && isOwnedReference(scope, target.offer, 'offer') && target.offer.id === source.offer.id
        && target.principal.amountMinor === source.principalMinor && target.principal.currency === 'USD' && target.interval === source.interval
        && equalTime(target.startsAt, evidence.startsAt) && equalTime(target.endsAt, evidence.endsAt),
    'The saved app quote must bind the verified native invoice, failed attempt, amount and service period.');
    const saved = { id: operation.id, sendsUsed: quote.sendsUsed, expiresAt: operation.expiresAt.toISOString() };
    if (pending.retryQuote) assert.deepEqual(saved, pending.retryQuote, 'The saved renewal retry was replaced.');
    else pending.retryQuote = saved;
    return operation;
}

export async function verifyRenewalRetry(config, db, profile, pending, status, fetcher = fetch, now = new Date()) {
    const { source, failedRenewal: evidence, retryApproval: approval } = pending;
    const local = profile.localBilling;
    assert.ok(approval && evidence && approval.grossMinor === evidence.amountMinor && pending.retryQuote?.id === approval.operationId
        && pending.retryQuote.sendsUsed === approval.sendsUsed,
        'An exact saved user confirmation is required.');
    assertSavedSubscription(config, local, source);
    const operation = captureSavedRetry(profile, pending, config);
    assert.ok(['submitting', 'submitted', 'declined'].includes(operation?.state)
        && operation.confirmedAt && new Date(operation.confirmedAt) >= new Date(approval.confirmedAt)
        && local.terms.catalogVersion === source.catalogVersion, 'The app has not retained this verified retry submission.');
    const invoice = await providerGet(config.key, 'billing/invoices', evidence.invoiceId, fetcher);
    assertNativeRenewalInvoice(config, source, invoice, evidence);
    assert.ok(invoice.total_amount === evidence.amountMinor && invoice.tax === evidence.taxMinor,
        'The native renewal total changed after approval.');
    const priorAttempts = approval.attempts;
    assert.ok(priorAttempts.includes(evidence.failedPaymentId) && priorAttempts.every(id => invoice.payments.some(row =>
        row.payment_id === id && ['failed', 'cancelled'].includes(row.status))), 'The original failed attempt history is incomplete.');
    const newAttempts = invoice.payments.filter(row => !priorAttempts.includes(row.payment_id));
    assert.ok(newAttempts.length === 1, 'Wait for exactly one new attempt on the saved invoice.');
    const attempt = newAttempts[0];
    if (operation.retryPayment) assert.ok(isOwnedReference(config, operation.retryPayment, 'payment') && operation.retryPayment.id === attempt.payment_id,
        'The native attempt does not match the app receipt.');
    const retry = await nativeRetryState(config, evidence.failedPaymentId, fetcher);
    assert.ok(retry.sends_used === approval.sendsUsed + 1, 'Dodo has not proved exactly one approved manual send. Use ordinary renewal verification for an automatic recovery.');
    const retained = assertArchivePreserved(profile, pending.retained, await retainedArchive(db, pending.subject), now);
    if (attempt.status === 'failed') {
        assertOpenUnpaidInvoice(invoice);
        assertUnpaidSource(config, profile, source, now);
        assert.equal(status.usageReady, false, 'A declined retry must not restore new paid access.');
        const failed = await retrievePayment(config, testReference(config, 'payment', attempt.payment_id), source.customer, 'failed', fetcher);
        assertFailedPayment(failed, source, evidence);
        await assertSingleBoundaryPayment(config, source, undefined, fetcher);
        await requireDelivery(db, config, attempt.payment_id, 'payment.failed');
        return { stage: 'verify-renewal-retry', outcome: 'declined', paymentId: attempt.payment_id, automaticDelivery: true, ...retained, verifiedAt: isoNow() };
    }
    assert.ok(attempt.status === 'succeeded' && invoice.status === 'paid' && invoice.amount_paid === approval.grossMinor
        && invoice.amount_due === 0 && invoice.payments.filter(row => row.status === 'succeeded').length === 1,
    'The native invoice has not confirmed the one successful retry.');
    const paid = await retrievePayment(config, testReference(config, 'payment', attempt.payment_id), source.customer, 'succeeded', fetcher);
    assert.ok(paid.invoice_id === evidence.invoiceId && paid.total_amount === approval.grossMinor && paid.tax === evidence.taxMinor,
        'The retry payment does not match the invoiced and approved amount.');
    assertNativeRecurringPayment(paid, { ...evidence, subscriptionId: source.subscription.id, principalMinor: source.principalMinor,
        kinds: ['renewal'], productId: source.offer.id });
    assert.ok(isOwnedReference(config, local.paidThrough?.payment, 'payment') && local.paidThrough.payment.id === attempt.payment_id
        && equalTime(local.paidThrough.start, evidence.startsAt) && equalTime(local.paidThrough.end, evidence.endsAt) && status.usageReady === true,
    'Wait for the app to restore the exact service period from verified retry evidence.');
    assert.deepEqual(walletTotals(profile), source.wallet, 'Renewal recovery must preserve prepaid wallet totals.');
    await assertSingleBoundaryPayment(config, source, attempt.payment_id, fetcher);
    await requireDelivery(db, config, attempt.payment_id, 'payment.succeeded');
    return { stage: 'verify-renewal-retry', outcome: 'paid', paymentId: attempt.payment_id, automaticDelivery: true, ...retained, verifiedAt: isoNow() };
}

export async function verifyReplacement(config, db, profile, pending, purchase, payment, fetcher = fetch) {
    const source = pending.source, local = profile.localBilling, coverage = local?.paidThrough, terms = purchase.terms?.replacement;
    assert.ok(config.brand && local?.source === 'subscription' && local.contractId === pending.operationId
        && isOwnedReference(config, local.customer, 'customer') && local.customer.id === source.customer.id
        && isOwnedReference(config, local.subscription, 'subscription') && local.subscription.id !== source.subscription.id
        && coverage && coverage.start >= new Date(source.paidThrough) && coverage.payment.id === payment.payment_id,
    'The verified replacement must start one new paid contract after the saved source period.');
    assert.ok(terms?.sourceContractId === source.contractId && isOwnedReference(config, terms.sourceSubscription, 'subscription')
        && terms.sourceSubscription.id === source.subscription.id && isOwnedReference(config, terms.sourceOffer, 'offer') && terms.sourceOffer.id === source.offer.id
        && isOwnedReference(config, terms.sourceCoverage?.payment, 'payment') && terms.sourceCoverage.payment.id === source.paidPaymentId
        && equalTime(terms.sourceCoverage.startsAt, source.paidFrom) && equalTime(terms.sourceCoverage.endsAt, source.paidThrough)
        && local.initialPayment.id === payment.payment_id && local.terms.planKey === pending.plan
        && local.terms.catalogVersion === pending.offerVersion && isOwnedReference(config, local.offer, 'offer') && local.offer.id === pending.productId
        && payment.metadata?.callery_operation_id === pending.operationId && payment.metadata.callery_purpose === 'subscription',
    'The checkout or paid replacement does not match the saved source and target.');
    assertNativeRecurringPayment(payment, { subscriptionId: local.subscription.id, startsAt: coverage.start, endsAt: coverage.end,
        principalMinor: pending.targetPriceMinor, kinds: ['new'], productId: pending.productId });
    assert.deepEqual(local.allowance, pending.targetAllowance, 'The new paid subscription has the wrong published allowance.');
    const sourceRow = await nativeSubscription(config, source.subscription, source.customer, fetcher);
    const targetRow = await nativeSubscription(config, local.subscription, source.customer, fetcher);
    assert.ok(['cancelled', 'expired'].includes(sourceRow.status) && targetRow.status === 'active'
        && targetRow.product_id === pending.productId && equalTime(targetRow.next_billing_date, coverage.end),
    'The provider must verify the old terminal subscription and the one new active subscription.');
    const archived = await db.collection('billing_replaced_subscriptions').findOne({
        subject: pending.subject, replacementContractId: pending.operationId, 'source.contractId': source.contractId,
        'source.subscription.id': source.subscription.id, 'source.subscription.provider': 'dodo',
        'source.subscription.environment': 'test', 'source.subscription.merchantAccount': config.business,
    });
    assert.ok(archived?.source?.paidThrough?.payment?.id === source.paidPaymentId
        && equalTime(archived.source.paidThrough.end, source.paidThrough), 'The earlier contract and paid coverage must be retained.');
    assert.deepEqual(walletTotals(profile), source.wallet, 'Replacement changed the preserved wallet totals.');
    const earlier = await listPaymentIds(config, source.customer, { subscription: source.subscription,
        status: 'succeeded', since: Date.parse(source.paidThrough) - 7 * 86_400_000 }, fetcher);
    for (const id of earlier) {
        const oldPayment = await retrievePayment(config, testReference(config, 'payment', id), source.customer, 'succeeded', fetcher);
        assert.ok(!oldPayment.service_periods?.some(period => period.subscription_id === source.subscription.id
            && Date.parse(period.starts_at) >= Date.parse(source.paidThrough)), 'The old contract collected at or after the replacement boundary.');
    }
    const added = await listPaymentIds(config, source.customer, { subscription: local.subscription, status: 'succeeded' }, fetcher);
    assert.deepEqual(added, [payment.payment_id], 'The replacement subscription must have one successful payment in this test.');
}

export function assertNativeImmediateEvidence(config, pending, invoice, payment) {
    assert.ok(invoice.invoice_id === pending.invoiceId && invoice.business_id === config.business
        && invoice.customer?.customer_id === pending.source.customer.id && invoice.status === 'paid'
        && invoice.frequency?.type === 'one_time' && invoice.collection_method === 'manual'
        && invoice.metadata?.callery_immediate_upgrade_id === pending.operationId
        && invoice.currency === 'USD' && invoice.total_amount === pending.grossMinor && invoice.tax === pending.taxMinor
        && invoice.amount_due === 0 && invoice.amount_paid === pending.grossMinor && invoice.amount_refunded === 0
        && invoice.credits === 0 && Array.isArray(invoice.discount_ids) && invoice.discount_ids.length === 0
        && Array.isArray(invoice.subscription_ids) && invoice.subscription_ids.length === 0,
    'The invoice does not prove the approved gross and tax as one standalone paid amount.');
    const posted = invoice.payments?.filter(row => row.status === 'succeeded');
    assert.ok(posted?.length === 1 && posted[0].payment_id === payment.payment_id && posted[0].amount === pending.grossMinor
        && payment.business_id === config.business && payment.brand_id === config.brand && payment.customer?.customer_id === pending.source.customer.id
        && payment.status === 'succeeded' && payment.invoice_id === invoice.invoice_id && payment.total_amount === pending.grossMinor
        && payment.currency === 'USD' && payment.tax === pending.taxMinor && /^\d{4}$/.test(payment.card_last_four ?? '')
        && !payment.subscription_id && payment.subscription_ids?.length === 0 && payment.service_periods?.length === 0
        && payment.includes_usage === false && payment.is_multi_subscription === false && payment.is_update_payment_method === false
        && !payment.charge_type && !payment.checkout_session_id && !payment.product_cart?.length
        && noPaymentReversals(payment), 'Dodo has not proved one matching card payment for the standalone invoice.');
}

export async function verifyImmediateUpgrade(config, db, profile, pending, fetcher = fetch) {
    const source = pending.source, local = profile.localBilling, operation = profile.billingImmediateUpgrade;
    assertSavedSubscription(config, local, source);
    assert.ok(operation?.phase === 'applied' && operation.id === pending.operationId && operation.terms.gross.amountMinor === pending.approvedGrossMinor
        && pending.approvedGrossMinor === pending.grossMinor
        && operation.taxMinor === pending.taxMinor && isOwnedReference(config, operation.draft?.invoice, 'invoice')
        && isOwnedReference(config, operation.payment, 'payment') && isOwnedReference(config, operation.sourcePayment, 'payment')
        && operation.sourcePayment.id === source.paidPaymentId && local.terms.catalogVersion === pending.offerVersion && local.terms.planKey === pending.plan
        && isOwnedReference(config, local.offer, 'offer') && local.offer.id === pending.productId
        && local.paidThrough?.payment.id === source.paidPaymentId && equalTime(local.paidThrough.start, source.paidFrom)
        && equalTime(local.paidThrough.end, source.paidThrough), 'Wait for verified application of the paid upgrade without changing its original period.');
    const invoice = await providerGet(config.key, 'billing/invoices', operation.draft.invoice.id, fetcher);
    const payment = await retrievePayment(config, operation.payment, source.customer, 'succeeded', fetcher);
    assertNativeImmediateEvidence(config, { ...pending, invoiceId: operation.draft.invoice.id }, invoice, payment);
    const subscription = await nativeSubscription(config, source.subscription, source.customer, fetcher);
    assert.ok(subscription.status === 'active' && subscription.product_id === pending.productId
        && subscription.recurring_pre_tax_amount === pending.targetPriceMinor && equalTime(subscription.next_billing_date, source.paidThrough),
    'The native subscription must show the exact new terms and unchanged renewal time.');
    assert.deepEqual(local.allowance, pending.targetAllowance, 'The verified immediate upgrade has the wrong published allowance.');
    const succeeded = await listPaymentIds(config, source.customer, { status: 'succeeded' }, fetcher);
    assert.deepEqual(succeeded.filter(id => !pending.baselinePaymentIds.includes(id)), [operation.payment.id],
        'The immediate upgrade resulted in a second successful payment or incomplete history.');
    assert.deepEqual(walletTotals(profile), source.wallet, 'The upgrade must not change prepaid wallet totals.');
    await requireDelivery(db, config, operation.payment.id, 'payment.succeeded');
    return { stage: 'verify-immediate', operationId: operation.id, paymentId: operation.payment.id, automaticDelivery: true, verifiedAt: isoNow() };
}

export async function verifyDecline(config, db, profile, state, automaticPaymentId, fetcher = fetch) {
    let payment;
    let lane;
    const customer = profile.localBilling?.customer;
    if (automaticPaymentId) {
        const funding = profile.localAutomaticTopup;
        const authorization = funding?.authorization;
        assert.ok(!state.pending && state.checks.some(check => check.stage === 'mandate') && customer
            && !state.checks.some(check => ['topup', 'auto'].includes(check.stage))
            && isOwnedReference(config, authorization, 'authorization'), 'Verify the saved test mandate before checking an automatic decline.');
        payment = await retrievePayment(config, testReference(config, 'payment', automaticPaymentId), customer, 'failed', fetcher);
        assert.ok(payment.charge_type === 'on_demand' && payment.subscription_id === authorization.id
            && payment.metadata?.callery_purpose === 'wallet_topup' && isId(payment.metadata.callery_operation_id),
        'The declined payment does not belong to this test mandate.');
        assert.ok(funding.issue === 'payment_failed' && !funding.charge, 'Wait for the worker to reconcile the automatic decline.');
        assert.ok(!(funding.daily?.amountMinor || funding.monthly?.amountMinor || profile.billingAccount?.prepaidFundedMicros),
            'The first automatic decline must release reserved limits and leave the wallet unfunded.');
        lane = 'automatic';
    } else {
        const pending = await refreshPending(db, state);
        assert.ok((pending.stage === 'checkout' || pending.stage === 'topup') && pending.operationId,
            'An identified hosted checkout is required to verify this decline.');
        const purchase = await db.collection('billing_provider_purchases').findOne({ _id: pending.operationId, subject: state.subject });
        const purpose = pending.stage === 'checkout' ? 'subscription' : 'wallet_topup';
        assert.ok(purchase?.purpose === purpose && purchase.status === 'failed' && isOwnedReference(config, purchase.checkout, 'checkout'),
            'Wait for the worker to reconcile the declined hosted purchase.');
        const checkout = await providerGet(config.key, 'checkouts', purchase.checkout.id, fetcher);
        assert.ok(checkout.id === purchase.checkout.id && checkout.payment_status === 'failed' && checkout.payment_id === purchase.payment?.id
            && isOwnedReference(config, purchase.payment, 'payment'), 'Dodo has not confirmed this checkout’s failed payment.');
        payment = await retrievePayment(config, purchase.payment, customer, 'failed', fetcher);
        assert.ok(payment.checkout_session_id === checkout.id && payment.metadata?.callery_operation_id === pending.operationId
            && payment.metadata.callery_purpose === purpose, 'The declined payment does not match the saved purchase.');
        assert.equal(profile.billingAccount?.prepaidFundedMicros ?? 0, pending.funded, 'The decline must leave wallet principal unchanged.');
        if (purpose === 'subscription') {
            assert.ok(!profile.localBilling && !['subscription', 'lifetime'].includes(profile.billingEntitlement?.source),
                'The declined base checkout must not grant paid access.');
        }
        lane = pending.stage;
    }
    assert.ok(['INSUFFICIENT_FUNDS', 'GENERIC_DECLINE'].includes(payment.error_code), 'Use a documented Dodo test decline scenario.');
    assert.ok(!prepaidLots(profile).some(lot => lot.reference === payment.payment_id), 'The declined payment must not create wallet credit.');
    await requireDelivery(db, config, payment.payment_id, 'payment.failed');
    return { stage: 'verify-decline', lane, verified: true };
}

async function verifyLifetimeActivation(config, db, state) {
    const paid = state.checks.find(check => check.stage === 'lifetime');
    assert.ok(paid && !state.pending, 'Verify the paid Lifetime checkout before checking activation.');
    await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
    const profile = await profileFor(db, state);
    const local = profile.localBilling, conversion = local?.lifetimeConversion;
    assert.ok(local?.source === 'lifetime' && conversion?.state === 'applied', 'Await confirmed source cancellation and the end of paid coverage.');
    assert.equal(local.contractId, paid.operationId);
    assert.equal(local.initialPayment.id, paid.paymentId);
    assert.ok(conversion.sourceCoverage.end >= new Date(paid.sourceCoverageEnd) && local.activatedAt >= conversion.sourceCoverage.end);
    assert.ok(!local.subscription && !local.paidThrough && !local.allowance.storageBytes && !local.allowance.transcriptionSeconds,
        'Lifetime must not create recurring billing or allowances.');
    const source = await providerGet(config.key, 'subscriptions', paid.sourceSubscriptionId);
    assert.ok(source.subscription_id === paid.sourceSubscriptionId && source.customer?.customer_id === local.customer.id
        && ['cancelled', 'expired'].includes(source.status), 'Await the provider’s terminal state for the exact source subscription.');
    if (config.brand) assert.equal(source.brand_id, config.brand);
    state.checks.push({ stage: 'verify-lifetime', verifiedAt: isoNow() });
}

export async function verifyRefund(config, db, profile, state, refundId, fetcher = fetch) {
    const customer = profile.localBilling?.customer;
    assert.ok(isOwnedReference(config, customer, 'customer'), 'Verify a paid test wallet purchase first.');
    const refund = await providerGet(config.key, 'refunds', refundId, fetcher);
    assert.ok(refund.refund_id === refundId && refund.business_id === config.business && refund.brand_id === config.brand
        && refund.customer?.customer_id === customer.id && refund.status === 'succeeded', 'Dodo has not confirmed this fixture refund.');
    assert.ok(state.checks.some(check => ['topup', 'auto'].includes(check.stage) && check.paymentId === refund.payment_id),
        'Verify the original wallet purchase before checking its refund.');
    const payment = await retrievePayment(config, testReference(config, 'payment', refund.payment_id), customer, 'succeeded', fetcher);
    const completed = payment.refunds?.filter(row => row.status === 'succeeded');
    const item = completed?.[0];
    assert.ok(completed?.length === 1 && item.refund_id === refundId && item.payment_id === payment.payment_id
        && item.business_id === config.business && item.is_partial === refund.is_partial, 'Use a fixture with one verified refund for this original payment.');
    assert.ok(payment.currency === 'USD' && isMinor(payment.tax) && isMinor(payment.total_amount) && payment.total_amount - payment.tax === 500,
        'The original payment must prove USD 5 of wallet principal.');
    const lots = prepaidLots(profile);
    const lot = lots[0];
    assert.ok(lots.length === 1 && lot.source === 'dodo' && lot.reference === payment.payment_id && lot.amountMicros === 5_000_000
        && !lot.spentMicros && !lot.creditedMicros && !profile.billingAccount.prepaidReservedMicros,
    'Use a fixture with one original, unspent USD 5 wallet top-up.');
    let revokedMinor;
    let outcome;
    if (refund.is_partial === false) {
        assert.ok(payment.refund_status === 'full' && [refund, item].every(row =>
            (row.amount == null || row.amount === payment.total_amount) && (row.currency == null || row.currency === 'USD')),
        'Dodo has not proved the full refund.');
        revokedMinor = 500;
        outcome = 'principal_revoked';
    } else {
        assert.ok(refund.is_partial === true && payment.refund_status === 'partial' && isMinor(refund.amount)
            && refund.amount > 0 && refund.amount < payment.total_amount && refund.currency === 'USD'
            && item.amount === refund.amount && item.currency === refund.currency, 'Dodo has not proved the partial refund amount.');
        revokedMinor = payment.tax === 0 ? refund.amount : 0;
        outcome = payment.tax === 0 ? 'principal_revoked' : 'taxed_partial_in_review';
    }
    assert.equal(lot.revokedMicros ?? 0, revokedMinor * 10_000, 'The wallet lot has not recorded the verified refund principal.');
    assert.equal(profile.billingAccount.prepaidFundedMicros, (500 - revokedMinor) * 10_000);
    if (revokedMinor) assert.ok(lot.reversalReceipts?.includes(refundId), 'The wallet lot must retain the exact refund ID.');
    else assert.ok(profile.localBilling.state === 'review' && Object.values(profile.localBilling.reversalReviews ?? {}).some(review =>
        review.reason === 'unverified' && isOwnedReference(config, review.payment, 'payment') && review.payment.id === payment.payment_id),
    'The taxed partial refund requires review of the original payment.');
    await requireDelivery(db, config, refundId, 'refund.succeeded', payment.payment_id);
    return { stage: 'verify-refund', outcome, revokedMinor, verified: true };
}

async function readOperatorRefundReceipt(db, profile, state, operationId) {
    const key = createHash('sha256').update(operationId).digest('hex');
    return profile.billingAccount?.walletRefundReceipts?.[key] ?? (await db.collection('billing_wallet_archive').findOne({
        authSubject: state.subject, kind: 'refund', key,
    }))?.data;
}

/** Read-only acceptance for the operator's partial return from a used wallet deposit. */
export async function verifyOperatorRefund(config, db, profile, state, operationId, fetcher = fetch) {
    assert.ok(isRefundOperation(operationId), 'Supply the approved wallet refund operation UUID.');
    const account = profile.billingAccount, customer = profile.localBilling?.customer;
    const requested = await readOperatorRefundReceipt(db, profile, state, operationId);
    assert.ok(requested?.id === operationId && requested.state === 'refunded' && requested.partial
        && isOwnedReference(config, requested.refund, 'refund') && isOwnedReference(config, requested.payment, 'payment')
        && isOwnedReference(config, customer, 'customer'), 'Wait for the saved partial wallet refund to settle for this fixture.');
    const paymentId = requested.payment.id, lineItemId = requested.partial.lineItemId;
    const capturedMinor = 500, principalMicros = capturedMinor * 10_000;
    assert.ok(isId(lineItemId) && state.checks.some(check => ['topup', 'auto'].includes(check.stage) && check.paymentId === paymentId),
        'Verify the original wallet deposit before accepting its partial returns.');

    const lineUrl = new URL(`/payments/${paymentId}/line-items`, sandboxApi);
    lineUrl.searchParams.set('currency', 'USD');
    const refundListUrl = new URL('/refunds', sandboxApi);
    refundListUrl.searchParams.set('customer_id', customer.id);
    refundListUrl.searchParams.set('page_size', '100');
    const [payment, lines, refundList] = await Promise.all([retrievePayment(config, requested.payment, customer, 'succeeded', fetcher),
        providerRead(config.key, 'payment line items', lineUrl, fetcher), providerRead(config.key, 'customer refunds', refundListUrl, fetcher)]);
    assert.ok(payment.currency === 'USD' && payment.tax === 0 && payment.total_amount === capturedMinor
        && payment.metadata?.callery_purpose === 'wallet_topup' && isId(payment.metadata.callery_operation_id)
        && ['on_demand', null, undefined].includes(payment.charge_type) && !payment.includes_usage && !payment.is_multi_subscription
        && !payment.is_update_payment_method && payment.refund_status === 'partial' && Array.isArray(payment.disputes) && !payment.disputes.length,
    'The original payment must prove one tax-free USD 5 wallet deposit with partial refunds.');
    assert.ok(Array.isArray(payment.refunds) && payment.refunds.length > 0 && payment.refunds.length <= 10
        && new Set(payment.refunds.map(row => row.refund_id)).size === payment.refunds.length
        && payment.refunds.every(row => isId(row.refund_id) && row.business_id === config.business && row.payment_id === paymentId
            && ['succeeded', 'failed'].includes(row.status)), 'Wait for complete and unique refund evidence for the original payment.');
    assert.ok(Array.isArray(refundList.items) && refundList.items.length < 100, 'The isolated customer refund list must be complete.');
    const listed = refundList.items.filter(row => row.payment_id === paymentId);
    assert.ok(listed.length === payment.refunds.length && new Set(listed.map(row => row.refund_id)).size === listed.length
        && listed.every(row => row.business_id === config.business && payment.refunds.some(item => item.refund_id === row.refund_id && item.status === row.status)),
    'The customer refund list and original payment disagree about the submitted returns.');
    const details = await Promise.all(payment.refunds.map(async row => {
        const refund = await providerGet(config.key, 'refunds', row.refund_id, fetcher);
        assert.ok(refund.refund_id === row.refund_id && refund.business_id === config.business && refund.brand_id === config.brand
            && refund.customer?.customer_id === customer.id && refund.payment_id === paymentId && refund.status === row.status,
        'A Dodo refund does not match its saved payment, scope or status.');
        if (row.status === 'succeeded') assert.ok(refund.is_partial === true && row.is_partial === true && isMinor(refund.amount)
            && refund.amount > 0 && refund.currency === 'USD' && row.currency === refund.currency && row.amount === refund.amount,
        'A successful refund does not prove the same partial USD amount in both Dodo records.');
        return refund;
    }));
    const requestedRefunds = details.filter(refund => refund.metadata?.callery_refund_operation === operationId);
    assert.ok(requestedRefunds.length === 1 && requestedRefunds[0].refund_id === requested.refund.id,
        'The requested operation must have exactly one original Dodo refund.');
    const successful = details.filter(refund => refund.status === 'succeeded');
    const receipts = await Promise.all(successful.map(async refund => {
        const operation = refund.metadata?.callery_refund_operation;
        assert.ok(isRefundOperation(operation) && details.filter(row => row.metadata?.callery_refund_operation === operation).length === 1
            && refund.metadata.callery_refund_line_item === lineItemId,
            'Each successful refund must match a distinct operator request for the same original line.');
        const receipt = operation === operationId ? requested : await readOperatorRefundReceipt(db, profile, state, operation);
        assert.ok(receipt?.state === 'refunded' && receipt.id === operation && isOwnedReference(config, receipt.payment, 'payment')
            && receipt.payment.id === paymentId && isOwnedReference(config, receipt.customer, 'customer') && receipt.customer.id === customer.id
            && isOwnedReference(config, receipt.refund, 'refund') && receipt.refund.id === refund.refund_id
            && receipt.grossMinor === refund.amount && receipt.principalMicros === refund.amount * 10_000
            && receipt.partial?.lineItemId === lineItemId && receipt.partial.capturedMinor === capturedMinor && isMinor(receipt.partial.alreadyRefundedMinor),
        'A Dodo partial return is missing its exact completed local receipt.');
        await requireDelivery(db, config, refund.refund_id, 'refund.succeeded', paymentId);
        return receipt;
    }));
    let totalRefundedMinor = 0;
    for (const receipt of receipts.sort((a, b) => a.partial.alreadyRefundedMinor - b.partial.alreadyRefundedMinor)) {
        assert.ok(receipt.partial.alreadyRefundedMinor === totalRefundedMinor, 'The saved partial returns do not continue from the prior confirmed principal.');
        totalRefundedMinor += receipt.grossMinor;
    }
    const [line] = lines.items ?? [];
    assert.ok(totalRefundedMinor > 0 && totalRefundedMinor < capturedMinor && lines.currency === 'USD' && lines.partial_refund_allowed === true
        && lines.items?.length === 1 && line.items_id === lineItemId && line.amount === capturedMinor && line.tax === 0
        && line.refundable_amount === capturedMinor - totalRefundedMinor,
    'The original Dodo payment line does not agree with the cumulative confirmed returns.');

    const hot = prepaidLots(profile);
    const lot = hot[0] ?? (await db.collection('billing_wallet_archive').findOne({ authSubject: state.subject, kind: 'funding',
        'data.reference': paymentId, 'data.source': 'dodo', 'data.kind': 'prepaid',
    }))?.data;
    const revokedMicros = totalRefundedMinor * 10_000;
    const { prepaidFundedMicros, prepaidSpentMicros, prepaidReservedMicros } = walletTotals(profile);
    assert.ok(hot.length <= 1 && lot?.kind === 'prepaid' && lot.source === 'dodo' && lot.reference === paymentId && lot.amountMicros === principalMicros
        && !lot.creditedMicros && !lot.refundHeldMicros && lot.revokedMicros === revokedMicros
        && lot.reversalReceipts?.length === successful.length && successful.every(refund => lot.reversalReceipts.includes(refund.refund_id))
        && prepaidFundedMicros === principalMicros - revokedMicros && isMinor(prepaidSpentMicros) && prepaidSpentMicros > 0 && prepaidSpentMicros === lot.spentMicros
        && isMinor(prepaidReservedMicros) && prepaidFundedMicros >= prepaidSpentMicros + prepaidReservedMicros && !account?.walletRefund,
    'Use one partly spent original deposit and wait for exactly one wallet debit per confirmed return.');
    return { stage: 'verify-operator-refund', verified: true, outcome: 'partial_principal_returned', refundMinor: requested.grossMinor,
        totalRefundedMinor, successfulRefunds: successful.length, spentMicros: prepaidSpentMicros,
        availableMicros: prepaidFundedMicros - prepaidSpentMicros - prepaidReservedMicros };
}

async function verify(config, db, state, token) {
    const pending = await refreshPending(db, state);
    assert.ok(['checkout', 'replacement', 'lifetime', 'topup', 'mandate'].includes(pending.stage),
        'Use the specific verification command for the staged renewal or plan change.');
    await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
    const profile = await profileFor(db, state);
    const local = profile.localBilling;
    assert.ok(local, 'Paid access is still waiting for provider confirmation.');
    assert.equal(profile.stripeCustomerId, undefined);
    assert.equal(local.customer.merchantAccount, config.business);
    assert.equal(local.customer.environment, 'test');
    if (pending.stage === 'mandate') {
        assert.ok(profile.localAutomaticTopup?.authorization, 'Mandate is still awaiting Dodo confirmation.');
        assert.ok(pending.operationId, 'The intended authorization operation has not been recovered.');
        assert.equal(profile.localAutomaticTopup.authorizedEnrollmentId, pending.operationId);
        assert.equal(profile.localAutomaticTopup.enabled, true);
        await requireDelivery(db, config, profile.localAutomaticTopup.authorization.id, 'subscription.active');
        state.checks.push({ stage: pending.stage, automaticDelivery: true, verifiedAt: isoNow() });
        return;
    }
    assert.ok(pending.operationId, 'The intended checkout operation has not been recovered.');
    const purchase = await db.collection('billing_provider_purchases').findOne({ _id: pending.operationId, subject: state.subject });
    assert.equal(purchase?.status, 'paid', 'The app purchase must be paid.');
    const payment = await retrievePayment(config, purchase.payment, local.customer);
    await requireDelivery(db, config, payment.payment_id, 'payment.succeeded');
    if (pending.stage === 'checkout') {
        await verifyInitialDodoCheckout(config, profile, pending, purchase, payment);
        assert.equal(profile.planKey, pending.plan);
        assert.equal(profile.billingAccount?.prepaidFundedMicros ?? 0, 0);
        assert.ok(local.paidThrough?.end > new Date());
        const status = await request(config, '/api/billing/status', 'GET', undefined, token);
        assert.equal(status.usageReady, true);
    } else if (pending.stage === 'replacement') {
        await verifyReplacement(config, db, profile, { ...pending, subject: state.subject }, purchase, payment);
        const status = await request(config, '/api/billing/status', 'GET', undefined, token);
        assert.equal(status.usageReady, true, 'The fresh paid subscription has not restored usage.');
    } else if (pending.stage === 'lifetime') {
        const conversion = local.lifetimeConversion;
        assert.equal(purchase.terms.conversion.sourceContractId, pending.sourceContractId);
        assert.equal(purchase.terms.conversion.sourceSubscription.id, pending.sourceSubscriptionId);
        assert.equal(purchase.purpose, 'lifetime');
        assert.ok(conversion && ['paid', 'applied'].includes(conversion.state) && conversion.operationId === pending.operationId
            && conversion.payment.id === payment.payment_id, 'The verified purchase has not been saved for conversion.');
        assert.ok(payment.metadata?.callery_purpose === 'lifetime' && payment.metadata.callery_operation_id === pending.operationId
            && payment.charge_type == null && payment.currency === 'USD' && isMinor(payment.tax) && isMinor(payment.total_amount)
            && payment.total_amount - payment.tax === purchase.price.amountMinor && payment.product_cart?.length === 1
            && payment.product_cart[0].product_id === purchase.offer.id && payment.product_cart[0].quantity === 1,
        'Dodo has not proved the exact one-time Lifetime payment.');
        if (conversion.state === 'paid') {
            assert.equal(local.source, 'subscription');
            assert.equal(local.contractId, pending.sourceContractId);
            assert.ok(local.paidThrough.end >= new Date(pending.sourceCoverageEnd));
        }
        assert.equal(profile.billingAccount?.prepaidFundedMicros ?? 0, pending.funded);
        state.checks.push({ stage: pending.stage, sourceSubscriptionId: pending.sourceSubscriptionId, sourceCoverageEnd: pending.sourceCoverageEnd,
            operationId: pending.operationId, automaticDelivery: true, paymentId: payment.payment_id, verifiedAt: isoNow() });
        return;
    } else {
        const funded = profile.billingAccount?.prepaidFundedMicros ?? 0;
        assert.equal(funded - pending.funded, 5_000_000);
        assert.equal(Object.values(profile.billingAccount.fundingLots).filter(lot => lot.reference === payment.payment_id).length, 1);
    }
    state.checks.push({ stage: pending.stage, automaticDelivery: true, paymentId: payment.payment_id, verifiedAt: isoNow() });
}

async function stageSubscriptionStep(config, db, state, file, token, profile, stage, plan, expectedVersion) {
    assert.ok(!state.pending, 'Resolve the saved sandbox step before starting another.');
    const source = snapshotSubscription(config, profile);
    assert.ok(state.checks.some(check => ['checkout', 'replacement'].includes(check.stage) && check.paymentId === source.initialPayment.id),
        'Verify the initial paid checkout in this run before staging another billing action.');
    const native = await nativeSubscription(config, source.subscription, source.customer);
    assert.equal(native.product_id, source.offer.id, 'The native provider offer differs from the saved source.');
    const replacing = stage === 'replacement';
    if (replacing) {
        assert.ok(new Date(source.paidThrough) <= new Date() && ['cancelled', 'expired'].includes(native.status),
            'Await terminal closure of the previous paid subscription before replacement.');
        const status = await request(config, '/api/billing/status', 'GET', undefined, token);
        assert.ok(status.replacementSubscription?.available && !status.replacementSubscription.purchase,
            'The isolated app has not opened a replacement checkout for this source.');
    } else {
        assert.ok(native.status === 'active' && !native.cancel_at_next_billing_date && !native.scheduled_change
            && equalTime(native.next_billing_date, source.paidThrough) && new Date(source.paidThrough) > new Date(),
        'Use a currently paid test subscription with no scheduled change or cancellation.');
    }

    const published = stage === 'renewal' ? undefined : await publishedOffer(db, config, plan);
    if (expectedVersion) assert.ok(published?.catalogVersion === expectedVersion, 'The expected offer changed in the isolated catalog.');
    const previousOperationId = stage === 'immediate' ? profile.billingImmediateUpgrade?.id : profile.localBilling?.planChange?.id;
    const pending = {
        stage, source, intentAt: isoNow(), ...(previousOperationId ? { previousOperationId } : {}),
        ...(stage === 'renewal' ? { subject: state.subject, retained: await retainedArchive(db, state.subject) } : {}),
        ...(published ? { plan, offerVersion: published.catalogVersion, productId: published.productId,
            targetPriceMinor: published.price.amountMinor, targetAllowance: published.allowance } : {}),
    };
    if (stage === 'immediate') pending.baselinePaymentIds = await listPaymentIds(config, source.customer, { status: 'succeeded' });
    state.brand = config.brand;
    state.pending = pending;
    await save(file, state);
    if (stage === 'renewal') return;

    const body = { planKey: plan, catalogVersion: published.catalogVersion };
    if (replacing) {
        const result = await request(config, '/api/billing/checkout', 'POST', { ...body, replacementSubscription: true }, token);
        assert.ok(isId(result.operationId), 'The app did not return the saved replacement operation.');
        pending.operationId = result.operationId;
        if (result.url) pending.url = hosted(result);
        return;
    }
    const view = stage === 'immediate'
        ? await request(config, '/api/billing/immediate-upgrade', 'POST', { action: 'preview', ...body }, token)
        : await request(config, '/api/billing/plan-change/preview', 'POST', body, token);
    const responseId = stage === 'immediate' ? view.operation?.id : view.id;
    await refreshPending(db, state);
    assert.ok(isId(pending.operationId) && pending.operationId === responseId, 'The same quote must be saved before approval.');
}

async function readHostedContinuation(config, state, token) {
    const pending = state.pending;
    if (!pending?.operationId || !['replacement', 'immediate'].includes(pending.stage)) return;
    const resume = pending.stage === 'replacement'
        ? await request(config, `/api/billing/purchases/${encodeURIComponent(pending.operationId)}`, 'GET', undefined, token)
        : (await request(config, '/api/billing/immediate-upgrade', 'GET', undefined, token)).operation;
    delete pending.url;
    if (resume?.url && (resume.operationId ?? resume.id) === pending.operationId) pending.url = hosted(resume, pending.stage === 'immediate');
}

async function readRenewalRetryStatus(config, state, token) {
    const pending = state.pending;
    if (pending?.stage === 'renewal' && pending.retryApproval) {
        const observed = await request(config, renewalRecoveryRoute, 'GET', undefined, token);
        pending.retryAvailability = ['pending', 'paid', 'declined'].includes(observed.state) ? observed.state : 'pending';
    }
}

async function confirmSubscriptionStep(config, db, state, file, token, stage, gross) {
    const pending = await refreshPending(db, state);
    const immediate = stage === 'confirm-immediate';
    assert.ok(pending.stage === (immediate ? 'immediate' : 'schedule') && isId(pending.operationId),
        'Recover the saved quote before confirming this step.');
    if (immediate) {
        assert.ok(typeof gross === 'string' && /^\d+$/.test(gross) && isMinor(Number(gross)) && Number(gross) === pending.grossMinor
            && pending.grossMinor > 0, 'Confirm with the exact quoted gross U.S. cents shown by the diagnostic.');
        pending.approvedGrossMinor ??= Number(gross);
        assert.equal(pending.approvedGrossMinor, Number(gross));
    } else {
        const profile = await profileFor(db, state);
        assertSavedSubscription(config, profile.localBilling, pending.source);
        assert.equal(profile.localBilling.planChange?.id, pending.operationId);
        assert.equal(profile.localBilling.planChange.storageOverageConsent, false,
            'Use an isolated source whose target downgrade needs no additional retained-storage consent.');
    }
    pending.confirmedAt ??= isoNow();
    await save(file, state);
    if (immediate) {
        const view = await request(config, '/api/billing/immediate-upgrade', 'POST', { action: 'confirm', quoteId: pending.operationId,
            amountMinor: pending.grossMinor, currency: 'USD', accepted: true }, token);
        assert.equal(view.operation?.id, pending.operationId);
        delete pending.url;
        if (view.operation.url) pending.url = hosted(view.operation, true);
    } else {
        const result = await request(config, '/api/billing/plan-change', 'POST',
            { previewId: pending.operationId, storageOverageConsent: false }, token);
        assert.equal(result.id, pending.operationId);
    }
}

async function verifySubscriptionStep(config, db, state, stage) {
    const pending = await refreshPending(db, state);
    assert.ok(pending.stage === { 'verify-renewal': 'renewal', 'verify-schedule': 'schedule', 'verify-immediate': 'immediate' }[stage],
        'Use the verification command for the saved subscription step.');
    if (pending.stage !== 'renewal') assert.ok(pending.confirmedAt && pending.operationId, 'Confirm the saved quote before verifying payment.');
    await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
    const profile = await profileFor(db, state);
    const proof = pending.stage === 'immediate' ? await verifyImmediateUpgrade(config, db, profile, pending)
        : await verifyRenewalBoundary(config, db, profile, pending);
    state.checks.push(proof);
    delete state.pending;
}

function assertRetryFixture(state) {
    assert.ok(state.pending?.stage === 'renewal' && state.pending.subject === state.subject && state.pending.retained,
        'Use the renewal checkpoint for this exact fixture.');
    return state.pending;
}

async function verifyRenewalDeclineStep(config, db, state, token, failedPaymentId) {
    const pending = assertRetryFixture(state);
    assert.ok(!pending.retryApproval && (!pending.failedRenewal || pending.failedRenewal.failedPaymentId === failedPaymentId),
        'Keep the original failed renewal attempt for this run.');
    await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
    const profile = await profileFor(db, state);
    const evidence = await verifyFailedRenewal(config, db, profile, pending, failedPaymentId);
    const status = await request(config, '/api/billing/status', 'GET', undefined, token);
    assert.equal(status.usageReady, false, 'An unpaid renewal must not restore new paid access.');
    pending.failedRenewal = evidence;
    if (!state.checks.some(check => check.stage === 'verify-renewal-decline' && check.paymentId === failedPaymentId)) {
        state.checks.push({ stage: 'verify-renewal-decline', paymentId: failedPaymentId, automaticDelivery: true,
            retainedRecordings: evidence.retainedRecordings, retainedExports: evidence.retainedExports, verifiedAt: isoNow() });
    }
}

async function previewRenewalRetryStep(config, db, state, file, token) {
    const pending = assertRetryFixture(state);
    assert.ok(pending.failedRenewal && !pending.retryApproval, 'Verify the failed renewal before reviewing a retry.');
    const profile = await profileFor(db, state);
    assertUnpaidSource(config, profile, pending.source, new Date());
    const previous = captureSavedRetry(profile, pending, config);
    if (previous?.state === 'quoted' && previous.expiresAt > new Date()) {
        pending.retryAvailability = 'ready';
        return;
    }
    assert.ok(!previous || previous.state === 'quoted', 'A renewal retry is already in progress. Check its existing evidence.');
    delete pending.retryQuote;
    pending.previewRequestedAt = isoNow();
    await save(file, state);
    const view = await request(config, renewalRecoveryRoute, 'POST', { action: 'preview' }, token);
    assert.ok(['ready', 'automatic', 'cooldown', 'unavailable'].includes(view.state), 'Check the existing retry status before any new payment action.');
    pending.retryAvailability = view.state;
    if (view.state !== 'ready') return;
    const operation = captureSavedRetry(await profileFor(db, state), pending, config);
    assert.ok(operation?.state === 'quoted' && operation.id === view.id && view.currency === 'USD'
        && view.amountMinor === pending.failedRenewal.amountMinor && equalTime(view.startsAt, pending.failedRenewal.startsAt)
        && equalTime(view.endsAt, pending.failedRenewal.endsAt) && equalTime(view.expiresAt, pending.retryQuote.expiresAt),
    'The app response does not match its saved quote and native renewal evidence.');
}

export async function submitRenewalRetryOnce(pending, approval, journal, submit) {
    if (pending.retryApproval) {
        assert.ok(pending.retryApproval.operationId === approval.operationId && pending.retryApproval.grossMinor === approval.grossMinor,
            'The same saved approval is required when a submission is uncertain.');
        return false;
    }
    pending.retryApproval = approval;
    await journal();
    await submit(approval.operationId);
    return true;
}

async function confirmRenewalRetryStep(config, db, state, file, token, gross) {
    const pending = assertRetryFixture(state), evidence = pending.failedRenewal;
    assert.ok(evidence && typeof gross === 'string' && /^\d+$/.test(gross) && isMinor(Number(gross)) && Number(gross) === evidence.amountMinor,
        'Confirm with the exact quoted gross U.S. cents.');
    if (pending.retryApproval) {
        assert.equal(pending.retryApproval.grossMinor, Number(gross), 'The approved renewal amount changed.');
        return; // A lost or uncertain response is verified through reads only.
    }
    const profile = await profileFor(db, state);
    assertUnpaidSource(config, profile, pending.source, new Date());
    const operation = captureSavedRetry(profile, pending, config);
    assert.ok(operation?.state === 'quoted' && operation.expiresAt > new Date()
        && (pending.retryAvailability === 'ready' || pending.previewRequestedAt), 'Review the current renewal retry quote before confirming.');
    const [invoice, native] = await Promise.all([
        providerGet(config.key, 'billing/invoices', evidence.invoiceId),
        nativeRetryState(config, evidence.failedPaymentId),
    ]);
    assertNativeRenewalInvoice(config, pending.source, invoice, evidence);
    assertOpenUnpaidInvoice(invoice);
    assert.ok(invoice.amount_due === evidence.amountMinor && invoice.tax === evidence.taxMinor
        && invoice.payments.some(row => row.payment_id === evidence.failedPaymentId && row.status === 'failed')
        && native.can_retry && native.sends_used === pending.retryQuote.sendsUsed && native.sends_used < native.sends_allowed
        && !native.next_automatic_retry_at && (!native.retry_available_at || new Date(native.retry_available_at) <= new Date()),
    'The native invoice, failed attempt, send count or automatic retry changed. Review the renewal again.');
    const approval = { operationId: operation.id, grossMinor: Number(gross), sendsUsed: native.sends_used,
        attempts: invoice.payments.map(row => row.payment_id), confirmedAt: isoNow() };
    pending.retryAvailability = 'pending';
    await submitRenewalRetryOnce(pending, approval, () => save(file, state), async operationId => {
        const result = await request(config, renewalRecoveryRoute, 'POST', { action: 'confirm', operationId, confirmed: true }, token);
        pending.retryAvailability = result.state;
    });
}

async function verifyRenewalRetryStep(config, db, state, token) {
    const pending = assertRetryFixture(state);
    assert.ok(pending.retryApproval, 'Confirm the exact quoted manual retry before checking its result.');
    await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
    const recovery = await request(config, renewalRecoveryRoute, 'GET', undefined, token);
    const profile = await profileFor(db, state);
    const status = await request(config, '/api/billing/status', 'GET', undefined, token);
    const proof = await verifyRenewalRetry(config, db, profile, pending, status);
    assert.ok(proof.outcome === 'paid' ? recovery.state === 'paid' : ['pending', 'declined'].includes(recovery.state),
        'The app has not reached the expected verified retry state.');
    if (!state.checks.some(check => check.stage === proof.stage && check.paymentId === proof.paymentId)) state.checks.push(proof);
    if (proof.outcome === 'paid') delete state.pending;
}

async function main() {
    const [stage, filename, argument, offerVersion] = process.argv.slice(2);
    assert.ok(filename && stages.includes(stage),
        'Use inspect or preflight with a private test product manifest, or a checkout, funding, portal, cancellation, or verification command with a private run state file.');
    if (stage === 'inspect' || stage === 'preflight') {
        const key = await readTestKey();
        const manifest = JSON.parse(await readPrivate(filename, 4096));
        const result = stage === 'preflight' ? await preflightDodoSandbox(manifest, key, process.env.CALLERY_DODO_TEST_APP_URL)
            : await inspectDodoProducts(manifest, key);
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    const readOnly = readOnlyStages.includes(stage);
    if (stage === 'verify-refund') assert.ok(isId(argument), 'Supply the Dodo test refund ID after the run state file.');
    if (stage === 'verify-operator-refund') assert.ok(isRefundOperation(argument), 'Supply the approved wallet refund operation UUID after the run state file.');
    if (stage === 'portal') assert.ok(argument === undefined, 'Use portal with only the existing private fixture state file.');
    if (stage === 'verify-auto-repeat') assert.ok(argument === undefined, 'Use verify-auto-repeat with only the existing private fixture state file.');
    if (stage === 'verify-cancel') assert.ok(argument === undefined, 'Use verify-cancel with only the existing private fixture state file.');
    const config = await readConfig(readOnly || stage === 'portal');
    if (['checkout', 'cancel'].includes(stage) || planStages.includes(stage) || retryStages.includes(stage)) {
        assert.ok(isId(config.brand), 'Supply the exact Dodo Test Mode brand.');
    }
    const { state, file } = await readState(filename, config, stage === 'checkout');
    const client = await MongoClient.connect(config.mongo, { serverSelectionTimeoutMS: 5000 });
    try {
        const db = client.db();
        if (stage === 'portal') {
            const { proof, privateSession } = await launchDodoTestPortal(config, db, state);
            state.portal = privateSession;
            state.checks.push({ stage, portalLaunchVerified: true, browserReview: proof.browserReview, verifiedAt: privateSession.launchedAt });
            await save(file, state);
            console.log(JSON.stringify(proof));
            return;
        }
        if (readOnly) {
            if (stage === 'verify-cancel') {
                console.log(JSON.stringify(await verifyDodoTerminalCancellation(config, db, state)));
                return;
            }
            const profile = await profileFor(db, state);
            const proof = stage === 'verify-decline' ? await verifyDecline(config, db, profile, state, argument)
                : stage === 'verify-operator-refund' ? await verifyOperatorRefund(config, db, profile, state, argument)
                    : stage === 'verify-auto-repeat' ? await verifyRepeatedAutomaticTopups(config, db, profile, state)
                        : await verifyRefund(config, db, profile, state, argument);
            console.log(JSON.stringify(proof));
            return;
        }
        const plan = argument ?? (stage === 'lifetime' ? 'lifetime' : 'standard');
        const token = await signIn(config, db, state);
        const profile = await profileFor(db, state);
        if (stage === 'resume') {
            await refreshPending(db, state);
            await save(file, state);
            await readHostedContinuation(config, state, token);
            await readRenewalRetryStatus(config, state, token);
        } else if (stage === 'verify') {
            await refreshPending(db, state);
            await save(file, state);
            await verify(config, db, state, token);
            delete state.pending;
        } else if (stage === 'verify-lifetime') {
            await verifyLifetimeActivation(config, db, state);
        } else if (['renewal', 'schedule', 'replacement', 'immediate'].includes(stage)) {
            if (stage !== 'renewal') assert.ok(isId(argument), 'Supply the published recurring plan key for this stage.');
            await stageSubscriptionStep(config, db, state, file, token, profile, stage, plan, offerVersion);
        } else if (stage === 'confirm-schedule' || stage === 'confirm-immediate') {
            await confirmSubscriptionStep(config, db, state, file, token, stage, argument);
        } else if (['verify-renewal', 'verify-schedule', 'verify-immediate'].includes(stage)) {
            await verifySubscriptionStep(config, db, state, stage);
        } else if (stage === 'verify-renewal-decline') {
            await verifyRenewalDeclineStep(config, db, state, token, argument);
        } else if (stage === 'preview-renewal-retry') {
            await previewRenewalRetryStep(config, db, state, file, token);
        } else if (stage === 'confirm-renewal-retry') {
            await confirmRenewalRetryStep(config, db, state, file, token, argument);
        } else if (stage === 'verify-renewal-retry') {
            await verifyRenewalRetryStep(config, db, state, token);
        } else if (stage === 'auto') {
            assert.ok(profile.localBilling && profile.localAutomaticTopup?.authorization && !state.pending);
            assert.ok(state.checks.some(check => check.stage === 'mandate') && !state.checks.some(check => check.stage === 'topup'));
            await request(config, '/api/cron/process-usage', 'GET', undefined, config.cron);
            const after = await profileFor(db, state);
            const lots = Object.values(after.billingAccount?.fundingLots ?? {});
            assert.equal(lots.length, 1, 'Await one confirmed automatic top-up.');
            assert.equal(lots[0].amountMicros, 5_000_000);
            assert.equal(after.billingAccount.prepaidFundedMicros, 5_000_000);
            const ref = { ...after.localBilling.initialPayment, id: lots[0].reference };
            const payment = await retrievePayment(config, ref, after.localBilling.customer);
            assert.equal(payment.charge_type, 'on_demand');
            await requireDelivery(db, config, ref.id, 'payment.succeeded');
            const { daily, monthly } = after.localAutomaticTopup ?? {};
            state.checks.push({ stage, automaticDelivery: true, paymentId: ref.id, verifiedAt: isoNow(),
                ...(daily && monthly ? { capCounters: { daily, monthly } } : {}) });
        } else if (stage === 'cancel') {
            const proof = await verifyDodoCancellation(config, db, state, profile, token);
            if (!state.checks.some(check => check.stage === 'cancel' && check.source?.contractId === proof.source.contractId
                && check.paidThrough === proof.paidThrough)) state.checks.push(proof);
        } else {
            assert.ok(!state.pending, 'Verify the pending checkout rather than starting another one.');
            const source = stage === 'lifetime' ? profile.localBilling : undefined;
            let lifetimeQuote;
            if (stage === 'lifetime') {
                assert.ok(source?.source === 'subscription' && isOwnedReference(config, source.subscription, 'subscription')
                    && state.checks.some(check => check.stage === 'checkout') && !profile.localAutomaticTopup?.enabled && !profile.localAutomaticTopup?.charge,
                'Use a verified subscription fixture with automatic funding off for this conversion.');
                const view = await request(config, '/api/billing/lifetime-conversion', 'GET', undefined, token);
                lifetimeQuote = view.quotes?.find(offer => offer.planKey === plan);
                assert.ok(lifetimeQuote, 'Publish a Lifetime offer for the isolated test account.');
            }
            const published = stage === 'checkout' ? await publishedOffer(db, config, plan) : lifetimeQuote;
            if (offerVersion) assert.equal(published?.catalogVersion, offerVersion, 'The expected offer changed in the isolated catalog.');
            if (stage === 'checkout') {
                assert.ok(!profile.localBilling && published, 'Use a fresh fixture for this subscription.');
                const native = await providerGet(config.key, 'products', published.productId);
                assert.ok(native.product_id === published.productId && native.business_id === config.business && native.brand_id === config.brand,
                    'The published Dodo Test Mode checkout product belongs to a different business or brand.');
            }
            state.pending = { stage, plan, offerVersion: published?.catalogVersion, intentAt: isoNow(),
                funded: profile.billingAccount?.prepaidFundedMicros ?? 0,
                ...(lifetimeQuote ? { sourceContractId: source.contractId, sourceSubscriptionId: source.subscription.id,
                    sourceCoverageEnd: lifetimeQuote.coverageEnd } : {}) };
            await save(file, state);
            let result;
            if (stage === 'checkout') {
                result = await request(config, '/api/billing/checkout', 'POST', { planKey: plan, catalogVersion: published.catalogVersion }, token);
            } else if (stage === 'topup') {
                assert.ok(profile.localBilling && !profile.localAutomaticTopup?.enabled, 'Verify the base plan and test manual credit before enabling automatic funding.');
                result = await request(config, '/api/billing/usage-topup', 'POST', { amountMinor: 500 }, token);
            } else if (stage === 'lifetime') {
                const { planKey, catalogVersion, priceMinor, currency, coverageEnd, storageBytes, storageMicros } = lifetimeQuote;
                result = await request(config, '/api/billing/lifetime-conversion', 'POST', { planKey, catalogVersion, priceMinor, currency,
                    coverageEnd, storageBytes, storageMicros, acceptStorageAndTerms: true }, token);
            } else {
                assert.ok(profile.localBilling);
                await request(config, '/api/billing/settings', 'PATCH', { allowOverage: true }, token);
                result = await request(config, '/api/billing/usage-topup', 'PATCH', {
                    enabled: true, amountMinor: 500, thresholdMinor: 100, dailyCapMinor: 500, monthlyCapMinor: 1000,
                }, token);
            }
            state.pending.operationId = result.operationId;
            await save(file, state);
            if (result.url) state.pending.url = hosted(result);
        }
        await save(file, state);
        console.log(JSON.stringify({ stage, readyForHostedCheckout: Boolean(state.pending?.url),
            ...(state.pending ? { pendingStage: state.pending.stage } : {}),
            ...(state.pending?.stage === 'immediate' && isMinor(state.pending.grossMinor)
                ? { grossMinor: state.pending.grossMinor, taxMinor: state.pending.taxMinor, currency: 'USD' } : {}),
            ...(state.pending?.failedRenewal ? { renewalDueMinor: state.pending.failedRenewal.amountMinor, currency: 'USD',
                ...(state.pending.retryAvailability ? { retryAvailability: state.pending.retryAvailability } : {}),
                ...(state.pending.retryApproval ? { retryApprovalSaved: true } : {}) } : {}),
            ...(stage === 'verify-renewal-retry' ? { outcome: state.checks.findLast(check => check.stage === stage)?.outcome } : {}),
            verified: state.checks.map(check => check.stage) }));
    } finally {
        await client.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        // HTTP, MongoDB, URL, and assertion details can include private values.
        if (error instanceof DiagnosticError || (error.code === 'ERR_ASSERTION' && !error.generatedMessage)) {
            console.error(error.message.split('\n')[0]);
        } else {
            console.error('Sandbox verification could not complete. Check the private configuration and fixture state.');
        }
        process.exitCode = 1;
    });
}
