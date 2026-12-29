import assert from 'node:assert/strict';
import test from 'node:test';
import { MANAGED_STORAGE_PACKS } from '../shared/managed-launch-pricing.ts';
import { dodoAcceptanceEnvironment, isolatedEnvironment } from './ci-acceptance.mjs';
import { assertFreshBillingBootstrap, assertFreshDodoBillingBootstrap } from './ci-billing-smoke.mjs';

function fixture(billing = true, readiness = false) {
  const trial = { _id: 'trial-template', key: 'free-trial', isActive: true, interval: 'trial', price: 0,
    limits: { storage: 104_857_600, transcription: 1_800 } };
  const internal = { _id: 'internal-template', key: 'internal', isActive: true, interval: 'lifetime', price: 0,
    limits: { storage: 0, transcription: 0 } };
  const plans = [trial, internal, { key: 'custom', price: 0 },
    { key: 'standard', currency: 'USD', price: 10, limits: { storage: 20 * 1024 ** 3, transcription: 300 * 60 },
      tariff: { weightedMinute: 0.05, storageGiB: 0.10 }, storagePacks: structuredClone(MANAGED_STORAGE_PACKS) },
    { key: 'pro', currency: 'USD', price: 20, limits: { storage: 50 * 1024 ** 3, transcription: 600 * 60 },
      tariff: { weightedMinute: 0.04, storageGiB: 0.075 }, storagePacks: structuredClone(MANAGED_STORAGE_PACKS) },
    { key: 'lifetime', currency: 'USD', price: 200, limits: { storage: 0, transcription: 0 }, tariff: { weightedMinute: 0.035, storageGiB: 0.05 } }];
  const settings = [{ defaultPlanId: trial._id }];
  const user = { authSubject: 'new-account', role: 'admin', planKey: 'free-trial',
    billingEntitlement: { source: 'trial', grantedAt: new Date('2028-02-01T00:00:00Z') },
    trialEndsAt: new Date('2028-03-02T00:00:00Z'), storageAllocation: 104_857_600, transcriptionAllocation: 1_800,
    storageUsed: 0, storagePeakUsed: 0, transcriptionUsed: 0,
    billingSettings: { usage: { storage: false, transcription: false, monthlyLimitMinor: 0 } } };
  const counts = new Map();
  const db = { collection: name => ({
    find: filter => ({ toArray: async () => structuredClone(name === 'system_settings' ? settings
      : plans.filter(plan => !filter.key || filter.key.$in.includes(plan.key))) }),
    findOne: async () => name === 'users' ? structuredClone(user) : null,
    countDocuments: async () => counts.get(name) || 0,
  }) };
  const calls = [];
  const stateful = { handle: async (pathname, body, token) => {
    calls.push({ pathname, body, token });
    if (pathname === '/api/health') return Response.json({ status: 'ok' });
    if (pathname === '/api/billing/status') return Response.json({ processing: { ready: true }, collection: 'paused', usageReady: false,
      billingSyncPending: false, capabilities: { portal: false } });
    if (pathname === '/api/billing/webhooks/dodo') return new Response(null, { status: 401 });
    if (pathname === '/pricing') return new Response(billing ? '<article data-plan-key="free-trial">Free trial</article>' : 'Not Found', { status: billing ? 200 : 404 });
    const error = billing ? 'Publish approved offers before checking out.' : 'Billing is disabled on this instance.';
    return Response.json({ error }, { status: billing ? 409 : 403 });
  } };
  const args = { db, request: (...input) => stateful.handle(...input), token: 'session', subject: user.authSubject, billing };
  const run = () => readiness ? assertFreshDodoBillingBootstrap(args) : assertFreshBillingBootstrap(args);
  return { run, calls, user, counts, stateful, settings, plans, trial, internal };
}

test('fresh managed smoke checks every paid template and unpublished pricing without creating financial state', async () => {
  const { run, calls } = fixture();
  await run();
  assert.deepEqual(calls.map(call => call.body?.planKey || call.pathname), ['standard', 'pro', 'lifetime', '/pricing']);
  assert.ok(calls.slice(0, 3).every(call => call.pathname === '/api/billing/checkout' && call.body.catalogVersion), 'Checkout checks must exercise the current provider-neutral contract.');
  assert.ok(calls.slice(0, 3).every(call => call.token === 'session'), 'Checkout checks must authenticate instead of passing only because of a 401.');
});

test('fresh paid templates require the exact allowances, retail price, currency and decimal usage rates', async () => {
  for (const key of ['standard', 'pro', 'lifetime']) {
    for (const change of [
      plan => { delete plan.tariff; },
      plan => { plan.currency = 'EUR'; },
      plan => { plan.price *= 100; },
      plan => { plan.limits.storage += 1; },
      plan => { plan.limits.transcription += 1; },
      plan => { plan.tariff.weightedMinute *= 100; },
      plan => { plan.tariff.storageGiB = String(plan.tariff.storageGiB); },
    ]) {
      const f = fixture();
      change(f.plans.find(plan => plan.key === key));
      await assert.rejects(f.run(), new RegExp(key));
      assert.equal(f.calls.length, 0);
    }
  }
});

