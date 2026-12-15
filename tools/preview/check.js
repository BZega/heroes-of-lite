/**
 * Opens every rendered sheet preview in Chromium, clicks through each tab,
 * captures screenshots and reports layout problems (console errors, horizontal
 * overflow, clipped content, tabs that fail to switch).
 *
 * Usage: npm run test:ui
 */

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import { renderPreviews, WINDOWS } from './render.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const shotDir = path.join(here, 'screenshots');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

/** Serve the repository over HTTP so the preview pages can import ES modules. */
function startServer() {
  const server = createServer(async (req, res) => {
    const requested = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const filePath = path.join(repoRoot, requested);

    // Refuse anything that escapes the repository root.
    if (!filePath.startsWith(repoRoot)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/**
 * Launch Chromium, falling back to a locally installed Edge/Chrome when the
 * bundled browser has not been downloaded (common behind a TLS-inspecting proxy).
 */
async function launchBrowser() {
  const attempts = [undefined, 'msedge', 'chrome'];
  let lastError;
  for (const channel of attempts) {
    try {
      return await chromium.launch(channel ? { channel } : {});
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Unable to launch a Chromium browser. Run "npx playwright install chromium".\n${lastError}`);
}

async function run() {
  await renderPreviews();
  await mkdir(shotDir, { recursive: true });

  const { server, port } = await startServer();
  const browser = await launchBrowser();
  const failures = [];

  try {
    for (const win of WINDOWS) {
      const page = await browser.newPage({ viewport: { width: win.width + 60, height: win.height + 100 } });
      const consoleErrors = [];
      page.on('pageerror', error => consoleErrors.push(String(error)));
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      // The harness has no favicon; that 404 is noise, not a sheet problem.
      page.route('**/favicon.ico', route => route.fulfill({ status: 200, body: '' }));

      await page.goto(`http://127.0.0.1:${port}/tools/preview/out/${win.slug}.html`);
      await page.waitForSelector('html[data-ready="true"]');

      // Battle mode hides the tab bar entirely, so only walk tabs that are on screen.
      const allTabs = await page.locator('.sheet-tabs .item').all();
      const tabs = [];
      for (const tab of allTabs) {
        if (await tab.isVisible()) tabs.push(tab);
      }

      // Visit every tab so each panel is screenshotted and measured.
      if (tabs.length) {
        for (const [index, tab] of tabs.entries()) {
          const tabId = await tab.getAttribute('data-tab');
          await tab.click();
          const isActive = await page.locator(`.tab[data-tab="${tabId}"]`).first().evaluate(
            el => el.classList.contains('active') && el.offsetParent !== null
          );
          if (!isActive) failures.push(`${win.slug}: tab "${tabId}" did not activate`);

          // The selected tab must be visually distinguishable from the rest.
          const contrast = await page.evaluate(selected => {
            const items = [...document.querySelectorAll('.sheet-tabs .item')]
              .filter(el => el.offsetParent !== null);
            const active = items.filter(el => el.classList.contains('active'));
            if (active.length !== 1) return `${active.length} tabs marked active`;
            const activeBg = getComputedStyle(active[0]).backgroundColor;
            const sameAsInactive = items
              .filter(el => !el.classList.contains('active'))
              .some(el => getComputedStyle(el).backgroundColor === activeBg);
            return sameAsInactive ? `tab "${selected}" looks identical to inactive tabs` : null;
          }, tabId);
          if (contrast) failures.push(`${win.slug}: ${contrast}`);

          await page.screenshot({ path: path.join(shotDir, `${win.slug}-${index}-${tabId}.png`) });
        }
      } else {
        await page.screenshot({ path: path.join(shotDir, `${win.slug}.png`) });
      }

      const layout = await page.evaluate(() => {
        const root = document.querySelector('.hol-sheet');
        const problems = [];
        if (root.scrollWidth > root.clientWidth + 1) {
          problems.push(`sheet overflows horizontally by ${root.scrollWidth - root.clientWidth}px`);
        }
        for (const el of root.querySelectorAll('input, select, .total, .charge-value')) {
          if (el.offsetParent === null) continue;
          if (el.scrollWidth > el.clientWidth + 2) {
            problems.push(`clipped control: ${el.name || el.className || el.tagName}`);
          }
        }
        return problems;
      });
      layout.forEach(problem => failures.push(`${win.slug}: ${problem}`));
      consoleErrors.forEach(error => failures.push(`${win.slug}: console error - ${error}`));

      if (win.slug === 'actor-normal' || win.slug === 'actor-battle') {
        for (const action of ['rescue', 'take', 'stabilize', 'wait', 'terrain']) {
          if (!(await page.locator(`.sheet-unit-actions [data-action="${action}"]`).isVisible())) {
            failures.push(`${win.slug}: shared ${action} action is missing or hidden`);
          }
        }
        if (!(await page.locator('[data-action="learnSkills"]').isVisible())) failures.push(`${win.slug}: skill picker is inaccessible`);
        const gmSettings = await page.locator('[data-action="optionalRules"]').count();
        if (gmSettings !== (win.slug === 'actor-normal' ? 1 : 0)) failures.push(`${win.slug}: GM-only optional rules visibility is incorrect`);
      }

      if (win.slug === 'skill-picker') {
        if (await page.locator('[data-action="learn"]').count() !== 2) failures.push('skill-picker: eligible skills are missing');
        if (!(await page.locator('[data-filter="search"]').isVisible())) failures.push('skill-picker: search is inaccessible');
      }

      if (win.slug === 'combat-forecast') {
        const rows = page.locator('.forecast-technique-row.order-attacker');
        if (await rows.count() !== 4) failures.push('combat-forecast: Brave/follow-up strike Technique rows are missing');
        if (await page.locator('select[data-technique-side="attacker"]').count() !== 5) {
          failures.push('combat-forecast: stacked and per-strike Technique dropdowns are missing');
        }
        const meters = await page.locator('.forecast-charge-pools meter').evaluateAll(elements => elements.map(el => el.value));
        if (meters.join(',') !== '6,0') failures.push('combat-forecast: reserved Charge is not reflected in the meters');
        const attack = page.locator('[data-action="fight"]');
        await attack.scrollIntoViewIfNeeded();
        if (!(await attack.isVisible()) || !(await attack.isEnabled())) failures.push('combat-forecast: Attack is inaccessible below Technique controls');
        const overflow = await page.locator('.forecast-techniques').evaluate(el => el.scrollWidth > el.clientWidth + 1);
        if (overflow) failures.push('combat-forecast: Technique controls overflow horizontally');
      }

      if (win.slug === 'action-menu') {
        const movement = await page.locator('.command-detail').innerText();
        if (!movement.includes('3 / 7 used') || !movement.includes('4 remaining')) {
          failures.push('action-menu: movement usage and remaining allowance are missing');
        }
        if (win.slug === 'action-menu-skills') {
          const resolve = page.locator('[data-action="movementSkill"][data-skill-key="hit-and-run"]');
          const skip = page.locator('[data-action="movementSkill"][data-skill-key="skip"]');
          if (!(await resolve.isEnabled()) || !(await skip.isEnabled())) {
            failures.push('action-menu-skills: post-combat movement is disabled after actions are spent');
          }
          if (!(await page.locator('[data-skill-key="guidance"]').isDisabled())
            || !(await page.locator('[data-skill-id="shove"]').isDisabled())) {
            failures.push('action-menu-skills: normal movement/action controls remain enabled after combat');
          }
          const overflow = await page.locator('.command-detail').evaluate(el => el.scrollWidth > el.clientWidth + 1);
          if (overflow) failures.push('action-menu-skills: movement controls overflow the panel');
        }
        const reachable = await page.locator('.action-menu-inner').evaluate(el => {
          el.scrollTop = el.scrollHeight;
          return el.scrollHeight <= el.clientHeight || el.scrollTop > 0;
        });
        if (!reachable) failures.push('action-menu: lower actions are not scrollable');
        const overflowing = await page.locator('.command-folders button').evaluateAll(buttons =>
          buttons.some(button => [...button.children].some(child =>
            child.getBoundingClientRect().right > button.getBoundingClientRect().right + 1
            || child.getBoundingClientRect().bottom > button.getBoundingClientRect().bottom + 1)));
        if (overflowing) failures.push('action-menu: a folder icon or label overflows its button');
      }

      if (win.classes.includes('actor-sheet') || win.classes.includes('item-sheet')) {
        for (const width of [560, 400]) {
          await page.locator('.hol-sheet').evaluate((root, size) => { root.style.width = `${size}px`; }, width);
          const target = win.slug === 'actor-battle'
            ? page.locator('.battle-terrain-value')
            : page.locator('.tab.active input:visible, .tab.active select:visible, .tab.active textarea:visible').last();
          if (await target.count()) {
            await target.scrollIntoViewIfNeeded();
            const visible = await target.evaluate(el => {
              const control = el.getBoundingClientRect();
              const window = el.closest('.window-content').getBoundingClientRect();
              return control.left >= window.left - 1 && control.right <= window.right + 1
                && control.top >= window.top - 1 && control.bottom <= window.bottom + 1;
            });
            if (!visible) failures.push(`${win.slug}: content is unreachable at ${width}px`);
          }
          const overflow = await page.locator('.hol-sheet').evaluate(root => root.scrollWidth - root.clientWidth);
          if (overflow > 1) failures.push(`${win.slug}: horizontal overflow at ${width}px`);
        }
      }

      if (win.disabled) {
        const fields = page.locator('.hol-sheet-inner input, .hol-sheet-inner select, .hol-sheet-inner textarea');
        if (!(await fields.count()) || await fields.evaluateAll(elements => elements.some(el => !el.disabled))) {
          failures.push(`${win.slug}: compendium fields are not read-only`);
        }
        const actionDisabled = await page.evaluate(async () => {
          const root = document.querySelector('.hol-sheet');
          const action = document.createElement('button');
          action.dataset.action = 'edit';
          root.querySelector('.hol-sheet-inner').append(action);
          const { default: HolItemSheetBase } = await import('/dist/modules/sheets/holItemSheetBase.js');
          HolItemSheetBase.prototype._applyCompendiumLock.call({
            element: root, document: { pack: 'heroes-of-lite.hol-weapons' }
          });
          const disabled = action.disabled;
          action.remove();
          return disabled;
        });
        if (!actionDisabled) failures.push(`${win.slug}: compendium edit action is enabled`);
        const headerClose = page.locator('.window-header button[data-action="close"]');
        if (await headerClose.isDisabled()) failures.push(`${win.slug}: window close button is disabled`);
        const close = page.locator('.hol-close-readonly');
        if (!(await close.count()) || await close.isDisabled()) failures.push(`${win.slug}: read-only close button is unavailable`);
        else {
          await close.click();
          if (await page.locator('.hol-sheet').count()) failures.push(`${win.slug}: read-only close button did not close the window`);
        }
      } else if (win.classes.includes('item-sheet')) {
        const editableField = page.locator('.hol-sheet-inner input:not([disabled]), .hol-sheet-inner select:not([disabled]), .hol-sheet-inner textarea:not([disabled])');
        if (!(await editableField.count())) failures.push(`${win.slug}: editable item fields are disabled`);
      }

      await page.close();
    }

    const trackerPage = await browser.newPage({ viewport: { width: 900, height: 700 } });
    try {
      await trackerPage.goto(`http://127.0.0.1:${port}/tools/preview/out/action-menu.html`);
      await trackerPage.waitForSelector('html[data-ready="true"]');
      await trackerPage.evaluate(async () => {
        document.body.innerHTML = `<section id="test-tracker">
          <header><button data-action="rollAll">Roll All</button></header>
          <div id="tracker"><ol>
            <li class="combatant" data-combatant-id="c1"><span>Enemy</span><span class="token-initiative">Roll</span></li>
            <li class="combatant" data-combatant-id="c2"><span>Ally</span><span class="token-initiative">Roll</span></li>
            <li class="combatant" data-combatant-id="c0"><span>Hero</span><span class="token-initiative">Roll</span></li>
          </ol></div><footer>Native turns</footer></section>`;
        const scene = { id: 'map' };
        const actor = { type: 'unit', isOwner: true };
        const tokens = ['c0', 'c1', 'c2'].map(id => ({
          id, actor, document: { uuid: `Token.${id}`, parent: scene }
        }));
        const entries = tokens.map(token => ({
          id: token.id, actor, token: token.document, flags: {}
        }));
        entries.push({ id: 'hidden', actor, token: { uuid: 'Token.hidden' }, flags: {} });
        const combatants = entries;
        combatants.get = id => combatants.find(entry => entry.id === id);
        Object.defineProperty(combatants, 'size', { value: entries.length });
        const phases = { types: ['Player', 'Enemy'], assignments: { c0: 'Player', c2: 'Player', c1: 'Enemy', hidden: 'Enemy' },
          index: 0, round: 1, activationRequired: true };
        const combat = { id: 'combat', combatants, flags: { 'heroes-of-lite': { phases } },
          async setFlag(scope, key, value) { this.flags[scope][key] = structuredClone(value); } };
        globalThis.game = { combat, user: { id: 'player', isGM: false },
          users: { activeGM: { id: 'gm', isSelf: true } } };
        globalThis.canvas = { scene, tokens: { placeables: tokens } };
        globalThis.ui = { notifications: { error: message => { throw new Error(message); } } };
        globalThis.ChatMessage = { create: async data => { globalThis.activationMessage = data; } };
        const app = { viewed: combat, element: document.querySelector('#test-tracker'),
          parts: { tracker: document.querySelector('#tracker'), footer: document.querySelector('footer') } };
        const { renderPhaseTracker } = await import('/dist/modules/combat/tracker.js');
        renderPhaseTracker(app);
        globalThis.testPhaseTracker = { app, combat, renderPhaseTracker };
      });
      const headings = await trackerPage.locator('.hol-phase-heading').allTextContents();
      if (headings.join(',') !== 'Player,Enemy') failures.push('phase tracker: phases are not grouped in order');
      if (await trackerPage.locator('.combatant').first().getAttribute('data-combatant-id') !== 'c2') {
        failures.push('phase tracker: unit is not grouped under its phase');
      }
      if (await trackerPage.locator('[data-action="rollAll"]').isVisible()
        || await trackerPage.locator('.token-initiative').first().isVisible()
        || await trackerPage.locator('footer').isVisible()) {
        failures.push('phase tracker: native initiative controls remain visible');
      }
      await trackerPage.locator('[data-combatant-id="c0"]').getByRole('button', { name: 'Activate' }).click();
      const request = await trackerPage.evaluate(() => globalThis.activationMessage?.flags?.['heroes-of-lite']?.activateRequest);
      if (request?.sceneId !== 'map' || request?.attackerId !== 'c0' || request?.combatId !== 'combat') {
        failures.push('phase tracker: activation request is incorrect');
      }
      await trackerPage.evaluate(() => {
        const { app, combat, renderPhaseTracker } = globalThis.testPhaseTracker;
        combat.flags['heroes-of-lite'].activeUnit = { id: 'c0', round: 1, type: 'Player' };
        renderPhaseTracker(app);
      });
      if (await trackerPage.getByText('Active', { exact: true }).count() !== 1
        || await trackerPage.locator('.combatant.hol-active').count() !== 1
        || await trackerPage.locator('.hol-phase-controls').count() !== 1
        || await trackerPage.getByText('Token.hidden', { exact: true }).count()) {
        failures.push('phase tracker: active state, rerender, or hidden combatants are incorrect');
      }
      if (await trackerPage.locator('.combatant').first().getAttribute('data-combatant-id') !== 'c0') {
        failures.push('phase tracker: active unit did not move to top of its group');
      }
      await trackerPage.evaluate(() => {
        const { app, combat, renderPhaseTracker } = globalThis.testPhaseTracker;
        combat.combatants.get('c0').flags['heroes-of-lite'] = { endedTurn: { round: 1, type: 'Player' } };
        renderPhaseTracker(app);
      });
      if ((await trackerPage.locator('.combatant').all()).length < 2
        || await trackerPage.locator('.combatant').nth(1).getAttribute('data-combatant-id') !== 'c0') {
        failures.push('phase tracker: finished unit did not move to bottom of its group');
      }
      await trackerPage.evaluate(() => {
        const { app, combat, renderPhaseTracker } = globalThis.testPhaseTracker;
        const entry = combat.combatants.get('c0');
        globalThis.rescuedTrackerRow = app.element.querySelector('[data-combatant-id="c0"]').outerHTML;
        entry.token.flags = { 'heroes-of-lite': { rescue: { carriedBy: 'c2', previousHidden: false } } };
        game.user.isGM = true;
        renderPhaseTracker(app);
      });
      if (await trackerPage.locator('[data-combatant-id="c0"]').count()) {
        failures.push('phase tracker: a carried unit remains visible to the GM');
      }
      await trackerPage.evaluate(() => {
        const { app, combat, renderPhaseTracker } = globalThis.testPhaseTracker;
        const entry = combat.combatants.get('c0');
        entry.token.flags = { 'heroes-of-lite': { rescueRecovery: { encounterId: combat.id, round: 1 } } };
        app.element.querySelector('#tracker ol').insertAdjacentHTML('beforeend', globalThis.rescuedTrackerRow);
        renderPhaseTracker(app);
      });
      const restored = trackerPage.locator('[data-combatant-id="c0"]');
      if (!await restored.getByText('Done', { exact: true }).count()
        || await restored.getByRole('button', { name: 'Activate' }).count()
        || await restored.count() !== 1) {
        failures.push('phase tracker: a dropped unit did not return inactive in its original phase');
      }
      await trackerPage.evaluate(() => {
        const { app, combat, renderPhaseTracker } = globalThis.testPhaseTracker;
        game.user.isGM = true;
        combat.flags['heroes-of-lite'].phases.index = -1;
        combat.flags['heroes-of-lite'].phases.round = 0;
        renderPhaseTracker(app);
      });
      await trackerPage.locator('[data-combatant-id="c1"] select').selectOption('Player');
      await trackerPage.waitForFunction(() =>
        globalThis.testPhaseTracker.combat.flags['heroes-of-lite'].phases.assignments.c1 === 'Player');
      if (await trackerPage.getByRole('button', { name: 'Start phases' }).count() !== 1) {
        failures.push('phase tracker: GM phase setup controls are missing');
      }
    } finally {
      await trackerPage.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  if (failures.length) {
    console.error('\nUI check failures:');
    failures.forEach(failure => console.error(`  - ${failure}`));
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${WINDOWS.length} sheet windows rendered cleanly. Screenshots: ${shotDir}`);
  }
}

await run();
