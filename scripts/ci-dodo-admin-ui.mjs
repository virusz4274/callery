import { expect } from '@playwright/test';

/** The real admin Server Action verifies the product before publishing an offer. */
export async function assertDodoAdminCatalogUi(page, draft, assertUnpublished) {
  await expect(page.getByRole('heading', { name: 'Pricing plans', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dodo test catalog', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Offer terms and product bindings', exact: true });
  const form = page.locator('form').filter({ has: input });
  const catalog = form.locator('..');
  const reviewed = form.getByRole('checkbox', { name: 'I reviewed the offer amounts, allowances, usage rates and product bindings.', exact: true });
  const publish = form.getByRole('button', { name: 'Verify and publish test catalog', exact: true });
  await expect(publish).toBeDisabled();

  const mismatched = structuredClone(draft);
  mismatched.offers[0].amountMinor += 100;
  await input.fill(JSON.stringify(mismatched, null, 2));
  await reviewed.check();
  await publish.click();
  // Production Server Actions can redact the server's validation message.
  await expect(catalog.getByRole('alert')).toBeVisible();
  await assertUnpublished();

  await input.fill(JSON.stringify(draft, null, 2));
  await expect(reviewed).not.toBeChecked();
  await expect(publish).toBeDisabled();
  await reviewed.check();
  await publish.click();
  await expect(catalog.getByRole('status')).toHaveText('Catalog published.');
  await expect(reviewed).not.toBeChecked();

  await page.reload();
  const summary = catalog.getByRole('listitem').filter({ hasText: 'Standard' });
  await expect(summary).toContainText('$10.00 per month');
  await expect(summary).toContainText('2 GiB and 60 weighted minutes');
  await expect(summary).toContainText('0.25 per weighted 15 seconds');
  await expect(summary).toContainText('0.02 per milliGiB');
}
