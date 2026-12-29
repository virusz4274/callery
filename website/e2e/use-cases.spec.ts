import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures';

const agency = '/use-cases/insurance-agents';
const business = '/use-cases/small-business';

test('filter client calls and replay the corrected renewal date', async ({ page, staticOrigin }) => {
    const media: string[] = [];
    page.on('request', request => { if (request.resourceType() === 'media') media.push(request.url()); });
    await page.goto(agency);
    const demo = page.locator('#sample');
    const status = demo.getByRole('status');
    await expect(status).toHaveText('1 of 3 sample calls');
    await demo.locator('summary').press('Enter');
    await demo.getByLabel('Month').selectOption('May');
    await expect(status).toHaveText('1 of 2 sample calls');
    const choice = demo.getByRole('checkbox', { name: 'Nina · 8 May' });
    await choice.press('Space');
    await expect(status).toContainText('No match');
    await choice.press('Space');
    await demo.getByLabel('Caller').selectOption('Eli');
    await expect(demo.getByText('No calls in this month. Try all months.')).toBeVisible();
    await demo.getByLabel('Caller').selectOption('Nina');
    await demo.locator('summary').press('Enter');
    await demo.getByRole('button', { name: 'email' }).press('Enter');
    await expect(demo.getByRole('blockquote')).toContainText('calendar');
    await demo.getByRole('button', { name: 'renewal' }).press('Enter');
    await expect(demo.locator('mark:visible')).toHaveText('renewal');
    await expect(demo.getByRole('blockquote')).toContainText('May fifteenth instead');
    expect(media).toEqual([]);
    await demo.getByRole('button', { name: 'Play excerpt' }).press('Enter');
    const audio = demo.locator('audio');
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
    await demo.getByRole('searchbox').fill('no such phrase');
    await expect(audio).toHaveJSProperty('paused', true);
    await expect(status).toContainText('No match');
    expect([...new Set(media)]).toEqual([`${staticOrigin}/demo/renewal.mp3`]);
});

test('compare the scheduling call with the quote, then hear the changed delivery time', async ({ page }) => {
    await page.goto(business);
    const demo = page.locator('#sample');
    await demo.getByRole('button', { name: 'Alex' }).press('Enter');
    const results = demo.getByRole('blockquote');
    await expect(results).toHaveCount(2);
    await expect(results.first()).toContainText('Thursday');
    await demo.getByRole('searchbox').fill('7 November');
    await expect(results).toContainText('paint and supplies');
    await demo.getByRole('button', { name: 'price' }).click();
    await expect(demo.locator('mark:visible')).toHaveText('price');
    await demo.getByRole('button', { name: 'Play excerpt' }).click();
    await expect(demo.locator('audio[src$="/demo/alex.mp3"]')).toHaveJSProperty('paused', false);
    await demo.getByRole('button', { name: 'delivery' }).click();
    await expect(results).toContainText('Friday at 10 am');
    await demo.getByRole('button', { name: 'Play excerpt' }).press('Space');
    await expect(demo.locator('audio[src$="/demo/maya.mp3"]')).toHaveJSProperty('paused', false);
});

test.describe('readable and playable without scripts', () => {
    test.use({ javaScriptEnabled: false });
    test('the first answer, relevant next step and native controls remain available', async ({ page }) => {
        const open = (await readFile(new URL('../dist/sitemap-0.xml', import.meta.url), 'utf8')).includes('/pricing</loc>');
        for (const [url, answer, source] of [
            [agency, 'May fifteenth', '/demo/renewal.mp3'],
            [business, '$480 for both rooms', '/demo/alex.mp3'],
        ]) {
            await page.goto(url);
            const main = page.getByRole('main');
            await expect(main.getByRole('blockquote')).toContainText(answer);
            await expect(main.locator('audio[controls]:visible')).toHaveAttribute('src', source);
            await expect(main.getByRole('searchbox')).toHaveCount(0);
            await expect(main.getByRole('link', { name: 'Create account' })).toHaveCount(open ? 1 : 0);
            await expect(main.getByRole('link', { name: 'Watch the demo' })).toHaveCount(open ? 0 : 1);
            await expect(main.getByRole('link', { name: 'Check my phone' })).toHaveAttribute('href', '/phone-compatibility');
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        }
    });
});
