import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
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
        '/use-cases/insurance-agents', '/use-cases/small-business',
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

test('recent and older excerpts play locally on demand and reset when switching calls', async ({ page, staticOrigin }) => {
    const requests: string[] = [];
    page.on('request', request => { if (request.resourceType() === 'media') requests.push(request.url()); });
    await page.goto('/');
    const sample = page.getByRole('combobox', { name: 'Choose a sample call' });
    const quote = page.getByRole('blockquote');
    const play = page.getByRole('button', { name: 'Play excerpt' });
    const audio = page.locator('.archive-demo audio');
    await expect(sample.locator('option:checked')).toHaveText('Yesterday');
    await expect(quote).toContainText('Friday at 10 am');
    await sample.selectOption({ label: 'Last year' });
    await expect(quote).toContainText('$480 for both rooms');
    expect(requests).toEqual([]);

    await play.press('Enter');
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Pause excerpt' }).press('Space');
    await expect(audio).toHaveJSProperty('paused', true);
    await play.click();
    await expect(audio).toHaveJSProperty('paused', false);
    await sample.selectOption({ label: 'Last week' });
    await expect(quote).toContainText('deadline');
    await expect(audio).toHaveJSProperty('paused', true);
    await expect(audio).toHaveJSProperty('currentTime', 0);
    await expect(play).toBeVisible();
    expect([...new Set(requests)]).toEqual([`${staticOrigin}/demo/alex.mp3`]);
});

