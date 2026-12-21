import { expect, test } from '@playwright/test';
import { mockAdmin } from './fixtures/admin';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);
const detail = { id: '000000000000000000000002', name: 'Synthetic Support User', email: 'user@example.test',
    subject: 'Synthetic delivery question', message: '<script>literal synthetic support text</script>',
    createdAt: '2030-01-01T00:00:00Z', status: 'needs_review', label: 'Needs review', attempts: 1, nextAttemptAt: null,
    generation: '07826f60-3724-4cae-aacd-92067a33d58a', recipient: 'inbox@example.test',
    retryRecipient: 'current-inbox@example.test', reason: 'The previous email may have been delivered.', canRetry: true, duplicateWarning: true };

for (const width of [375, 1280]) {
    test(`support delivery review and retry stay readable at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        let fail = true;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const fixture = await mockAdmin(page, '/admin/support', async name => {
            if (name === 'getSupportMessageDetail') return detail;
            if (name === 'retrySupportMessage') {
                if (fail) return { success: false, error: 'Synthetic mail configuration issue. Check settings and retry.' };
                await gate; return { success: true };
            }
        });
        await page.getByRole('button', { name: 'Read request: Synthetic delivery question' }).click();
        const dialog = page.getByRole('dialog', { name: detail.subject });
        await expect(dialog.getByText(detail.message, { exact: true })).toBeVisible();
        await expect(dialog.getByText(`Previous recipient: ${detail.recipient}`, { exact: true })).toBeVisible();
        await expect(dialog.getByText(`Queue an email to ${detail.retryRecipient}.`, { exact: true })).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Queue email delivery' })).toBeDisabled();
        await dialog.getByRole('checkbox', { name: /A previous email may already have been delivered/ }).check();
        await dialog.getByRole('button', { name: 'Queue email delivery' }).click();
        await expect(dialog.getByRole('alert')).toContainText('Synthetic mail configuration issue');
        fail = false;
        await dialog.getByRole('button', { name: 'Queue email delivery' }).click();
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeDisabled();
        await page.screenshot({ path: testInfo.outputPath(`support-review-${width}.png`), fullPage: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        release();
        await expect(dialog).toHaveCount(0);
        await expect(page.getByRole('status').filter({ hasText: 'Email delivery queued.' })).toBeVisible();
        const retries = fixture.calls.filter(call => call.name === 'retrySupportMessage');
        expect(retries).toHaveLength(2);
        for (const retry of retries) expect(retry.args[0]).toEqual({
            id: detail.id, generation: detail.generation, recipient: detail.retryRecipient, acknowledgeDuplicate: true,
        });
        expect(fixture.unexpected).toEqual([]);
    });
}

test('support inbox distinguishes load failures and empty results', async ({ page }) => {
    await mockAdmin(page, '/admin/support?fail=1');
    await expect(page.getByText('Could not load support requests', { exact: true })).toBeVisible();
    await expect(page.getByText('No support requests match this filter.', { exact: true })).toHaveCount(0);
    await page.goto('/admin/support?empty=1');
    await expect(page.getByText('No support requests match this filter.', { exact: true })).toBeVisible();
});
