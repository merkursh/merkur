import type { Page } from '@playwright/test';
import { createAccount, expectLoggedIn, uniqueSuffix } from './fixtures/account';
import { linkOfflineDaemon } from './fixtures/daemon-process';

import { expect, test } from './fixtures/test';

/**
 * The keyboard layer, driven the only way it can honestly be checked: through
 * a real browser, against real focus.
 *
 * The unit tests cover the sequence machine in isolation. What they cannot see
 * is the part that actually breaks — whether a bare `j` reaches the handler,
 * whether the cursor is where the next binding thinks it is, and whether a
 * dialog takes the keys away while it is open.
 */

/**
 * Which screen is showing.
 *
 * Not visibility: every screen stays mounted behind `ViewLayer` and a hidden
 * one is only `opacity: 0` and `inert`, which Playwright still counts as
 * visible. `data-route` is the app's own answer to the question.
 */
async function expectRoute(page: Page, route: string): Promise<void> {
  await expect(page.locator('body')).toHaveAttribute('data-route', route);
}

async function expectSelectedTab(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
}

async function openPalette(page: Page) {
  await page.keyboard.down('MetaRight');
  await page.keyboard.press('k');
  await page.keyboard.up('MetaRight');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const query = palette.getByRole('combobox');
  await expect(palette.getByRole('option').first()).toBeVisible();
  return { palette, query };
}

