import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { formatBytes } from '../src/components/settings/billing/format.ts';
import { dodoFixture } from './dodo-acceptance-transport.mjs';

/** Use the same real session for the admin and customer acceptance pages. */
export async function withDodoFixtureBrowser({ base, email, password, proxyAddress }, destination, run) {
  const loopback = new URL(base);
  const database = URL.parse(process.env.VOSIFT_TEST_API_MONGODB_URI ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(loopback.hostname) && loopback.protocol === 'http:'
    && !loopback.username && !loopback.password && loopback.pathname === '/' && !loopback.search && !loopback.hash
    && ['127.0.0.1', 'localhost'].includes(database?.hostname) && /^\/vosift_api_[a-f0-9]{32}$/.test(database?.pathname ?? '')
    && process.env.NEXT_PUBLIC_APP_URL === dodoFixture.appOrigin && process.env.DODO_PAYMENTS_API_KEY === dodoFixture.apiKey
    && email?.endsWith('@acceptance.invalid') && password && (proxyAddress === undefined || proxyAddress === '192.0.2.2'),
  'Use the isolated loopback deployment and a verified synthetic account.');

  const publicApp = new URL(dodoFixture.appOrigin);
  const target = new URL(destination, publicApp);
  assert.equal(target.origin, publicApp.origin);
  const login = new URL('/login', publicApp);
  login.searchParams.set('redirect', target.pathname + target.search);
  const browser = await chromium.launch();
  let closing = false;
  let forwardingError;
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 960 } });
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      try {
        if (closing || url.origin !== publicApp.origin) return await route.abort('blockedbyclient');
        const upstream = new URL(loopback);
        upstream.pathname = url.pathname;
        upstream.search = url.search;
        const headers = await request.allHeaders();
        delete headers.host;
        // Preserve origin checks and Secure session cookies while forwarding real app routes to loopback.
        const response = await route.fetch({ url: upstream.href, maxRedirects: 0,
          headers: { ...headers, 'x-forwarded-host': publicApp.host, 'x-forwarded-proto': 'https', ...(proxyAddress ? { 'x-forwarded-for': proxyAddress } : {}) } });
        try { await route.fulfill({ response }); }
        finally { await response.dispose(); }
      } catch {
        // Playwright fetch errors can carry cookie headers in their request log.
        if (!closing) forwardingError ??= new Error(`Could not forward ${request.method()} ${url.pathname} to the isolated browser fixture.`);
        await route.abort('failed').catch(() => {});
      }
    });
    const page = await context.newPage();
    await page.goto(login.href);
    await page.getByPlaceholder('you@company.com').fill(email);
    await page.getByPlaceholder('Enter your password').fill(password);
    const signedIn = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/sign-in/email');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    assert.equal((await signedIn).status(), 200, 'The fixture must sign in through Better Auth.');
    await page.waitForURL(target.href);
    return await run(page);
  } catch (error) {
    throw forwardingError ?? error;
  } finally {
    closing = true;
    await browser.close();
  }
}

/** Render Billing & Plans after the offline HTTP settlement. */
export async function assertPaidDodoBillingUi(page, storedBytes) {
  await page.goto(new URL('/settings?tab=billing', dodoFixture.appOrigin).href);
  await expect(page.getByRole('heading', { name: 'Billing & Plans', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Standard', exact: true })).toBeVisible();
  await expect(page.getByText('Plan active', { exact: true })).toBeVisible();
  await expect(page.getByText('Included usage', { exact: true })).toBeVisible();
  await expect(page.getByRole('meter', { name: /^Storage usage(?: Storage usage)?$/ })).toContainText(`${formatBytes(storedBytes)} / 2 GiB`);
  await expect(page.getByRole('meter', { name: /^Weighted transcription minutes(?: Weighted transcription minutes)?$/ })).toContainText('0 mins / 60 mins');
  await expect(page.getByRole('heading', { name: 'Prepaid usage credit', exact: true })).toBeVisible();
  await expect(page.getByText('$5.00 available · $0.00 reserved for accepted work', { exact: true })).toBeVisible();
  await expect(page.getByText(/Credit is added after payment confirmation\. Base plan fees are separate\./)).toBeVisible();
  await expect(page.getByText('Automatic top-up settings', { exact: true })).toHaveCount(0);

  const statement = page.getByRole('region', { name: 'Usage statement', exact: true });
  await expect(statement).toHaveCount(1);
  await statement.getByRole('button', { name: 'View statement', exact: true }).click();
  const entries = statement.getByRole('list', { name: 'Usage statement entries', exact: true }).getByRole('listitem');
  await expect(entries).toHaveCount(1);
  await expect(entries).toContainText('Usage credit added');
  await expect(entries).toContainText('+$5.00');

  const overage = page.getByRole('switch', { name: 'Allow pay per usage', exact: true });
  const automaticSettings = page.getByText('Automatic top-up settings', { exact: true });
  await expect(page.getByText('Prepaid credit funds usage beyond your plan limits. New usage pauses when credit runs out.', { exact: true })).toBeVisible();
  await expect(overage).not.toBeChecked();
  for (const enabled of [true, false]) {
    const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/billing/settings');
    await overage.press('Space');
    assert.equal((await saved).status(), 200, 'The fixture must save its overage choice through the billing settings route.');
    await expect(overage).toBeChecked({ checked: enabled });
    if (enabled) {
      await automaticSettings.click();
      const consent = page.getByRole('checkbox', { name: /^I authorize charging my saved payment method/ });
      await expect(consent).toBeVisible();
      await expect(consent).not.toBeChecked();
      await expect(page.getByText(/limits are for usage credit before applicable tax/)).toBeVisible();
    }
  }
  await expect(automaticSettings).toHaveCount(0);
  await expect(page.getByText('$5.00 available · $0.00 reserved for accepted work', { exact: true })).toBeVisible();
}
