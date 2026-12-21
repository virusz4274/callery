import { expect, test } from '@playwright/test';
import { mockRecordings } from './fixtures/recordings';

test.use({ serviceWorkers: 'block' });
for (const theme of ['light', 'dark']) for (const width of [375, 1280]) {
    test(`integration credentials work at ${width}px in ${theme}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        await page.addInitScript(value => localStorage.setItem('theme', value), theme);
        const tokens: Record<string, unknown>[] = [];
        let created: { scopes: string[]; expiresAt?: string | null } | undefined;
        await mockRecordings(page, { open: false, url: '/settings' });
        await page.route('**/api/user/recording-webhooks', route => route.fulfill({
            json: { success: true, data: { supported: true, webhooks: [] } },
        }));
        await page.route('**/api/user/api-tokens**', async route => {
            const request = route.request();
            if (request.method() === 'POST') {
                created = request.postDataJSON();
                const token = { id: 'fixture-token', name: 'CRM test', prefix: 'callery_fixture0', scopes: created!.scopes, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 90 * 86400_000).toISOString(), revokedAt: null, lastUsedAt: null };
                tokens.push(token);
                return route.fulfill({ json: { success: true, data: { ...token, secret: 'callery_fixture0_secret_shown_once' } } });
            }
            if (request.method() === 'DELETE') {
                tokens[0].revokedAt = new Date().toISOString();
                return route.fulfill({ json: { success: true, data: tokens[0] } });
            }
            return route.fulfill({ json: { success: true, data: tokens } });
        });
        await page.goto('/settings?tab=integrations');
        await expect(page.getByLabel('Token name')).toBeVisible();
        await expect(page.getByText(/To add a destination/)).toBeVisible();
        await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: async (value: string) => { document.body.dataset.copied = value; } },
        }));
        await page.getByRole('button', { name: 'Copy API URL' }).click();
        await expect(page.locator('body')).toHaveAttribute('data-copied', new URL('/api/v1', process.env.NEXT_PUBLIC_APP_URL || page.url()).href);
        await expect(page.getByRole('link', { name: 'Upload and transcript examples' })).toHaveAttribute('href', /#quick-start$/);
        await page.getByRole('link', { name: 'Connect an AI app' }).click();
        const copyMcp = page.getByRole('button', { name: 'Copy MCP URL' });
        await expect(copyMcp).toBeInViewport();
        await copyMcp.click();
        await expect(page.locator('body')).toHaveAttribute('data-copied', new URL('/mcp/v1', process.env.NEXT_PUBLIC_APP_URL || page.url()).href);
        await expect(page.getByRole('link', { name: 'AI app setup and availability' })).toHaveAttribute('href', /mcp-platforms(\.md)?$/);
        await page.getByLabel('Token name').fill('CRM test');
        await expect(page.getByLabel('Upload recordings', { exact: true })).toBeChecked();
        await expect(page.getByLabel('Read recordings and transcripts', { exact: true })).toBeChecked();
        await expect(page.getByLabel('Request transcription', { exact: true })).not.toBeChecked();
        await page.getByRole('button', { name: 'Create token', exact: true }).click();
        await expect(page.getByText('callery_fixture0_secret_shown_once', { exact: true })).toBeVisible();
        expect(created?.scopes).toEqual(['recordings:upload', 'recordings:read']);
        await page.getByRole('button', { name: 'I’ve saved it' }).click();
        await expect(page.getByText('callery_fixture0_secret_shown_once', { exact: true })).toHaveCount(0);
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Revoke token', exact: true }).click();
        await expect(page.getByText('Revoked', { exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`integrations-${theme}-${width}.png`), animations: 'disabled', fullPage: true });
    });
}

for (const width of [375, 1280]) {
    test(`add, test and remove an optional CRM webhook at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        await mockRecordings(page, { open: false, url: '/settings' });
        const token = { id: 'crm-key', name: 'CRM', prefix: 'callery_synthetic', scopes: ['webhooks:manage'] };
        const hook = { id: 'fixture', tokenId: token.id, url: 'https://crm.example.com/callery' };
        let registered = false;
        let delivered = false;
        await page.route('**/api/user/api-tokens', route => route.fulfill({ json: { success: true, data: [
            { ...token, id: 'revoked', revokedAt: '2026-01-01' },
            { ...token, id: 'expired', expiresAt: '2026-01-01' },
            { ...token, id: 'reader', scopes: ['recordings:read'] }, token,
        ] } }));
        await page.route('**/api/user/recording-webhooks**', async route => {
            const request = route.request();
            const path = new URL(request.url()).pathname.split('/recording-webhooks')[1];
            const respond = (data: unknown) => route.fulfill({ json: { success: true, data } });
            if (request.method() === 'GET') return respond({ supported: true, webhooks: registered ? [hook] : [] });
            if (request.method() === 'DELETE' && path === '/fixture') {
                registered = false;
                return respond({ deleted: true });
            }
            if (request.method() === 'POST' && path === '/fixture/test') {
                return respond({ delivered, httpStatus: delivered ? 204 : 503 });
            }
            expect(path).toBe('');
            expect(request.postDataJSON()).toEqual({ url: hook.url, tokenId: token.id });
            registered = true;
            return respond({ ...hook, signingSecret: 'synthetic-signing-secret' });
        });
        await page.goto('/settings?tab=integrations');
        await expect(page.getByLabel('Webhook token').locator('option')).toHaveCount(1);
        await page.getByLabel('Webhook URL').fill(hook.url);
        await page.getByRole('button', { name: 'Add webhook' }).click();
        await expect(page.getByText('synthetic-signing-secret')).toBeVisible();
        await page.getByRole('button', { name: 'I’ve saved it' }).click();
        await expect(page.getByText('synthetic-signing-secret')).toHaveCount(0);
        await expect(page.getByText(hook.url)).toBeVisible();
        const send = page.getByRole('button', { name: 'Send test' });
        await send.click();
        await expect(page.getByText(/Test failed \(HTTP 503\)/)).toBeVisible();
        delivered = true;
        await send.click();
        await expect(page.getByText('Test delivered (HTTP 204).')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`webhook-${width}.png`), animations: 'disabled' });
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Remove webhook' }).click();
        await expect(page.getByText(hook.url)).toHaveCount(0);
        expect(registered).toBe(false);
    });
}