test('drives the machine list, its actions, and the palette from the keyboard', async ({
  baseURL,
  page,
}) => {
  if (baseURL === undefined) throw new Error('baseURL is required for keyboard E2E tests');
  const password = 'Password123!';

  await page.goto('/');
  await createAccount(page, `e2e-keys-${uniqueSuffix()}`, password);
  await expectLoggedIn(page);
  await expect(page.locator('#device-list')).toBeVisible();

  const linked = await linkOfflineDaemon(page, baseURL, password);
  try {
    const row = page.getByTitle(`Start ${linked.daemonName}`);
    await expect(row).toBeVisible();

    // Linking left focus on the footer button the fixture used, and the list
    // declines to take the cursor away from a control the user is already on.
    // `g g` claims it explicitly.
    await page.keyboard.press('g');
    await page.keyboard.press('g');
    await expect(row).toBeFocused();

    // `j`/`k` wrap on a single-row list, which is the cheapest proof that the
    // walk ran at all rather than the press being swallowed.
    await page.keyboard.press('j');
    await expect(row).toBeFocused();
    await page.keyboard.press('k');
    await expect(row).toBeFocused();

    // With focus back at the document root, the list takes a cursor on its own
    // as the machines arrive, so every row binding below has something to act
    // on without the user first aiming at it.
    await page.reload();
    await expect(row).toBeFocused();

    // `?` renders from the live binding registry, so seeing a screen-specific
    // entry proves the device list's scope is the one being dispatched to.
    await page.keyboard.press('?');
    const help = page.getByRole('dialog', { name: 'Keyboard' });
    await expect(help).toBeVisible();
    await expect(help.getByText('Rename machine')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();

    // `r` acts on the row the cursor is on.
    await page.keyboard.press('r');
    const renameDialog = page.getByRole('dialog', { name: 'Rename machine' });
    await expect(renameDialog).toBeVisible();

    // The dialog owns the keyboard while it is open: `j` is a character in the
    // name field, not a cursor move behind it.
    const nameField = renameDialog.getByLabel('Machine name');
    await expect(nameField).toBeFocused();
    await nameField.fill('');
    await page.keyboard.type('jjkk');
    await expect(nameField).toHaveValue('jjkk');
    await page.keyboard.press('Escape');
    await expect(renameDialog).toBeHidden();

    // Chords: `g s` leaves for settings, `q` comes back.
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expectRoute(page, 'settings');
    await page.keyboard.press('q');
    await expectRoute(page, 'devices');

    // A dead prefix must not eat the key that killed it: the `g` before an
    // unbound key costs nothing, and `g s` still works after it.
    await page.keyboard.press('g');
    await page.keyboard.press('z');
    await expectRoute(page, 'devices');
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expectRoute(page, 'settings');

    // The four tabs are one screen: `l` and `3` move within it without
    // deepening the stack, so one Escape still leaves for the machine list.
    await expectSelectedTab(page, 'Terminal');
    await page.keyboard.press('l');
    await expectSelectedTab(page, 'Keyboard');
    await page.keyboard.press('3');
    await expectSelectedTab(page, 'Sessions');
    await expectRoute(page, 'settings');
    await page.keyboard.press('Escape');
    await expectRoute(page, 'devices');

    // The palette answers to the right ⌘ only. Held explicitly rather than via
    // a `Meta+k` press, because that would send the left one and prove nothing.
    await page.keyboard.down('MetaRight');
    await page.keyboard.press('k');
    await page.keyboard.up('MetaRight');
    const palette = page.getByRole('dialog');
    await expect(palette).toBeVisible();
    const query = palette.getByRole('combobox');
    await expect(query).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();

    // The left ⌘ is deliberately untouched, so the same letter does nothing.
    await page.keyboard.down('MetaLeft');
    await page.keyboard.press('k');
    await page.keyboard.up('MetaLeft');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Movement, driven the way a hand actually drives it: the ⌘ that summoned
    // the palette is still down when the first Ctrl+J follows. Excluding
    // `metaKey` here left the movement keys dead for exactly as long as that
    // key stayed pressed, which reads as them not working at all.
    await page.keyboard.down('MetaRight');
    await page.keyboard.press('k');
    await expect(query).toBeFocused();
    // Option ids follow the command, not its row, so the active descendant
    // changes when the result under the cursor does.
    const optionId = async (index: number): Promise<string> =>
      (await palette.locator(`[data-command-index="${index}"]`).getAttribute('id')) ?? '';
    await expect(query).toHaveAttribute('aria-activedescendant', await optionId(0));
    // The cursor has to be *visible*, not merely tracked. `bg-cursor` and
    // `bg-transparent` are both plain utilities in the same layer, so a row
    // carrying the pair had its highlight silently overridden by the reset —
    // `aria-activedescendant` moved and nothing on screen did.
    //
    // Both halves are asserted because a tint alone is 1.34:1 against the row's
    // own surface on this ramp: the accent ring is what actually reads as
    // "here", and the gradient only gives it an interior.
    const cursorStyle = await palette.locator('[data-command-index="0"]').evaluate((el) => {
      const style = getComputedStyle(el);
      return { image: style.backgroundImage, shadow: style.boxShadow };
    });
    expect(cursorStyle.image).toContain('linear-gradient');
    expect(cursorStyle.shadow).toContain('inset');
    await page.keyboard.down('Control');
    await page.keyboard.press('j');
    await page.keyboard.up('Control');
    await expect(query).toHaveAttribute('aria-activedescendant', await optionId(1));
    await page.keyboard.up('MetaRight');
    await page.keyboard.press('Control+k');
    await expect(query).toHaveAttribute('aria-activedescendant', await optionId(0));
    // The arrow keys move it too, as a combobox does for every screen reader.
    await page.keyboard.press('ArrowDown');
    await expect(query).toHaveAttribute('aria-activedescendant', await optionId(1));
    await page.keyboard.press('ArrowUp');
    await expect(query).toHaveAttribute('aria-activedescendant', await optionId(0));

    await query.fill('settings');
    const options = palette.getByRole('option');
    await expect(options.first()).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(palette).toBeHidden();
    await expectRoute(page, 'settings');

    // Settings moves on two axes, and the tabs get the horizontal one: a theme
    // is chosen once, while the tab is switched constantly. `j` walks the
    // controls of the open tab; `l` leaves it for the next tab.
    // What names the focused control: a radio tile is an input, named by its
    // label rather than by any text of its own.
    const controlLabel = async (): Promise<string> =>
      page.evaluate(() => {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement && active.labels !== null) {
          return active.labels[0]?.textContent ?? '';
        }
        return active?.getAttribute('aria-label') ?? active?.textContent ?? '';
      });
    const insidePanel = async (): Promise<boolean> =>
      page.evaluate(() => document.activeElement?.closest('#settings-panel') !== null);

    await page.keyboard.press('j');
    expect(await insidePanel()).toBe(true);
    const firstControl = await controlLabel();
    await page.keyboard.press('j');
    expect(await controlLabel()).not.toBe(firstControl);

    // The tab bar is never a `j` stop: walking the controls of a tab must not
    // wander into the control that replaces them.
    await expectSelectedTab(page, 'Terminal');
    await page.keyboard.press('l');
    await expectSelectedTab(page, 'Keyboard');
    await expectRoute(page, 'settings');

    await page.keyboard.press('q');
    await expectRoute(page, 'devices');
  } finally {
    linked.dispose();
  }
});

test('palette composition commits text without running its selected command', async ({ page }) => {
  await page.goto('/');
  await createAccount(page, `palette-composition-${uniqueSuffix()}`, 'Password123!');
  const { palette, query } = await openPalette(page);
  await query.fill('Settings');
  await expect(palette.getByRole('option').first()).toBeVisible();
  await query.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    element.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    element.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: 'Settings' }),
    );
  });
  await expect(palette).toBeVisible();
  await expect(query).toBeFocused();
  await expectRoute(page, 'devices');
});

test('palette Tab containment keeps focus on the query', async ({ page }) => {
  await page.goto('/');
  await createAccount(page, `palette-tab-${uniqueSuffix()}`, 'Password123!');
  const { palette, query } = await openPalette(page);
  await expect(palette.getByRole('option').first()).toBeVisible();
  await expect(query).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(query).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(query).toBeFocused();
});
