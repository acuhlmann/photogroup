const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { createRoom, dismissDialogs } = require('../helpers/test-helpers');

const photo = index => ({
  name: `photo-${index}.jpg`,
  mimeType: 'image/jpeg',
  buffer: Buffer.concat([fs.readFileSync(path.join(__dirname, '../fixtures/test-image.jpg')), Buffer.alloc(1024, index)]),
});

const rows = page => page.locator('[data-testid="photo-row"]');

// Anyone in the room removes some photos with the selection bar; only the
// person who started the room sees "Remove all photos" in the room menu.
test('remove selected photos, then all photos as the person who started the room', async ({ browser }) => {
  test.setTimeout(120000);
  const starterContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const starter = await starterContext.newPage();
  const guest = await guestContext.newPage();
  try {
    const roomUrl = await createRoom(starter);
    await guest.goto(roomUrl, { waitUntil: 'domcontentloaded' });
    await guest.waitForTimeout(2000);
    await starter.locator('input#contained-button-file').first().setInputFiles([photo(1), photo(2), photo(3), photo(4)]);
    await expect(rows(guest)).toHaveCount(4, { timeout: 60000 });
    await expect(rows(starter)).toHaveCount(4, { timeout: 30000 });
    await dismissDialogs(guest);

    // The guest removes two, after one question.
    await guest.getByRole('checkbox', { name: 'Select photo-1.jpg' }).check();
    await guest.getByRole('checkbox', { name: 'Select photo-2.jpg' }).check();
    const bar = guest.getByTestId('selection-bar');
    await bar.getByRole('button', { name: 'Remove 2' }).click();
    const ask = guest.getByRole('dialog', { name: 'Remove 2 photos?' });
    await expect(ask).toContainText('for all people in it');
    await ask.getByRole('button', { name: 'Remove 2' }).click();
    await expect(bar).toHaveCount(0);
    await expect(rows(guest)).toHaveCount(2, { timeout: 15000 });
    await expect(rows(starter)).toHaveCount(2, { timeout: 15000 });

    // The guest did not start the room.
    await guest.getByRole('button', { name: /Room menu/ }).click();
    await expect(guest.getByRole('menuitem', { name: /Privacy/ })).toBeVisible();
    await expect(guest.getByRole('menuitem', { name: /Remove all photos/ })).toHaveCount(0);
    await guest.keyboard.press('Escape');

    // The starter did.
    await dismissDialogs(starter);
    await starter.getByRole('button', { name: /Room menu/ }).click();
    await starter.getByRole('menuitem', { name: /Remove all photos/ }).click();
    const all = starter.getByRole('dialog', { name: 'Remove all photos?' });
    await expect(all).toContainText('All 2 photos go out of the room');
    await all.getByRole('button', { name: 'Remove all' }).click();
    await expect(rows(starter)).toHaveCount(0, { timeout: 15000 });
    await expect(guest.getByText('removed all photos from the room.')).toBeVisible({ timeout: 15000 });
    await expect(rows(guest)).toHaveCount(0, { timeout: 15000 });

    // The starter is still the starter after a reload.
    await starter.reload({ waitUntil: 'domcontentloaded' });
    await starter.waitForTimeout(2000);
    await dismissDialogs(starter);
    await starter.getByRole('button', { name: /Room menu/ }).click();
    await expect(starter.getByRole('menuitem', { name: /Remove all photos/ })).toBeVisible();
  } finally {
    await starterContext.close();
    await guestContext.close();
  }
});
