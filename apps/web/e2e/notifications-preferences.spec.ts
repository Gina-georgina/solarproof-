import { test, expect } from '@playwright/test';

const SETTINGS_PATH = '/settings';
const PREFERENCES_API = '/api/notifications/preferences';

test.describe('Notification preferences settings page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(SETTINGS_PATH);
  });

  test('enables email notification, saves a valid address, and shows a toast', async ({ page }) => {
    const emailToggle = page.getByRole('checkbox', { name: /email/i });
    await expect(emailToggle).toBeVisible();
    await emailToggle.check();

    const emailInput = page.getByLabel(/email address/i);
    await expect(emailInput).toBeVisible();
    await emailInput.fill('user@example.com');

    const saveButton = page.getByRole('button', { name: /save/i });
    await saveButton.click();

    await expect(page.getByRole('status')).toContainText(/saved|updated|success/i);
  });

  test('enables webhook notification and saves a valid URL', async ({ page }) => {
    const webhookToggle = page.getByRole('checkbox', { name: /webhook/i });
    await expect(webhookToggle).toBeVisible();
    await webhookToggle.check();

    const webhookInput = page.getByLabel(/webhook url/i);
    await expect(webhookInput).toBeVisible();
    await webhookInput.fill('https://hooks.example.com/notifications');

    const saveButton = page.getByRole('button', { name: /save/i });
    await saveButton.click();

    await expect(page.getByRole('status')).toContainText(/saved|updated|success/i);
  });

  test('shows validation errors when required fields are empty', async ({ page }) => {
    const emailToggle = page.getByRole('checkbox', { name: /email/i });
    await emailToggle.check();

    const emailInput = page.getByLabel(/email address/i);
    await emailInput.fill('');

    const webhookToggle = page.getByRole('checkbox', { name: /webhook/i });
    await webhookToggle.check();

    const webhookInput = page.getByLabel(/webhook url/i);
    await webhookInput.fill('');

    const saveButton = page.getByRole('button', { name: /save/i });
    await saveButton.click();

    await expect(page.getByText(/email.*required|enter.*email/i)).toBeVisible();
    await expect(page.getByText(/webhook.*required|enter.*webhook/i)).toBeVisible();
  });

  test('persists preferences after a page refresh', async ({ page }) => {
    const emailToggle = page.getByRole('checkbox', { name: /email/i });
    await emailToggle.check();

    const emailInput = page.getByLabel(/email address/i);
    await emailInput.fill('persist@example.com');

    const saveButton = page.getByRole('button', { name: /save/i });
    await saveButton.click();

    await expect(page.getByRole('status')).toContainText(/saved|updated|success/i);

    await page.reload();

    await expect(page.getByRole('checkbox', { name: /email/i })).toBeChecked();
    await expect(page.getByLabel(/email address/i)).toHaveValue('persist@example.com');
  });
});