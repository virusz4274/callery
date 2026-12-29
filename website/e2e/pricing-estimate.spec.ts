import { test, expect } from './fixtures';

test('estimate works by keyboard and separates monthly usage from access', async ({ page }) => {
    await page.goto('/pricing#estimate');
    const calculator = page.locator('#estimate');
    await expect(calculator).toBeVisible();
    if (!(await calculator.getAttribute('data-plans'))) {
        await expect(calculator).toContainText('published USD usage rates');
        return;
    }

    const result = calculator.getByRole('status');
    const provider = calculator.getByLabel('Provider');
    const minutes = calculator.getByLabel('Minutes to transcribe');
    const storage = calculator.getByLabel('Storage kept');
    const plan = calculator.getByRole('combobox', { name: 'Plan', exact: true });

    await calculator.getByRole('button', { name: 'Audio only' }).press('Enter');
    await expect(minutes).toHaveValue('0');
    await expect(provider).toBeDisabled();
    await expect(result).toContainText('No transcription this month');
    await calculator.getByRole('button', { name: 'Occasional' }).press('Space');
    await expect(minutes).toHaveValue('120');
    await expect(provider).toBeEnabled();
    await minutes.fill('');
    await expect(result).toContainText('Enter zero or more');
    await expect(result.locator('.total')).toBeHidden();

    await calculator.getByRole('button', { name: 'Backlog' }).click();
    await expect(minutes).toHaveValue('900');
    await expect(storage).toHaveValue('100');

    if (await calculator.getByRole('heading', { name: 'Sample launch estimate in USD' }).count()) {
        await expect(result).toContainText('$35.00');
        await expect(result).toContainText('50 GiB storage pack');
        await provider.selectOption('gemini');
        await expect(result).toContainText('$71.00');
        await plan.selectOption('lifetime');
        await expect(result).toContainText('$200.00 once');
        await expect(result).toContainText('$68.00');
        await storage.fill('681');
        await expect(result).toContainText('680 GiB');
        await expect(result.locator('.total')).toBeHidden();
    }
    await calculator.locator('summary').press('Enter');
    await expect(calculator.locator('details')).toHaveAttribute('open', '');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