test('the homepage leads to setup for the selected launch stage', async ({ page }) => {
    await page.goto('/');
    const main = page.getByRole('main');
    const signup = main.getByRole('link', { name: 'Create account', exact: true });
    const backup = main.getByRole('link', { name: 'Set up Android backup' });
    await expect(main.getByRole('link', { name: 'Check my phone' })).toHaveAttribute('href', '/phone-compatibility');
    if (await isOpenBuild()) {
        await expect(signup).toHaveAttribute('href', /^https?:\/\/[^/]+\/signup$/);
        if (page.viewportSize()!.height >= 700) await expect(signup).toBeInViewport();
        await backup.click();
        await expect(page).toHaveURL(/\/phone-compatibility#android-backup$/);
        await expect(page.getByRole('heading', { name: 'Back up new calls on Android' })).toBeInViewport();
        await expect(page.locator('#android-backup')).toContainText('Android may delay background uploads');
    } else {
        await expect(signup).toHaveCount(0);
        await expect(backup).toHaveCount(0);
    }
});

test('homepage sample search finds excerpts locally and recovers from an empty result', async ({ page }) => {
    await page.goto('/');
    const requests: string[] = [];
    page.on('request', request => {
        if (['document', 'fetch', 'xhr', 'media'].includes(request.resourceType())) requests.push(request.url());
    });
    const trigger = page.getByRole('button', { name: 'Try the demo' });
    const search = page.getByRole('searchbox', { name: 'Search three fictional calls' });
    const result = page.getByRole('status');
    await expect(search).toBeHidden();
    await trigger.press('Enter');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('delivery');
    await expect(result.locator('mark:visible')).toHaveText('delivery');
    await expect(result.getByRole('blockquote')).toContainText('Friday at 10 am');
    if (page.viewportSize()!.height >= 800) {
        await expect(page.getByRole('button', { name: 'Play excerpt' })).toBeInViewport({ ratio: 1 });
    }

    await page.getByRole('button', { name: 'price', exact: true }).press('Enter');
    await expect(search).toHaveValue('price');
    await expect(result.locator('mark:visible')).toHaveText('price');
    await expect(result.getByText('Alex', { exact: true })).toBeVisible();
    await search.fill("I'LL");
    await expect(result.locator('mark:visible')).toHaveText('I’ll');
    await search.fill('maya');
    await expect(result.locator('mark:visible')).toHaveText('Maya');

    await search.fill('for');
    const next = page.getByRole('button', { name: 'Next matching call' });
    await next.press('Space');
    await expect(result.getByText('Sam', { exact: true })).toBeVisible();
    await next.press('Enter');
    await expect(result.getByText('Alex', { exact: true })).toBeVisible();

    await search.fill('<missing>');
    await search.press('Enter');
    await expect(result.getByText(/No match/)).toBeVisible();
    await expect(next).toBeHidden();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(result.getByText(/No match/)).toBeHidden();
    await expect(next).toBeVisible();
    await search.press('Escape');
    await expect(search).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.getByRole('button', { name: 'Close search' }).click();
    await expect(search).toBeHidden();
    expect(requests).toEqual([]);
});

test('a failed excerpt can be retried without losing the transcript', async ({ page }) => {
    await page.route('**/demo/maya.mp3', route => route.abort(), { times: 1 });
    await page.goto('/');
    const play = page.getByRole('button', { name: 'Play excerpt' });
    await play.click();
    await expect(page.getByRole('alert')).toContainText('try again');
    await expect(page.getByRole('blockquote')).toContainText('Friday at 10 am');
    await play.click();
    await expect(page.getByRole('alert')).toBeHidden();
    await expect.poll(() => page.locator('.archive-demo audio').evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
});

test('sample search stays in place as matches change', async ({ page }, testInfo) => {
    if (testInfo.project.name === 'tablet') await page.setViewportSize({ width: 768, height: 1024 });
    if (testInfo.project.name === 'mobile') await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
    if (testInfo.project.name === 'mobile') {
        await expect(page.getByRole('blockquote')).toBeInViewport({ ratio: 1 });
    }
    await page.getByRole('button', { name: 'Try the demo' }).click();
    const search = page.getByRole('searchbox');
    await search.scrollIntoViewIfNeeded();
    const box = await search.boundingBox();
    for (const query of ['no match', 'Monday', 'price']) {
        await search.fill(query);
        expect(await search.boundingBox()).toEqual(box);
    }
});

test('the header adapts to large text and links to the walkthrough', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
    const name = await page.getByRole('status').getByText('Maya').boundingBox();
    const date = await page.getByRole('combobox', { name: 'Choose a sample call' }).boundingBox();
    expect(date!.y + date!.height <= name!.y || date!.x >= name!.x + name!.width).toBe(true);
    const toggle = page.locator('.mobile-navigation summary');
    await toggle.press('Enter');
    await page.getByRole('link', { name: 'How it works', exact: true }).press('Enter');
    await expect(page).toHaveURL(/#how-it-works$/);
    await expect(page.getByRole('heading', { name: 'How Callery works' })).toBeInViewport();
});

test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false });

    test('the walkthrough and fictional excerpt remain usable', async ({ page }, testInfo) => {
        await page.goto('/');
        await expect(page.getByRole('searchbox')).toHaveCount(0);
        await expect(page.getByRole('link', { name: 'Watch the demo', exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Free to self-host today' })).toHaveAttribute('href', '/self-host');
        await expect(page.getByText('Fictional example')).toBeVisible();
        await expect(page.getByRole('blockquote')).toContainText('We moved the delivery');

        const tour = page.getByRole('region', { name: 'How Callery works' });
        const previews = tour.getByRole('link', { name: /Open full-size screenshot/ });
        if (testInfo.project.name === 'desktop') {
            const first = tour.getByRole('radio', { name: 'Upload the original files' });
            await expect(first).toBeChecked();
            await expect(previews).toHaveCount(1);
            await first.press('ArrowDown');
            await expect(previews).toHaveAccessibleName(/recording library/);
            await page.keyboard.press('ArrowDown');
            await expect(previews).toHaveAccessibleName(/timestamped demonstration transcript/);
        } else {
            await expect(tour.getByRole('radio')).toHaveCount(0);
            await expect(previews).toHaveCount(3);
        }
    });
});

// The build and browser suite can run in separate shells. Only open builds list pricing.
async function isOpenBuild() {
    const sitemap = await readFile(new URL('../dist/sitemap-0.xml', import.meta.url), 'utf8');
    return sitemap.includes('/pricing</loc>');
}

async function expectLaunchPreview(page: Page) {
    await expect(page.getByText('Planned launch pricing', { exact: true })).toBeVisible();
    const plans = page.locator('.plan-grid article');
    await expect(plans).toHaveCount(3);
    for (const { name, price, storage } of [
        { name: 'Standard', price: '$10 per month', storage: '20 GiB included' },
        { name: 'Pro', price: '$20 per month', storage: '50 GiB included' },
        { name: 'Founder Lifetime Access', price: '$200 once + usage' },
    ]) {
        const heading = page.getByRole('heading', { name, exact: true });
        await expect(heading).toBeVisible();
        const card = plans.filter({ has: heading });
        await expect(card).toContainText(price);
        const packs = card.locator('.plan-inclusions > div').filter({ hasText: 'Optional storage packs' });
        if (storage) {
            await expect(card).toContainText(storage);
            await expect(packs.locator('dd')).toHaveText([
                '+50 GiB for $3/month', '+100 GiB for $6/month', '+250 GiB for $15/month',
                '+500 GiB for $29/month', '+1 TiB for $58/month',
            ]);
        } else {
            await expect(packs).toHaveCount(0);
        }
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
        { provider: 'Gemini 2×', rates: ['$0.10', '$0.08', '$0.07'] },
    ]) {
        const header = page.getByRole('rowheader', { name: provider, exact: true });
        const row = rateTable.getByRole('row').filter({ has: header });
        await expect(row.getByRole('cell')).toHaveText(rates);
    }
}

