import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expectConnected } from './app-state';
import { expect, test } from './fixtures/daemon-process';
import { shellQuote, waitForMirrorBaseline, waitForTerminalLog } from './terminal-e2e-helpers';

test('the Shift selection layer reads the rows on the press that uses them', async ({
  page,
  linkedDaemon,
}, testInfo) => {
  await page.getByTitle(`Connect to ${linkedDaemon.daemonName}`).click();
  await expectConnected(page, 20_000);

  // The marker is assembled by printf so the echoed command line never matches,
  // and printed after the layer is up so only a fresh read can bring it in.
  const trigger = testInfo.outputPath('selection-output.fifo');
  await promisify(execFile)('mkfifo', [trigger]);
  await waitForMirrorBaseline(page, 15_000);
  await page.keyboard.type(
    `printf 'selection-%s\\n' ready; read -r release < ${shellQuote(trigger)}; printf 'arrived-%s\\n' late\n`,
  );
  await waitForTerminalLog(page, 'selection-ready', 'line', 15_000);

  const layer = page.locator('.terminal-selection-layer');
  const origin = await page.locator('#terminal-output').boundingBox();
  expect(origin).not.toBeNull();
  if (origin === null) return;
  await page.mouse.move(origin.x + 2, origin.y + 2);

  // Shift alone is every capital letter, and asks for nothing.
  await page.keyboard.down('Shift');
  await expect(layer).toBeHidden();

  // A press with Shift held mounts the layer, which stays while Shift does.
  await page.mouse.down();
  await expect(layer).toBeVisible();
  await page.mouse.up();
  await expect(layer).toBeVisible();
  await expect(layer).not.toContainText('arrived-late');

  // Output under a layer nobody is using leaves its rows alone…
  await writeFile(trigger, 'release\n');
  await waitForTerminalLog(page, 'arrived-late', 'line', 10_000);
  // Longer than a worker round trip, so a read the output set off would land.
  await page.waitForTimeout(500);
  await expect(layer).not.toContainText('arrived-late');

  // …until the next press, which reads them again before it selects.
  await page.mouse.down();
  await expect(layer).toContainText('arrived-late', { timeout: 10_000 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(layer).toBeHidden();
});