test('MCP setup checks the public discovery paths without linking an account', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 850 });
    await mockRecordings(page, { open: false, url: '/settings' });
    const origin = new URL(page.url()).origin;
    const issuer = origin + '/api/auth';
    const scopes = ['recordings:read', 'offline_access'];
    const metadata = origin + '/.well-known/oauth-protected-resource/mcp/v1';
    let available = false;
    await page.route('**/api/user/api-tokens', route => route.fulfill({ json: { success: true, data: [] } }));
    await page.route('**/api/user/recording-webhooks', route => route.fulfill({
        json: { success: true, data: { supported: true, webhooks: [] } },
    }));
    await page.route('**/api/integrations/connections', route => route.fulfill({ json: { success: true, data: [] } }));
    await page.route('**/mcp/v1', async route => {
        const request = route.request();
        if (request.url() === metadata) return route.fulfill({ json: {
            resource: origin + '/mcp/v1', authorization_servers: [issuer], scopes_supported: scopes,
        } });
        expect(request.postDataJSON().method).toBe('initialize');
        expect(await request.headerValue('authorization')).toBeNull();
        expect(await request.headerValue('cookie')).toBeNull();
        return route.fulfill({ status: 401, headers: {
            'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="${scopes.join(' ')}"`,
        } });
    });
    await page.route('**/.well-known/oauth-authorization-server**', route => {
        if (!available && route.request().url().startsWith(issuer)) return route.fulfill({ status: 404 });
        return route.fulfill({ json: {
            issuer, authorization_endpoint: issuer + '/oauth2/authorize', registration_endpoint: issuer + '/oauth2/register',
            token_endpoint: issuer + '/oauth2/token', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
            grant_types_supported: ['authorization_code', 'refresh_token'], scopes_supported: scopes,
        } });
    });
    await page.goto('/settings?tab=integrations');
    await page.getByRole('link', { name: 'Connect an AI app' }).click();
    const check = page.getByRole('button', { name: 'Check MCP setup' });
    await check.click();
    await expect(page.getByText(/Could not read .*oauth-authorization-server/)).toBeVisible();
    available = true;
    await check.click();
    await expect(page.getByText(/discovery passed/i)).toBeVisible();
    await expect(page.getByText(/Could not read .*oauth-authorization-server/)).toHaveCount(0);
    await page.locator('#connected-apps').screenshot({ path: testInfo.outputPath('mcp-setup.png'), animations: 'disabled' });
});

test('an OAuth connection shows the granted scopes and can be disconnected independently', async ({ page }) => {
    await mockRecordings(page, { open: false, url: '/settings' });
    const connection = { id: 'oauth:fixture', name: 'Test assistant', scopes: ['recordings:read', 'offline_access'],
        createdAt: '2026-01-01', lastUsedAt: null, revokedAt: null as string | null };
    await page.route('**/api/user/api-tokens', route => route.fulfill({ json: { success: true, data: [] } }));
    await page.route('**/api/user/recording-webhooks', route => route.fulfill({
        json: { success: true, data: { supported: true, webhooks: [] } },
    }));
    await page.route('**/api/integrations/connections', route => route.fulfill({ json: { success: true, data: [connection] } }));
    await page.route('**/api/integrations/connections/oauth%3Afixture', route => {
        expect(route.request().method()).toBe('DELETE');
        connection.revokedAt = new Date().toISOString();
        return route.fulfill({ json: { success: true, data: { disconnected: true } } });
    });
    await page.goto('/settings?tab=integrations');
    await page.getByRole('link', { name: 'Connect an AI app' }).click();
    await expect(page.getByText('Read your recordings, summaries, and transcripts')).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Disconnect app' }).click();
    await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disconnect app' })).toHaveCount(0);
});

test('a polling-only server offers no webhook setup or permission', async ({ page }) => {
    await mockRecordings(page, { open: false, url: '/settings' });
    await page.route('**/api/user/api-tokens', route => route.fulfill({ json: { success: true, data: [] } }));
    await page.route('**/api/user/recording-webhooks', route => route.fulfill({
        json: { success: true, data: { supported: false, webhooks: [] } },
    }));
    await page.goto('/settings?tab=integrations');
    await expect(page.getByText('POST /recordings/status')).toBeVisible();
    await expect(page.getByLabel('Manage recording webhooks')).toHaveCount(0);
    await expect(page.getByLabel('Webhook URL')).toHaveCount(0);
});
