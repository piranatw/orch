import { expect, test } from '@playwright/test';

test('shows the server resources and saves a changed limit', async ({ page }) => {
	await page.goto('/');
	await page.getByRole('button', { name: 'Server Resources' }).click();
	await expect(page.getByRole('heading', { name: 'Server Resources' })).toBeVisible();
	await expect(page.getByTestId('resource-status')).toBeVisible();

	await page.getByRole('button', { name: 'Change limits' }).click();
	await page.getByLabel('Per project').fill('2');
	await page.getByRole('button', { name: 'Save limits' }).click();
	await expect(page.getByRole('button', { name: 'Save limits' })).toBeHidden();
	await page.getByRole('button', { name: 'Change limits' }).click();
	await expect(page.getByLabel('Per project')).toHaveValue('2');

	// A limit that makes no sense is explained, and the form stays open.
	await page.getByLabel('Disk: no new agents below').fill('50');
	await page.getByRole('button', { name: 'Save limits' }).click();
	await expect(page.getByText('The critical disk level must be below the warning level')).toBeVisible();
	await page.getByRole('button', { name: 'Cancel' }).click();

	await page.getByRole('button', { name: 'Clean up now' }).click();
	await expect(page.getByTestId('storage')).toContainText('Checked Just now');
});
