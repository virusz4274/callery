import assert from 'node:assert/strict';
import test from 'node:test';
import { dodoOnlyAcceptanceEnvironment, isolatedEnvironment } from './ci-acceptance.mjs';
import { assertFreshBillingBootstrap, assertFreshDodoBillingBootstrap } from './ci-billing-smoke.mjs';

function fixture(billing = true, dodoOnly = false) {
  const plans = ['standard', 'pro', 'lifetime'].map(key => ({ key, stripePriceId: '' }));
  const user = { authSubject: 'new-account', planKey: 'free-trial', billingEntitlement: { source: 'trial' } };
  const counts = new Map();
  const state = {};
  const db = { collection: name => ({
    find: () => ({ toArray: async () => plans }),
    findOne: async () => name === 'users' ? structuredClone(user) : state.active,
    countDocuments: async () => counts.get(name) || 0,
  }) };
  const calls = [];
  const stateful = { handle: async (pathname, body, token) => {
    calls.push({ pathname, body, token });
    if (pathname === '/api/health') return Response.json({ status: 'ok' });
    if (pathname === '/api/billing/status') return Response.json({ processing: { ready: true }, collection: 'paused', usageReady: false,
      billingSyncPending: false, capabilities: { manualTopUps: false, automaticTopUps: false, portal: false, planChanges: false },
      prepaid: { fundedMicros: 0, spentMicros: 0, reservedMicros: 0, availableMicros: 0, autoTopup: { enabled: false, paymentPending: false } } });
    if (pathname === '/api/billing/webhooks/dodo') return new Response(null, { status: 401 });
    if (pathname === '/pricing') return new Response(billing ? '<article data-plan-key="free-trial">Free trial</article>' : 'Not Found', { status: billing ? 200 : 404 });
    const error = dodoOnly ? 'Review and publish this test offer before checking out.' : billing ? 'Invalid plan.' : 'Billing is disabled on this instance.';
    return Response.json({ error }, { status: dodoOnly ? 409 : billing ? 400 : 403 });
  } };
  const args = { db, request: (...input) => stateful.handle(...input), token: 'session', subject: user.authSubject, billing };
  const run = () => dodoOnly ? assertFreshDodoBillingBootstrap(args) : assertFreshBillingBootstrap(args);
  return { run, calls, plans, user, counts, state, stateful };
}

test('fresh managed smoke checks every paid template and unpublished pricing without creating financial state', async () => {
  const { run, calls } = fixture();
  await run();
  assert.deepEqual(calls.map(call => call.body?.planKey || call.pathname), ['standard', 'pro', 'lifetime', '/pricing']);
  assert.ok(calls.slice(0, 3).every(call => call.pathname === '/api/billing/checkout' && call.body.catalogVersion), 'Checkout checks must exercise the current provider-neutral contract.');
  assert.ok(calls.slice(0, 3).every(call => call.token === 'session'), 'Checkout checks must authenticate instead of passing only because of a 401.');
});

test('self-host smoke requires disabled Checkout and hidden pricing', async () => {
  await fixture(false).run();
});

test('fresh-seed smoke refuses manufactured Stripe IDs, published catalog, ownership or funding', async () => {
  const invalid = [
    f => { f.plans[0].stripePriceId = 'price_fake'; },
    f => { f.state.active = { bundleId: 'fake-publication' }; },
    f => { f.user.lifetimePurchase = { proof: 'invoice' }; },
    f => { f.counts.set('billing_prepaid_topups', 1); },
    f => { f.counts.set('billing_provider_purchases', 1); },
    f => { f.user.billingProviderSelection = 'dodo'; },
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
    await assert.rejects(f.run(), /Unpublished installation templates/);
  }
  const f = fixture(), original = f.stateful.handle;
  f.stateful.handle = async (...args) => {
    const response = await original(...args);
    f.counts.set('billing_operations', 1);
    return response;
  };
  await assert.rejects(f.run(), /Rejected purchases must not create/);
});

test('smoke detects user provisioning during a rejected purchase and unpublished pricing leaks', async () => {
  const changed = fixture(), original = changed.stateful.handle;
  changed.stateful.handle = async (...args) => {
    const response = await original(...args); changed.user.stripeCustomerId = 'cus_unexpected'; return response;
  };
  await assert.rejects(changed.run(), /preserve stripeCustomerId/);
  const hidden = fixture(), valid = hidden.stateful.handle;
  hidden.stateful.handle = (...args) => args[0] === '/pricing' ? Promise.resolve(new Response('Pricing unavailable')) : valid(...args);
  await assert.rejects(hidden.run(), /must show the free trial/);
  const leaked = fixture(), fresh = leaked.stateful.handle;
  leaked.stateful.handle = (...args) => args[0] === '/pricing'
    ? Promise.resolve(new Response('<article data-plan-key="free-trial"></article><article data-plan-key="standard"></article>')) : fresh(...args);
  await assert.rejects(leaked.run(), /must hide unpublished paid offers/);
});

test('Dodo-only smoke requires database readiness, authenticated status and real Dodo checkout gating', async () => {
  const { run, calls } = fixture(true, true);
  await run();
  assert.deepEqual(calls.map(call => call.body?.planKey || call.pathname),
    ['/api/health', '/api/billing/status', '/api/billing/webhooks/dodo', 'standard', 'pro', 'lifetime', '/pricing']);
  assert.equal(calls[1].token, 'session');
  assert.deepEqual(calls[2].body, {});
  assert.ok(calls.slice(3, 6).every(call => call.token === 'session'));
});

test('Dodo-only smoke fails on false readiness, missing Dodo configuration, or payment attempts', async () => {
  for (const [pathname, override, error] of [
    ['/api/health', () => Response.json({ status: 'unavailable' }, { status: 503 }), /database must be ready/],
    ['/api/billing/status', () => Response.json({ error: 'Unauthorized' }, { status: 401 }), /Canonical billing status/],
    ['/api/billing/status', body => Response.json({ ...body, collection: 'ready' }), /show collection paused/],
    ['/api/billing/status', body => Response.json({ ...body, prepaid: { ...body.prepaid, fundedMicros: 1 } }), /zero prepaid/],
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

test('Dodo-only environment uses synthetic Test Mode and excludes inherited credentials and live collection', () => {
  const parent = { PATH: '/usr/bin', STRIPE_SECRET_KEY: 'parent-stripe', DODO_PAYMENTS_API_KEY: 'parent-dodo',
    DODO_PAYMENTS_LIVE_ENABLED: 'true', NEXT_PUBLIC_APP_URL: 'https://existing.invalid', MONGODB_URI: 'parent-db' };
  const runtime = { ...isolatedEnvironment(parent), ...dodoOnlyAcceptanceEnvironment() };
  assert.equal(runtime.PATH, '/usr/bin');
  assert.equal(runtime.NEXT_PUBLIC_APP_URL, 'https://billing.acceptance.invalid');
  assert.equal(runtime.BILLING_NEW_CHECKOUT_PROVIDER, 'dodo');
  assert.equal(runtime.DODO_PAYMENTS_API_KEY, ['dodo', 'test', 'acceptance-fixture'].join('_'));
  assert.equal(runtime.DODO_PAYMENTS_LIVE_ENABLED, 'false');
  assert.equal(runtime.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED, 'false');
  assert.equal('STRIPE_SECRET_KEY' in runtime, false);
  assert.equal('MONGODB_URI' in runtime, false);
  assert.equal(parent.STRIPE_SECRET_KEY, 'parent-stripe');
});
