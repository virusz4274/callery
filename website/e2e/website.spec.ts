import { test, expect } from './fixtures';

test('representative pages render their content and local resources without errors', async ({ page, staticOrigin }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('requestfailed', request => errors.push(`Failed resource: ${request.url()}`));
    page.on('response', response => { if (response.status() >= 400) errors.push(`Resource ${response.status()}: ${response.url()}`); });
    const routes = [
        '/', '/pricing', '/search-call-recordings', '/samsung-call-recording-organizer',
        '/call-recording', '/phone-compatibility', '/guides', '/guides/enable-call-recording-xiaomi-hyperos',
        '/docs', '/docs/setup-guide', '/developers', '/self-host', '/support', '/privacy-policy',
    ];
    for (const route of routes) {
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

test('launch pricing previews the three plans and its FAQ works with the keyboard', async ({ page }) => {
    await page.goto('/pricing');
    await expect(page.getByText('Planned launch pricing', { exact: true })).toBeVisible();
    const plans = page.locator('.plan-grid article');
    await expect(plans).toHaveCount(3);
    for (const { name, price } of [
        { name: 'Standard', price: '$10 per month' },
        { name: 'Pro', price: '$20 per month' },
        { name: 'Founder Lifetime Access', price: '$200 once + usage' },
    ]) {
        const heading = page.getByRole('heading', { name, exact: true });
        await expect(heading).toBeVisible();
        await expect(plans.filter({ has: heading })).toContainText(price);
    }
    await expect(page.locator('.trial-offer')).toHaveCount(0);
    await expect(page.locator('a[href^="https://app.getcallery.com/"]')).toHaveCount(0);

    const ratesLink = page.getByRole('link', { name: 'Compare transcription rates' });
    await ratesLink.press('Enter');
    await expect(page).toHaveURL(/#usage-rates$/);
    const rateTable = page.locator('#usage-rates').getByRole('table');
    await expect(rateTable).toBeVisible();
    for (const { provider, rates } of [
        { provider: 'Soniox 1×', rates: ['$0.05', '$0.04', '$0.035'] },
        { provider: 'ElevenLabs 2×', rates: ['$0.10', '$0.08', '$0.07'] },
        { provider: 'Gemini 3×', rates: ['$0.15', '$0.12', '$0.105'] },
    ]) {
        const header = page.getByRole('rowheader', { name: provider, exact: true });
        const row = rateTable.getByRole('row').filter({ has: header });
        await expect(row.getByRole('cell')).toHaveText(rates);
    }

    const question = page.locator('#pricing-faq details').first();
    const toggle = question.locator('summary');
    const answer = question.locator('summary + *');
    await toggle.focus();
    await expect(toggle).toBeFocused();
    await expect(answer).toBeHidden();
    await toggle.press('Enter');
    await expect(question).toHaveAttribute('open', '');
    await expect(answer).toBeVisible();
    await expect(toggle).toBeFocused();
    await toggle.press('Space');
    await expect(question).not.toHaveAttribute('open');
    await expect(answer).toBeHidden();
    await expect(toggle).toBeFocused();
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
    await toggle.click();
    await expect(menu).toHaveAttribute('open', '');
    await page.locator('.header-actions').getByText('Launching soon', { exact: true }).click();
    await expect(menu).not.toHaveAttribute('open');
    await toggle.press('Enter');
    await lastLink.focus();
    await page.keyboard.press('Tab');
    await expect(menu).not.toHaveAttribute('open');
    const firstContentLink = page.getByRole('main').getByRole('link', { name: 'Watch the demo', exact: true });
    await expect(firstContentLink).toBeFocused();
    await expect(firstContentLink).toBeInViewport();
    await toggle.press('Enter');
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
