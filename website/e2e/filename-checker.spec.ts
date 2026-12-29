import { test, expect } from './fixtures';

test('filename preview works with the keyboard without sending or storing the filename', async ({ page }) => {
    await page.goto('/phone-compatibility#check-filename');
    const checker = page.locator('#check-filename');
    const input = checker.getByRole('textbox', { name: 'Recording filename' });
    const result = checker.getByRole('status');
    await expect(input).toHaveValue('Call Maya_261228_103000.m4a');
    await expect(result).toContainText('28 Dec 2026');
    await page.evaluate(() => document.fonts.ready);
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    await checker.getByRole('button', { name: 'Alex' }).press('Enter');
    await expect(result).toContainText('7 Nov 2025');
    await checker.getByRole('button', { name: 'Renamed' }).press('Space');
    await expect(result).toContainText('Unknown caller');
    await expect(result).toContainText('Upload time');
    await checker.getByRole('button', { name: 'AMR' }).click();
    await expect(result).toContainText('Unsupported extension');
    await expect(result.locator('dl')).toBeHidden();

    await input.fill('Call Fictional<img src=x>_261228_103000.m4a');
    await input.press('Enter');
    await expect(result).toContainText('Fictional<img src=x>');
    await expect(result.locator('img')).toHaveCount(0);
    await expect(page).toHaveURL(/\/phone-compatibility#check-filename$/);
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]));
    expect(stored).not.toContain('Fictional');
    await checker.getByRole('button', { name: 'Clear filename' }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await expect(result).not.toContainText('Fictional');
    expect(requests).toEqual([]);
});

test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false });
    test('the Samsung guide still shows the original filename, caller and date', async ({ page }) => {
        await page.goto('/samsung-call-recording-organizer');
        const checker = page.locator('#check-filename');
        await expect(checker.locator('code')).toHaveText('Call Maya_261228_103000.m4a');
        await expect(checker.getByRole('status')).toContainText('28 Dec 2026');
        await expect(checker.getByRole('textbox')).toHaveCount(0);
    });
});
