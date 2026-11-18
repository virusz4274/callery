import { test, expect } from './fixtures';

test('representative pages render their content and local resources without errors', async ({ page, staticOrigin }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('requestfailed', request => errors.push(`Failed resource: ${request.url()}`));
    page.on('response', response => { if (response.status() >= 400) errors.push(`Resource ${response.status()}: ${response.url()}`); });
    for (const route of ['/', '/search-call-recordings', '/phone-compatibility', '/guides/enable-call-recording-xiaomi-hyperos', '/docs/setup-guide']) {
        const response = await page.goto(route);
        expect(response?.status()).toBe(200);
        await expect(page.getByRole('main')).toBeVisible();
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${route} must fit the viewport`).toBe(true);
        await page.locator('img').evaluateAll(images => images.forEach(image => { if (image instanceof HTMLImageElement) image.loading = 'eager'; }));
        await expect.poll(() => page.locator('img').evaluateAll(images => images.every(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)), { message: `${route} images must load` }).toBe(true);
    }
    expect(errors).toEqual([]);
    const missing = await page.request.get(`${staticOrigin}/missing-static-page`);
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toContain('That page isn’t here.');
});

test('mobile menu supports keyboard access, scrolling, navigation, and Escape', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'desktop', 'Desktop has direct navigation.');
    await page.goto('/');
    const menu = page.locator('.mobile-navigation');
    const toggle = menu.locator('summary');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveAttribute('open', '');
    const links = page.getByRole('navigation', { name: 'Mobile navigation', exact: true });
    await expect(links.getByRole('link', { name: /Search/ })).toBeVisible();
    const lastLink = links.getByRole('link', { name: 'Self-hosting', exact: true });
    await lastLink.focus();
    await lastLink.scrollIntoViewIfNeeded();
    await expect(lastLink).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveAttribute('open');
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Enter');
    await lastLink.click();
    await expect(page).toHaveURL(/\/self-host$/);
});

test('guide contents links and editable AI instruction copying work', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/guides/enable-call-recording-xiaomi-hyperos');
    const contents = page.locator('.guide-toc');
    await contents.locator('summary').click();
    const link = contents.getByRole('navigation', { name: 'On this page' }).getByRole('link').first();
    const fragment = await link.getAttribute('href');
    expect(fragment).toMatch(/^#.+/);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${fragment}$`));
    await expect(page.locator(fragment!)).toBeInViewport();

    const assistant = page.getByRole('complementary', { name: 'Read with an AI assistant' });
    await assistant.locator('summary').click();
    const prompt = assistant.locator('textarea');
    const original = await prompt.inputValue();
    await prompt.fill(`${original}\nMy test phone: Synthetic fixture`);
    await assistant.getByRole('button', { name: 'Copy AI instructions', exact: true }).click();
    await expect(assistant.getByRole('status')).toContainText('Copied.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('My test phone: Synthetic fixture');

    await page.evaluate(() => { Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async () => { throw new Error('Clipboard unavailable'); } }); });
    await assistant.locator('summary').click();
    await assistant.getByRole('button', { name: 'Copy AI instructions', exact: true }).click();
    await expect(assistant.getByRole('status')).toContainText('Copy the selected instructions');
    await expect(prompt).toBeFocused();
    expect(await prompt.evaluate(input => input instanceof HTMLTextAreaElement && input.selectionStart === 0 && input.selectionEnd === input.value.length)).toBe(true);
});