test('the trial, Internal and Custom templates have no paid price or usage rates', async () => {
  for (const key of ['free-trial', 'internal', 'custom']) {
    for (const change of [{ price: 1 }, { tariff: { weightedMinute: 0, storageGiB: 0 } }]) {
      const f = fixture();
      Object.assign(f.plans.find(plan => plan.key === key), change);
      await assert.rejects(f.run(), new RegExp(key));
      assert.equal(f.calls.length, 0);
    }
  }
});

test('fresh storage packs belong only to monthly paid templates and retain the defined byte and cent units', async () => {
  for (const key of ['standard', 'pro', 'lifetime', 'free-trial', 'internal', 'custom']) {
    const f = fixture();
    const plan = f.plans.find(row => row.key === key);
    if (key === 'standard') plan.storagePacks[0].amountMinor /= 100;
    else if (key === 'pro') plan.storagePacks[0].storageBytes = 100;
    else plan.storagePacks = structuredClone(MANAGED_STORAGE_PACKS);
    await assert.rejects(f.run(), new RegExp(key));
    assert.equal(f.calls.length, 0);
  }
});

test('self-host smoke keeps checkout disabled and pricing hidden even with a local Internal default', async () => {
  const f = fixture(false);
  f.settings[0].defaultPlanId = f.internal._id;
  f.user.planKey = 'internal';
  f.user.billingEntitlement = { source: 'admin', reference: 'selfhost-default-plan', grantedAt: new Date() };
  f.user.storageAllocation = f.user.transcriptionAllocation = 0;
  delete f.user.trialEndsAt;
  await f.run();
});

