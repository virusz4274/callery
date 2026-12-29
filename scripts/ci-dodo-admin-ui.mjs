import { expect } from '@playwright/test';
import { formatBytes } from '../src/components/settings/billing/format.ts';

/** The real admin Server Action verifies the product before publishing an offer. */
export async function assertDodoAdminCatalogUi(page, draft, assertUnpublished) {
  await expect(page.getByRole('heading', { name: 'Plans and offers', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dodo test catalog', exact: true })).toBeVisible();
  await page.getByText('Advanced catalog settings', { exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Offer terms, product bindings, and storage packs', exact: true });
  // The advanced editor is hidden again after reload, so locate its form by the persisted DOM id.
  const form = page.locator('form').filter({ has: page.locator('#local-offers') });
  const catalog = form.locator('..');
  const reviewed = form.getByRole('checkbox', { name: 'I reviewed the offer amounts, allowances, usage rates, product bindings, and storage pack terms.', exact: true });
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

  // Retain the acceptance allowances and storage pack, but bind every product through discovery.
  const unbound = structuredClone(draft);
  for (const binding of unbound.bindings) binding.productId = '';
  unbound.offers.find(offer => offer.key === 'lifetime').lifetimeUsageProductId = '';
  await input.fill(JSON.stringify(unbound, null, 2));
  await expect(reviewed).toBeDisabled();
  await form.getByRole('button', { name: 'Load Dodo products', exact: true }).click();
  const labels = { standard: 'Standard', pro: 'Pro', lifetime: 'Founder access' };
  for (const { key, productId } of draft.bindings) {
    await form.getByLabel(labels[key] + ' product', { exact: true }).selectOption(productId);
  }
  await expect(reviewed).toBeDisabled();
  const founder = draft.offers.find(offer => offer.key === 'lifetime');
  await form.getByLabel('Founder usage product', { exact: true }).selectOption(founder.lifetimeUsageProductId);
  expect(JSON.parse(await input.inputValue())).toEqual(draft);
  await expect(reviewed).not.toBeChecked();
  await expect(publish).toBeDisabled();
  await reviewed.check();
  await publish.click();
  await expect(catalog.getByRole('status')).toHaveText('Catalog published.');
  await expect(reviewed).not.toBeChecked();

  await page.reload();
  if (draft.offers.some(offer => offer.interval === 'lifetime')) {
    await expect(page.getByText(/Current mode · Closed/)).toBeVisible();
    await page.getByRole('radio', { name: 'Public', exact: true }).check();
    await page.getByRole('button', { name: 'Save sales mode' }).click();
    await expect(page.getByText(/Current mode · Public/)).toBeVisible();
  }
  const summary = catalog.getByRole('listitem').filter({ hasText: 'Standard' });
  await expect(summary).toContainText('$10.00 per month');
  await expect(summary).toContainText('2 GiB and 60 weighted minutes');
  await expect(summary).toContainText('0.25 per weighted 15 seconds');
  await expect(summary).toContainText('0.02 per milliGiB');
  await expect(catalog.getByRole('listitem').filter({ hasText: 'Pro' })).toContainText('$20.00 per month');
  await expect(catalog.getByRole('listitem').filter({ hasText: founder.name })).toContainText('$200.00 once + usage');
  if (draft.storageAddons?.length) {
    await expect(catalog.getByRole('heading', { name: 'Published storage packs', exact: true })).toBeVisible();
    const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
    for (const pack of draft.storageAddons) {
      const listed = catalog.getByRole('listitem').filter({ hasText: pack.name });
      await expect(listed).toContainText(`${formatBytes(pack.storageBytes)} extra`);
      await expect(listed).toContainText(`${usd.format(pack.amountMinor / 100)} per month`);
    }
  }
}
