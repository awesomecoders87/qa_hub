// Hand-written test (pre-existing). It targets an old button label.
import { test, expect } from '@playwright/test';

test('[CART-4] invalid code shows an error', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add Coffee Mug' }).click();
  await page.getByLabel('Discount code').fill('BOGUS');
  await page.getByRole('button', { name: 'Apply coupon' }).click();
  await expect(page.getByRole('alert')).toHaveText('Invalid discount code');
  await expect(page.getByTestId('discount')).toHaveText('$0.00');
});