test('pricing matches the launch stage and its FAQ works with the keyboard', async ({ page }) => {
    await page.goto('/pricing');
    if (await isOpenBuild()) {
        await expect(page.getByText('Planned launch pricing', { exact: true })).toHaveCount(0);
        const plans = page.getByRole('region', { name: 'Callery plans' });
        await expect(plans.getByRole('heading').first()).toBeVisible();
        await expect(page.getByRole('link', { name: 'View plans in Callery' }))
            .toHaveAttribute('href', /^https?:\/\/[^/]+\/pricing$/);
        const rates = page.locator('#usage-rates');
        if (await rates.count()) {
            await page.getByRole('link', { name: 'Compare transcription rates' }).press('Enter');
            await expect(page).toHaveURL(/#usage-rates$/);
            await rates.locator('summary').first().press('Enter');
            await expect(rates.getByRole('table')).toBeVisible();
        }
    } else {
        await expectLaunchPreview(page);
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
    const open = await isOpenBuild();
    const menu = page.locator('.mobile-navigation');
    const toggle = menu.locator('summary');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveAttribute('open', '');
    const links = page.getByRole('navigation', { name: 'Mobile navigation', exact: true });
    await expect(links.getByRole('link', { name: /Search/ })).toBeVisible();
    const selfHosting = links.getByRole('link', { name: 'Self-hosting', exact: true });
    const lastLink = open ? links.getByRole('link', { name: 'Log in', exact: true }) : selfHosting;
    if (open) await expect(lastLink).toHaveAttribute('href', /^https?:\/\/[^/]+\/login$/);
    await lastLink.focus();
    await lastLink.scrollIntoViewIfNeeded();
    await expect(lastLink).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveAttribute('open');
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect(menu).toHaveAttribute('open', '');
    if (open) {
        await expect(page.locator('.header-actions').getByRole('link', { name: 'Get started' }))
            .toHaveAttribute('href', /^https?:\/\/[^/]+\/signup$/);
        // Click outside the menu without following the external signup link.
        await page.locator('.site-header').click({ position: { x: 5, y: 5 } });
    } else {
        await page.locator('.header-actions').getByText('Launching soon', { exact: true }).click();
    }
    await expect(menu).not.toHaveAttribute('open');
    await toggle.press('Enter');
    await lastLink.focus();
    await page.keyboard.press('Tab');
    await expect(menu).not.toHaveAttribute('open');
    const firstAction = page.getByRole('main').getByRole(open ? 'link' : 'button', { name: open ? 'Create account' : 'Try the demo', exact: true });
    await expect(firstAction).toBeFocused();
    await expect(firstAction).toBeInViewport();
    await toggle.press('Enter');
    await selfHosting.click();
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
    await expect(prompt).toHaveValue(/Do not instruct me to root/);
    const original = await prompt.inputValue();
    expect(original).toContain('/guides/enable-call-recording-xiaomi-hyperos');
    expect(original).toMatch(/Do not download, sideload, or install external APKs/);
    expect(original).toMatch(/install-existing fails.*stop/);
    expect(original).toMatch(/does not need unrestricted write access/);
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

test('desktop keyboard navigation reaches examples, guides and search', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'Compact navigation has its own keyboard check.');
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Main navigation', exact: true });
    const cases = nav.locator('summary').filter({ hasText: 'Use cases' });
    await cases.press('Enter');
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('link', { name: 'Search call recordings' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(cases).toBeFocused();
    await expect(nav.getByRole('link', { name: 'Search call recordings' })).toBeHidden();
    await nav.locator('summary').filter({ hasText: 'Guides' }).click();
    await nav.getByRole('link', { name: 'Import guides' }).click();
    await expect(page).toHaveURL(/\/guides$/);
    await page.goto('/search-call-recordings');
    await page.getByRole('link', { name: 'Search a sample call' }).click();
    await expect(page.getByRole('searchbox')).toBeFocused();
});
