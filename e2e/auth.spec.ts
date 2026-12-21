import { expect, test } from '@playwright/test';

// HTTP fixtures must bypass the service worker to intercept auth responses.
test.use({ serviceWorkers: 'block' });

test('email signup, password controls, logout and login preserve the destination', async ({ page }) => {
    test.setTimeout(90_000);
    const capabilities = await (await page.request.get('/api/auth/capabilities')).json();
    test.skip(capabilities.emailVerificationRequired, 'This journey uses the testing email configuration.');
    const email = `auth.${Date.now()}@example.com`;
    const password = 'AuthSmokePassword123!';
    await page.goto('/signup?redirect=%2Fcontacts');
    await page.getByPlaceholder('John').fill('Auth');
    await page.getByPlaceholder('Doe').fill('Smoke');
    await page.getByPlaceholder('you@company.com').fill(email);
    await page.getByPlaceholder('Minimum 8 characters').fill(password);
    await page.getByPlaceholder('Repeat your password').fill(password);
    await page.getByRole('button', { name: /Create account/i }).click();
    await page.waitForURL('**/contacts');
    await expect(page.getByRole('heading', { name: /^Contacts$/ })).toBeVisible();
    expect((await page.context().cookies()).some(cookie => cookie.name.includes('session_token') && cookie.httpOnly)).toBe(true);
    const profile = await page.request.get('/api/user/profile');
    expect(profile.ok()).toBe(true);
    await page.goto('/settings?tab=profile');
    await expect(page.getByRole('textbox', { name: 'Current Password', exact: true })).toBeVisible();
    await page.route('**/api/auth/list-accounts', route => route.fulfill({ json: [
        { id: 'google-fixture', providerId: 'google', accountId: 'fixture' },
    ] }));
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Personal information', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Current Password', exact: true })).toHaveCount(0);
    await page.unroute('**/api/auth/list-accounts');
    const logout = page.waitForResponse(response => response.url().endsWith('/api/auth/sign-out'));
    await page.getByRole('button', { name: 'Open account menu' }).click();
    await page.getByRole('menuitem', { name: 'Log Out' }).click();
    expect((await logout).ok()).toBe(true);
    expect((await page.request.get('/api/user/profile')).status()).toBe(401);
    await page.waitForURL(url => process.env.NEXT_PUBLIC_ENABLE_BILLING === 'true'
        ? url.pathname === '/'
        : url.pathname === '/login' && url.searchParams.get('redirect') === '/recordings');
    await page.goto('/login?redirect=%2Fupload');
    await page.getByPlaceholder('you@company.com').fill(email);
    await page.getByPlaceholder('Enter your password').fill(password);
    await page.getByRole('button', { name: /^Sign In$/i }).click();
    await page.waitForURL('**/upload');
});

test('verification-required signup can recover from an outage and resends to the submitted address', async ({ page }) => {
    await page.route('**/api/auth/get-session*', route => route.fulfill({ json: null }));
    await page.route('**/api/auth/send-verification-email', route => route.fulfill({ json: { status: true } }));
    await page.route('**/api/auth/capabilities', route => route.fulfill({ json: {
        googleEnabled: false, emailVerificationRequired: true, passwordResetEnabled: true,
    } }));
    let attempts = 0;
    let completeSignup!: () => void;
    const pending = new Promise<void>(resolve => { completeSignup = resolve; });
    await page.route('**/api/auth/sign-up/email', async route => {
        if (++attempts === 1) return route.fulfill({ status: 503, json: { message: 'Registration is temporarily unavailable.' } });
        await pending;
        return route.fulfill({ json: {
            token: null, user: { id: 'fixture', email: 'verify@example.com', name: 'Verify Fixture', emailVerified: false },
        } });
    });
    await page.goto('/signup?redirect=%2Fupload');
    await page.getByPlaceholder('John').fill('Verify');
    await page.getByPlaceholder('Doe').fill('Fixture');
    await page.getByPlaceholder('you@company.com').fill('verify@example.com');
    await page.getByPlaceholder('Minimum 8 characters').fill('FixturePassword123!');
    await page.getByPlaceholder('Repeat your password').fill('FixturePassword123!');
    const submit = page.getByRole('button', { name: /Create account/i });
    await submit.click();
    await expect(page.locator('form')).toContainText('Registration is temporarily unavailable.');
    await expect(page.getByRole('button', { name: 'Resend verification email' })).toHaveCount(0);
    const signup = page.waitForRequest('**/api/auth/sign-up/email');
    await submit.click();
    try {
        expect((await signup).postDataJSON().email).toBe('verify@example.com');
        await expect(page.getByPlaceholder('you@company.com')).toBeDisabled();
    } finally {
        completeSignup();
    }
    await expect(page.getByText(/if verify@example.com is eligible for signup/i)).toBeVisible();
    const resend = page.waitForRequest('**/api/auth/send-verification-email');
    await page.getByRole('button', { name: 'Resend verification email' }).click();
    expect((await resend).postDataJSON()).toEqual({ email: 'verify@example.com', callbackURL: '/login?redirect=%2Fupload' });
    await expect(page.getByRole('status')).toContainText('check your inbox');
    await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '/login?redirect=%2Fupload');
    expect(new URL(page.url()).pathname).toBe('/signup');
    await page.getByRole('button', { name: 'Use a different email' }).click();
    await expect(page.getByPlaceholder('you@company.com')).toBeEnabled();
    await expect(page.getByPlaceholder('Repeat your password')).toHaveValue('');
});