test('managed smoke rejects unsafe defaults, non-trial grants, refreshed allowances and paid usage consent', async () => {
  for (const change of [
    f => { f.internal.isActive = false; },
    f => { f.plans.splice(f.plans.indexOf(f.internal), 1); },
    f => { f.settings[0].defaultPlanId = f.internal._id; },
    f => { f.settings.push({ defaultPlanId: f.trial._id }); },
    f => { f.trial.interval = 'monthly'; },
    f => { f.trial.limits.transcription = 600; },
    f => { f.user.transcriptionAllocation = 600; },
    f => { f.user.billingEntitlement.source = 'admin'; },
    f => { f.user.billingEntitlement.reference = 'invented-payment'; },
    f => { delete f.user.trialEndsAt; },
    f => { f.user.trialEndsAt.setUTCDate(3); },
    f => { f.user.storageAllocation = 0; },
    f => { f.user.transcriptionUsed = 15; },
    f => { delete f.user.billingSettings; },
    f => { f.user.billingSettings.usage.transcription = true; },
    f => { f.user.billingSettings.usage.storage = true; },
    f => { f.user.billingSettings.usage.monthlyLimitMinor = 1; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run(), assert.AssertionError);
    assert.equal(f.calls.length, 0, 'Unsafe signup defaults must fail before any checkout request.');
  }
});

test('fresh-seed smoke refuses manufactured offers, ownership or funding', async () => {
  const invalid = [
    f => { f.counts.set('billing_offer_publications', 1); },
    f => { f.counts.set('billing_offer_pointers', 1); },
    f => { f.counts.set('billing_founder_sales', 1); },
    f => { f.user.localBilling = { source: 'lifetime' }; },
    f => { f.user.billingAccount = { postpaidUsage: { outstandingMicros: 5_000_000 } }; },
    f => { f.user.billingAccount = { postpaidUsage: { authorization: { id: 'unearned-mandate' } } }; },
    f => { f.counts.set('billing_provider_purchases', 1); },
    f => { f.counts.set('billing_provider_payment_claims', 1); },
    f => { f.counts.set('billing_provider_attempts', 1); },
    f => { f.user.planKey = 'internal'; },
  ];
  for (const change of invalid) {
    const f = fixture(); change(f);
    await assert.rejects(f.run());
    assert.equal(f.calls.length, 0, 'Unsafe seed data must fail before exercising payment requests.');
  }
});

test('smoke rejects accidental successful Checkout, wrong rejection status and hidden financial mutations', async () => {
  for (const status of [200, 401, 403, 500]) {
    const f = fixture();
    f.stateful.handle = async () => Response.json({ url: 'https://checkout.invalid' }, { status });
    await assert.rejects(f.run(), /reject unpublished/);
  }
  const f = fixture(), original = f.stateful.handle;
  f.stateful.handle = async (...args) => {
    const response = await original(...args);
    f.counts.set('billing_provider_purchases', 1);
    return response;
  };
  await assert.rejects(f.run(), /Rejected purchases must not create/);
});

test('smoke detects user provisioning during a rejected purchase and unpublished pricing leaks', async () => {
  const changed = fixture(), original = changed.stateful.handle;
  changed.stateful.handle = async (...args) => {
    const response = await original(...args); changed.user.localBilling = { source: 'lifetime' }; return response;
  };
  await assert.rejects(changed.run(), /preserve localBilling/);
  const reset = fixture(), checkout = reset.stateful.handle;
  reset.stateful.handle = async (...args) => {
    const response = await checkout(...args);
    reset.user.trialEndsAt.setUTCDate(4);
    return response;
  };
  await assert.rejects(reset.run(), /preserve trialEndsAt/);
  const hidden = fixture(), valid = hidden.stateful.handle;
  hidden.stateful.handle = (...args) => args[0] === '/pricing' ? Promise.resolve(new Response('Pricing unavailable')) : valid(...args);
  await assert.rejects(hidden.run(), /must show the free trial/);
  for (const key of ['standard', 'pro', 'lifetime', 'internal', 'custom']) {
    const leaked = fixture(), fresh = leaked.stateful.handle;
    leaked.stateful.handle = (...args) => args[0] === '/pricing'
      ? Promise.resolve(new Response(`<article data-plan-key="free-trial"></article><article data-plan-key="${key}"></article>`)) : fresh(...args);
    await assert.rejects(leaked.run(), /must hide unpublished paid offers/);
  }
});

test('managed smoke requires database readiness, authenticated status and Dodo checkout gating', async () => {
  const { run, calls } = fixture(true, true);
  await run();
  assert.deepEqual(calls.map(call => call.body?.planKey || call.pathname),
    ['/api/health', '/api/billing/status', '/api/billing/webhooks/dodo', 'standard', 'pro', 'lifetime', '/pricing']);
  assert.equal(calls[1].token, 'session');
  assert.deepEqual(calls[2].body, {});
  assert.ok(calls.slice(3, 6).every(call => call.token === 'session'));
});

test('managed smoke fails on false readiness, missing Dodo configuration, or payment attempts', async () => {
  for (const [pathname, override, error] of [
    ['/api/health', () => Response.json({ status: 'unavailable' }, { status: 503 }), /database must be ready/],
    ['/api/billing/status', () => Response.json({ error: 'Unauthorized' }, { status: 401 }), /managed billing status/],
    ['/api/billing/status', body => Response.json({ ...body, collection: 'ready' }), /show collection paused/],
    ['/api/billing/status', body => Response.json({ ...body, postpaidOverage: { unpaidMinor: 100 } }), /must not create a postpaid/],
    ['/api/billing/webhooks/dodo', () => new Response(null, { status: 404 }), /reach signature verification/],
    ['/api/billing/webhooks/dodo', () => new Response(null, { status: 503 }), /reach signature verification/],
    ['/api/billing/checkout', () => Response.json({ error: 'New purchases with Dodo are paused.' }, { status: 409 }), /configured Dodo Test Mode/],
    ['/api/billing/checkout', () => new Response(null, { status: 302, headers: { location: 'https://checkout.invalid' } }), /reject unpublished/],
    ['/api/billing/checkout', body => Response.json({ ...body, operationId: 'unexpected' }, { status: 409 }), /No payment operation/],
  ]) {
    const f = fixture(true, true), original = f.stateful.handle;
    f.stateful.handle = async (...args) => {
      const response = await original(...args);
      if (args[0] !== pathname) return response;
      return override(response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined);
    };
    await assert.rejects(f.run(), error);
  }
});

test('managed smoke opts into synthetic Test Mode collection and isolates inherited settings', () => {
  const parent = { PATH: '/usr/bin', DODO_PAYMENTS_WEBHOOK_KEY: 'parent-webhook', DODO_PAYMENTS_API_KEY: 'parent-dodo',
    DODO_PAYMENTS_MODE: 'live', DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: 'true',
    NEXT_PUBLIC_APP_URL: 'https://existing.invalid', MONGODB_URI: 'parent-db' };
  const runtime = { ...isolatedEnvironment(parent), ...dodoAcceptanceEnvironment() };
  assert.equal(runtime.PATH, '/usr/bin');
  assert.equal(runtime.NEXT_PUBLIC_APP_URL, 'https://billing.acceptance.invalid');
  assert.equal(runtime.DODO_PAYMENTS_API_KEY, ['dodo', 'test', 'acceptance-fixture'].join('_'));
  assert.equal(runtime.DODO_PAYMENTS_MODE, 'test');
  assert.equal(runtime.DODO_PAYMENTS_COLLECTION_ENABLED, 'true');
  assert.equal(runtime.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED, 'false');
  assert.notEqual(runtime.DODO_PAYMENTS_WEBHOOK_KEY, parent.DODO_PAYMENTS_WEBHOOK_KEY);
  assert.equal('MONGODB_URI' in runtime, false);
  assert.equal(parent.DODO_PAYMENTS_WEBHOOK_KEY, 'parent-webhook');
});