for (const expired of [true, false]) {
    test(`${expired ? 'expired verification link' : 'unverified sign-in'} can request a new email without losing the destination`, async ({ page }) => {
        await page.setViewportSize({ width: expired ? 360 : 1280, height: 840 });
        await page.route('**/api/auth/get-session*', route => route.fulfill({ json: null }));
        await page.route('**/api/auth/capabilities', route => route.fulfill({ json: {
            googleEnabled: true, emailVerificationRequired: true, passwordResetEnabled: true,
        } }));
        await page.route('**/api/auth/sign-in/email', route => route.fulfill({ status: 403, json: {
            code: 'EMAIL_NOT_VERIFIED', message: 'Email not verified',
        } }));
        const requests: unknown[] = [];
        await page.route('**/api/auth/send-verification-email', route => {
            requests.push(route.request().postDataJSON());
            return requests.length === 1 ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { status: true } });
        });
        await page.goto('/login?redirect=%2Fcontacts' + (expired ? '&error=TOKEN_EXPIRED' : ''));
        const resend = page.getByRole('button', { name: 'Resend verification email' });
        if (expired) {
            await expect(page.getByText(/verification link has expired/i)).toBeVisible();
            await expect(resend).toBeDisabled();
        } else {
            await expect(resend).toHaveCount(0);
        }
        await page.getByPlaceholder('you@company.com').fill('verify@example.com');
        if (!expired) {
            await page.getByPlaceholder('Enter your password').fill('FixturePassword123!');
            await page.getByRole('button', { name: /^Sign In$/i }).click();
        }
        await resend.click();
        await expect(page.getByText(/Could not request a new link/)).toBeVisible();
        await resend.click();
        await expect(page.getByRole('status')).toContainText('check your inbox');
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual({ email: 'verify@example.com', callbackURL: '/login?redirect=%2Fcontacts' });
        await expect(page.getByRole('main')).toHaveCount(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
}

test('password recovery keeps the submitted address during a slow request and allows a retry', async ({ page }) => {
    await page.route('**/api/auth/get-session*', route => route.fulfill({ json: null }));
    await page.route('**/api/auth/capabilities', route => route.fulfill({ json: {
        googleEnabled: false, emailVerificationRequired: true, passwordResetEnabled: true,
    } }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    await page.route('**/api/auth/request-password-reset', async route => {
        await pending;
        return route.fulfill({ json: { status: true } });
    });
    await page.goto('/forgot-password?redirect=%2Fcontacts');
    const field = page.getByPlaceholder('you@company.com');
    await field.fill('recovery@example.invalid');
    const reset = page.waitForRequest('**/api/auth/request-password-reset');
    await page.getByRole('button', { name: 'Send Reset Link' }).click();
    try {
        expect((await reset).postDataJSON()).toEqual({ email: 'recovery@example.invalid', redirectTo: '/reset-password?redirect=%2Fcontacts' });
        await expect(field).toBeDisabled();
    } finally {
        finish();
    }
    await expect(page.getByText('recovery@example.invalid', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue('recovery@example.invalid');
});

test('testing configuration presents recovery as unavailable', async ({ page }) => {
    await page.route('**/api/auth/get-session*', route => route.fulfill({ json: null }));
    await page.route('**/api/auth/capabilities', route => route.fulfill({ json: {
        googleEnabled: false, emailVerificationRequired: false, passwordResetEnabled: false,
    } }));
    await page.goto('/forgot-password?redirect=%2Fcontacts');
    await expect(page.getByText(/Password recovery is unavailable/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to sign in', exact: true })).toHaveAttribute('href', '/login?redirect=%2Fcontacts');
});
