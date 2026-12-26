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

async function checkShopControls() {
  const { server, port } = await startServer();
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  try {
    await page.goto(`http://127.0.0.1:${port}/templates/apps/commerce.html`);
    await page.addStyleTag({ content: 'button { display: block; width: 100%; }' });
    await page.addStyleTag({ url: `http://127.0.0.1:${port}/hol.css` });
    await page.addScriptTag({ url: `http://127.0.0.1:${port}/node_modules/handlebars/dist/handlebars.js` });
    await page.evaluate(async () => {
      document.body.innerHTML = '';
      Handlebars.registerHelper('eq', (a, b) => a === b);
      const template = Handlebars.compile(await (await fetch('/templates/apps/commerce.html')).text());
      const seed = (await (await fetch('/data/seed/weapons.json')).json())[0];
      const item = { id: seed.id, type: 'weapon', name: seed.name, img: '', flags: {},
        system: { ...seed, refines: [{ id: '', name: '' }, { id: '', name: '' }] } };
      globalThis.shopTest = { item, errors: [], settings: { revision: 'initial',
        offers: [{ id: item.id, item, enabled: true, price: 500, definitions: [] },
          { id: 'example.test', item: { ...structuredClone(item), id: 'example.test', name: 'Example sword' },
            enabled: true, price: 500, definitions: [] }], refines: [] } };
      globalThis.Hooks = { on: () => 1, off: () => {} };
      globalThis.canvas = null;
      globalThis.ui = { notifications: { error: message => shopTest.errors.push(message) } };
      globalThis.game = { user: { isGM: true }, users: { activeGM: { isSelf: true } }, actors: [],
        settings: { get: () => shopTest.settings, set: async (_scope, _key, value) => {
          await new Promise(resolve => setTimeout(resolve, 30));
          shopTest.settings = value;
        } } };
      let serial = 0;
      globalThis.foundry = { utils: { deepClone: value => structuredClone(value), randomID: () => `new${++serial}` },
        applications: { api: {
          HandlebarsApplicationMixin: base => base,
          DialogV2: { confirm: async () => true },
          ApplicationV2: class {
            constructor() {
              this.element = document.createElement('section');
              this.element.className = 'heroes-of-lite hol-sheet commerce-app';
              document.body.append(this.element);
              this.element.addEventListener('click', event => {
                const button = event.target.closest('[data-action]');
                const action = button && this.constructor.DEFAULT_OPTIONS.actions[button.dataset.action];
                if (action) void action.call(this, event, button);
              });
            }
            async render() {
              const context = await this._prepareContext();
              this.element.dataset.mode = this.mode;
              this.element.innerHTML = template(context);
              this._onRender(context, {});
              return this;
            }
            _onRender() {}
            _onClose() {}
            async close() { this._onClose({}); this.element.remove(); }
          }
        } } };
      const { default: CommerceApp } = await import('/dist/modules/sheets/commerceApp.js');
      shopTest.CommerceApp = CommerceApp;
      shopTest.manager = new CommerceApp('stock', [item]);
      await shopTest.manager.render();
    });

    const stock = page.locator('[data-mode="stock"]');
    const base = stock.locator('[data-offer="weapon.sword.iron"]').first();
    if (await base.locator('[data-action="edit"], [data-action="deleteOffer"]').count()
      || await base.locator('[data-action="design"]').count() !== 1) {
      throw new Error('Base weapons must be protected while allowing variants.');
    }
    const listing = stock.locator('article[data-offer="example.test"]');
    const edit = listing.locator('[data-action="edit"]');
    const remove = listing.locator('[data-action="deleteOffer"]');
    const editBox = await edit.boundingBox();
    const deleteBox = await remove.boundingBox();
    if (!editBox || !deleteBox || Math.abs(editBox.y - deleteBox.y) > 1 || deleteBox.x <= editBox.x) {
      throw new Error('Shop Edit and Delete buttons must be side by side.');
    }

    await edit.click();
    const designer = page.locator('[data-mode="customize"]');
    await designer.locator('[data-custom-name]').fill('Updated sword');
    await designer.locator('[data-custom-price]').fill('-1');
    if (await designer.locator('[data-action="saveEdit"]').isEnabled()
      || !await designer.locator('[data-commerce-reason]').isVisible()) {
      throw new Error('Invalid listing prices must disable saving and explain why.');
    }
    await designer.locator('[data-custom-price]').fill('0');
    if (!await designer.locator('[data-action="saveEdit"]').isEnabled()
      || !(await designer.locator('[data-commerce-total]').innerText()).includes('0g')) {
      throw new Error('A zero Gold listing must remain valid.');
    }
    await designer.locator('[data-custom-price]').fill('650');
    await designer.locator('[data-action="saveEdit"]').click();
    try {
      await page.waitForFunction(() => shopTest.settings.offers.find(offer => offer.id === 'example.test')?.item.name === 'Updated sword'
        && shopTest.settings.offers.find(offer => offer.id === 'example.test')?.price === 650, null, { timeout: 2000 });
    } catch {
      throw new Error(`Editing failed: ${JSON.stringify(await page.evaluate(() => ({
        offer: shopTest.settings.offers.find(offer => offer.id === 'example.test'), errors: shopTest.errors
      })))}`);
    }
    if (!await page.evaluate(() => shopTest.settings.offers.find(offer => offer.id === 'example.test').enabled
      && shopTest.settings.offers.length === 2)) {
      throw new Error('Editing must preserve the listing and its enabled state.');
    }

    await base.locator('[data-action="design"]').click();
    if (await designer.locator('[data-action="saveEdit"]').count()) {
      throw new Error('The base weapon designer must not allow editing the base listing.');
    }
    await designer.locator('[data-custom-name]').fill('New variant');
    await designer.locator('[data-action="forge"]').dblclick({ delay: 1 });
    await page.waitForFunction(() => shopTest.settings.offers.some(offer => offer.item.name === 'New variant'), null, { timeout: 2000 });
    if (!await page.evaluate(() => shopTest.settings.offers.length === 3
      && !shopTest.settings.offers.find(offer => offer.item.name === 'New variant').enabled)) {
      throw new Error('Creating a variant must add a separate disabled listing.');
    }

    await listing.locator('[data-shop-price]').fill('700');
    await listing.locator('[data-action="deleteOffer"]').click();
    await page.waitForFunction(() => !shopTest.settings.offers.some(offer => offer.id === 'example.test'), null, { timeout: 2000 });
    if (!await page.evaluate(() => shopTest.settings.deletedOfferIds.includes('example.test')
      && shopTest.settings.offers.some(offer => offer.id === 'weapon.sword.iron') && !shopTest.errors.length)) {
      throw new Error('Deleting must persist the deletion without reporting an error.');
    }
    console.log('Shop controls: edit, variant, deletion, and layout passed.');
  } finally {
    await page.close();
    await browser.close();
    server.close();
  }
}

async function run() {
  if (process.argv.includes('--shop-only')) return checkShopControls();
  await checkShopControls();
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

      if (win.classes.includes('character-sheet')) {
        const controls = await page.locator('[data-action="setActiveSupport"], select[name^="system.supports."]').all();
        if (!controls.length) failures.push(`${win.slug}: missing support controls`);
        for (const control of controls) {
          if (await control.isDisabled() !== !!win.context.supportsLocked) failures.push(`${win.slug}: incorrect encounter support lock`);
        }
        const manualStats = page.locator('input[name^="system.temp."], input[name^="system.bonuses."]');
        if (await manualStats.count() !== (win.context.isGM ? 14 : 0)) failures.push(`${win.slug}: incorrect manual stat permissions`);
        const attack = page.locator('.hol-stat-card[data-stat="atk"]');
        if (!(await attack.locator('input[name="system.stats.atk"]').count())
          || (await attack.locator('.hol-stat-mods').innerText()).trim() !== '+2 temp') {
          failures.push(`${win.slug}: missing automated temporary total`);
        }
        if (win.context.isGM && await page.locator('input[name="system.temp.atk"]').inputValue() !== '0') {
          failures.push(`${win.slug}: manual stat input must not contain automated bonuses`);
        }
        if (!(await attack.locator('button[aria-label="Increase Atk"]').isDisabled())
          || !(await attack.locator('button[aria-label="Decrease Atk"]').isEnabled())) {
          failures.push(`${win.slug}: stat + should disable with no points left, while - stays available`);
        }
        if (await page.locator('.hol-icon-button[data-action="adjustField"], [data-action="incrementCharge"], [data-action="decrementCharge"]').count()) {
          failures.push(`${win.slug}: round steppers or Charge -/+ remain on the sheet`);
        }
        const strength = page.locator('.hol-stat-card[data-stat="strength"]');
        if (!(await strength.locator('[data-action="rollCheck"]').count()) || !(await strength.locator('button[aria-label="Increase Strength"]').isDisabled())) {
          failures.push(`${win.slug}: non-combat cards need a roll button and a disabled + when no points remain`);
        }
      }

      if (win.classes.includes('commerce-app') || win.classes.includes('refine-reward-app')) {
        if (!(await page.locator('.commerce-header h2').isVisible())) failures.push(`${win.slug}: missing service title`);
        for (const selector of ['.window-header', '.commerce-header']) {
          const contrast = await page.locator(selector).evaluate(header => {
            const text = header.querySelector('.window-title, h2');
            const rgb = value => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
            const luminance = color => color.map(value => {
              const v = value / 255;
              return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
            const background = getComputedStyle(header).backgroundImage.match(/rgb\([^)]+\)/);
            if (!background || !text) return 0;
            const light = luminance(rgb(getComputedStyle(text).color));
            const dark = luminance(rgb(background[0]));
            return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
          });
          if (contrast < 4.5) failures.push(`${win.slug}: ${selector} text contrast ${contrast.toFixed(2)} is below 4.5`);
        }
        if (win.context.showTabs && await page.locator('.commerce-tabs button').count() < 15) {
          failures.push(`${win.slug}: missing weapon/item categories`);
        }
        if (win.context.editing && await page.locator('[data-action="toggleAccess"][aria-pressed="true"]').count() !== 1) {
          failures.push(`${win.slug}: missing player-access toggle`);
        }
        if (win.context.shop) {
          const scrolling = await page.evaluate(() => {
            const list = document.querySelector('.commerce-list');
            const row = list.firstElementChild;
            for (let i = 0; i < 12; i++) list.append(row.cloneNode(true));
            const content = document.querySelector('.window-content');
            content.scrollTop = content.scrollHeight;
            const result = { overflow: getComputedStyle(content).overflowY, top: content.scrollTop };
            while (list.children.length > 3) list.lastElementChild.remove();
            content.scrollTop = 0;
            return result;
          });
          if (!['auto', 'scroll'].includes(scrolling.overflow) || scrolling.top <= 0) {
            failures.push(`${win.slug}: merchandise cannot be scrolled`);
          }
        }
        if (win.context.forge) {
          if (await page.locator('[data-refine-slot]').count() !== 2) failures.push(`${win.slug}: requires two refine slots`);
          const footer = page.locator('.commerce-footer');
          await footer.scrollIntoViewIfNeeded();
          const total = await footer.innerText();
          if (!total.includes(`${win.context.price}g`)) failures.push(`${win.slug}: missing exact purchase total`);
          if (!(await footer.locator('[data-action="forge"]').isEnabled())) failures.push(`${win.slug}: purchase confirmation unavailable`);
        }
        if (win.classes.includes('refine-reward-app')) {
          if (await page.locator('[data-reward-refine]').count() !== 2 || await page.locator('[data-refine-slot]').count()
            || await page.locator('[data-reward-refine="0"] option[value="steel"]').count() !== 1
            || await page.locator('[data-reward-drop]').count() !== 1) {
            failures.push(`${win.slug}: expected two separate level-up Attribute slots with eligible choices`);
          }
          if (!await page.locator('[data-action="claim"]').isEnabled()
            || !(await page.locator('.commerce-footer').innerText()).includes('0g')) {
            failures.push(`${win.slug}: free reward confirmation unavailable`);
          }
        }
      }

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

          if (win.classes.includes('item-sheet')) {
            const panel = page.locator(`.tab[data-tab="${tabId}"]`).first();
            const text = await panel.innerText();
            if (text.trim().length < 40) failures.push(`${win.slug}: ${tabId} lacks a readable summary`);
            if (win.disabled) {
              if (await panel.locator('textarea').count()) failures.push(`${win.slug}: ${tabId} uses a textarea instead of readable rules`);
              if (await panel.locator('.item-editor').count()) failures.push(`${win.slug}: player view exposes technical editors`);
            } else {
              for (const editor of await panel.locator('.item-editor').all()) {
                await editor.locator('summary').click();
                const field = editor.locator('input, textarea').first();
                if (await field.count() && (!(await field.isVisible()) || !(await field.isEnabled()))) {
                  failures.push(`${win.slug}: ${tabId} editor is inaccessible`);
                }
                await editor.locator('summary').click();
              }
            }
            if (win.slug === 'skill-compendium') {
              if (!text.includes('Level 20 or higher') || !text.includes('Lance proficiency OR Strike proficiency')) {
                failures.push(`${win.slug}: ${tabId} hides readable prerequisites`);
              }
              if (/level:20|weapon:lance/.test(text)) failures.push(`${win.slug}: raw prerequisite keys leaked into ${tabId}`);
            }
            if (win.slug === 'skill-draw-back-compendium') {
              if (!/No prerequisites|None — available/.test(text) || /Level 5|movement:self/.test(text)) {
                failures.push(`${win.slug}: ${tabId} displays incorrect learning requirements`);
              }
            }
            if (win.slug === 'refine-compendium' && tabId === 'stat-bonuses'
              && (!text.includes('-2') || !text.includes('-10') || text.includes('+0'))) {
              failures.push(`${win.slug}: numeric bonuses are not shown clearly`);
            }
            if (win.slug === 'consumable-compendium' && tabId === 'stat-bonuses'
              && !text.includes('No temporary stat bonuses')) failures.push(`${win.slug}: empty bonuses lack an explanation`);
            for (const width of [560, 400]) {
              await page.locator('.hol-sheet').evaluate((root, size) => { root.style.width = `${size}px`; }, width);
              const overflow = await panel.evaluate(el => el.scrollWidth - el.clientWidth);
              if (overflow > 1) failures.push(`${win.slug}: ${tabId} overflows at ${width}px`);
            }
            await page.locator('.hol-sheet').evaluate((root, size) => { root.style.width = `${size}px`; }, win.width);
          }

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
        if (win.slug === 'actor-normal') await page.locator('.sheet-tabs [data-tab="actions"]').click();
        else await page.locator('.battle-actions > summary').click();
        const actions = page.locator('.sheet-unit-actions:visible');
        for (const action of ['interact', 'rescue', 'drop', 'take', 'stabilize', 'wait', 'trade', 'checks', 'actionSkill']) {
          const button = actions.locator(`[data-action="${action}"]`).first();
          if (!(await button.isVisible())) {
            failures.push(`${win.slug}: shared ${action} action is missing or hidden`);
          } else {
            await button.scrollIntoViewIfNeeded();
            const reachable = await button.evaluate(element => {
              const rect = element.getBoundingClientRect();
              return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('button') === element;
            });
            if (!reachable) failures.push(`${win.slug}: ${action} is clipped or unreachable`);
          }
        }
        if (await page.locator('[data-action="shop"], [data-action="blacksmith"], [data-action="placeSiege"], [data-action="sellGems"], [data-action="startingShop"], [data-action="refineReward"]').count()) {
          failures.push(`${win.slug}: commerce or siege placement leaked onto the character sheet`);
        }
        if (win.slug === 'actor-normal') await page.locator('.sheet-tabs [data-tab="inventory"]').click();
        if (!(await page.locator('.hol-attack-button:visible[data-action="attackTarget"]').count())
          || !(await page.locator('[data-action="equipWeapon"]:visible').count())) {
          failures.push(`${win.slug}: native attack or equipment controls are missing`);
        }
        if (!(await page.locator('[data-action="learnSkills"]').isVisible())) failures.push(`${win.slug}: skill picker is inaccessible`);
        if (await page.locator('[data-action="optionalRules"]').count()) failures.push(`${win.slug}: optional rules belong in system settings`);
        if (await page.locator('[data-action="terrain"], select[name="system.terrain"], .battle-terrain-section').count()) {
          failures.push(`${win.slug}: automatic terrain still has a manual control or panel`);
        }
        const readout = page.locator('.hol-terrain-readout:visible');
        if (!(await readout.count()) || !/Forest[\s\S]*\+2 Avoid/.test(await readout.first().innerText())) {
          failures.push(`${win.slug}: the current terrain and its bonuses are not shown`);
        }
        const itemUse = page.locator('[data-action="useItem"][data-item-id="i1"]:visible');
        if (!(await itemUse.count()) || !(await itemUse.first().isEnabled())
          || await itemUse.first().evaluate(button => !button.closest('.sheet-unit-actions'))) {
          failures.push(`${win.slug}: consumable Use button is missing or bypasses unit action validation`);
        }
        if (!(await page.locator('[data-action="useItem"][data-item-id="i2"]:visible').first().isDisabled())) {
          failures.push(`${win.slug}: a spent consumable can still be used`);
        }
        if (win.slug === 'actor-normal') {
          if (!/charge\s*2/i.test(await page.locator('.derived-row').innerText()) || await page.locator('.derived-row').getByText('Gauge').count()) {
            failures.push('actor-normal: the left column should show Charge, and Gauge only for shifters');
          }
          await page.locator('.sheet-tabs [data-tab="skills"]').click();
        }
        const skillUse = page.locator('[data-action="actionSkill"][data-skill-id="s2"]:visible');
        if (!(await skillUse.count()) || await skillUse.first().evaluate(button => !button.closest('.sheet-unit-actions'))) {
          failures.push(`${win.slug}: usable skill has no Use button routed through unit action validation`);
        }
      }

      if (win.slug === 'actor-shifter') {
        const gauge = page.locator('.derived-row .gauge-stat');
        const centered = await gauge.evaluate(element => {
          const box = element.getBoundingClientRect(), row = element.parentElement.getBoundingClientRect();
          return Math.abs(box.left - row.left) < 2 && Math.abs(box.right - row.right) < 2;
        }).catch(() => false);
        if (!centered || !(await gauge.getByRole('button', { name: 'Transform' }).isVisible())) {
          failures.push('actor-shifter: Gauge should span below Aid and Charge with its Transform control');
        }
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

      if (win.slug === 'combat-strategies') {
        const bonus = page.locator('select[data-strategy-value="curved-shot"]');
        const count = page.locator('select[data-strategy-value="curved-attacks"]');
        if (await bonus.inputValue() !== '2' || await count.inputValue() !== '3') {
          failures.push('combat-strategies: variable bonus or prepaid strike count is missing');
        }
        if (!(await bonus.locator('option[value="5"]').evaluate(option => option.disabled))
          || !(await count.locator('option[value="4"]').evaluate(option => option.disabled))) {
          failures.push('combat-strategies: unaffordable variable choices are not disabled');
        }
        await bonus.scrollIntoViewIfNeeded();
        if (!(await bonus.isVisible()) || !(await count.isVisible())) failures.push('combat-strategies: variable controls are inaccessible');
        if (await page.locator('.forecast-strategies').evaluate(el => el.scrollWidth > el.clientWidth + 1)) {
          failures.push('combat-strategies: Strategy controls overflow horizontally');
        }
      }

      if (win.slug === 'action-menu') {
        if (!await page.getByRole('button', { name: 'Force Reset Movement', exact: true }).isEnabled()
          || !await page.getByRole('button', { name: 'GM Movement Override: OFF', exact: true }).isVisible()) {
          failures.push('action-menu: GM movement controls are missing or inaccessible');
        }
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

      if (win.slug === 'action-menu-player' && await page.locator('[data-action="resetMovement"]').count()) {
        failures.push('action-menu-player: GM-only movement reset is visible');
      }

      if (win.classes.includes('actor-sheet') || win.classes.includes('item-sheet')) {
        for (const width of [560, 400]) {
          await page.locator('.hol-sheet').evaluate((root, size) => { root.style.width = `${size}px`; }, width);
          const target = win.slug === 'actor-battle'
            ? page.locator('.battle-support-entry').last()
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

    const creationPage = await browser.newPage({ viewport: { width: 700, height: 800 } });
    try {
      await creationPage.goto(`http://127.0.0.1:${port}/tools/preview/out/action-menu.html`);
      await creationPage.waitForSelector('html[data-ready="true"]');
      await creationPage.evaluate(async () => {
        globalThis.foundry = { utils: { deepClone: value => structuredClone(value) } };
        const { allocationContent, bindAllocationCounters } = await import('/dist/modules/creation.js');
        const draft = { step: 1, level: 1, movementType: 'infantry', weaponProficiency: 'sword', size: 'medium',
          stats: { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 },
          nonCombat: { strength: 0, intellect: 0, perception: 0, charisma: 0 }, skills: [] };
        globalThis.creationCounterTest = { draft, allocationContent, bindAllocationCounters };
        document.body.innerHTML = `<form class="hol-creation" style="width: 500px">${allocationContent(draft, true)}</form>`;
        bindAllocationCounters(document.body, draft);
      });
      const output = creationPage.locator('[data-budget]');
      const expectCounter = async (text, state) => {
        if (!(await output.textContent()).includes(text) || await output.getAttribute('data-state') !== state) {
          failures.push(`creation counter: expected ${state} "${text}", got "${await output.textContent()}"`);
        }
      };
      await expectCounter('12 remaining / 12', 'remaining');
      await creationPage.locator('[name="hp"]').fill('20');
      await expectCounter('7 remaining / 12', 'remaining');
      await creationPage.locator('[name="atk"]').fill('8');
      await creationPage.locator('[name="spd"]').fill('5');
      await expectCounter('0 remaining / 12', 'complete');
      await creationPage.locator('[name="dex"]').fill('4');
      await expectCounter('0 remaining / 12', 'complete');
      if (await creationPage.locator('[name="dex"]').inputValue() !== '3') failures.push('creation counter: typed values can overspend');
      if (!(await creationPage.getByRole('button', { name: 'Increase Def' }).isDisabled())) {
        failures.push('creation counter: + stays enabled with no points remaining');
      }
      await creationPage.getByRole('button', { name: 'Decrease Atk' }).click();
      await expectCounter('1 remaining / 12', 'remaining');
      if (await creationPage.locator('[name="atk"]').inputValue() !== '7') failures.push('creation counter: - does not lower the stat');
      await creationPage.getByRole('button', { name: 'Increase Spd' }).click();
      await creationPage.getByRole('button', { name: 'Increase Spd' }).click({ force: true });
      await expectCounter('0 remaining / 12', 'complete');
      if (await creationPage.locator('[name="spd"]').inputValue() !== '6') failures.push('creation counter: + overspends the budget');
      if (!(await creationPage.getByRole('button', { name: 'Increase Spd' }).isDisabled())) {
        failures.push('creation counter: + is enabled at zero remaining');
      }
      await creationPage.getByRole('button', { name: 'Decrease Spd' }).click();
      await creationPage.getByRole('button', { name: 'Increase Atk' }).click();
      if (!(await creationPage.getByRole('button', { name: 'Decrease Luck' }).isDisabled())) {
        failures.push('creation counter: - is enabled at the stat minimum');
      }
      await creationPage.locator('[name="luck"]').fill('');
      await expectCounter('Enter whole numbers', 'invalid');
      await creationPage.locator('[name="luck"]').fill('3.5');
      await expectCounter('bounds', 'invalid');
      await creationPage.locator('[name="luck"]').fill('3');
      await creationPage.evaluate(() => {
        const { draft, allocationContent, bindAllocationCounters } = globalThis.creationCounterTest;
        draft.level = 2;
        draft.stats = { hp: 20, atk: 12, spd: 4, dex: 3, def: 3, res: 3, luck: 3 };
        document.querySelector('form').innerHTML = allocationContent(draft, true);
        bindAllocationCounters(document.body, draft);
      });
      await expectCounter('normal leveling', 'invalid');
      await creationPage.locator('[name="atk"]').fill('11');
      await creationPage.locator('[name="spd"]').fill('5');
      await expectCounter('0 remaining / 15', 'complete');
      await creationPage.evaluate(() => {
        const { draft, allocationContent, bindAllocationCounters } = globalThis.creationCounterTest;
        document.querySelector('form').innerHTML = allocationContent(draft, false);
        bindAllocationCounters(document.body, draft);
      });
      await expectCounter('6 remaining / 6', 'remaining');
      await creationPage.locator('[name="strength"]').fill('3');
      await expectCounter('3 remaining / 6', 'remaining');
      await creationPage.locator('[name="intellect"]').fill('3');
      await expectCounter('0 remaining / 6', 'complete');
      await creationPage.locator('[name="perception"]').fill('1');
      await expectCounter('0 remaining / 6', 'complete');
      if (await creationPage.locator('[name="perception"]').inputValue() !== '0') failures.push('creation counter: non-combat points can overspend');
      if (!(await creationPage.getByRole('button', { name: 'Increase Charisma' }).isDisabled())) {
        failures.push('creation counter: non-combat + stays enabled with no points remaining');
      }
      await creationPage.getByRole('button', { name: 'Decrease Strength' }).click();
      await creationPage.getByRole('button', { name: 'Increase Charisma' }).click();
      await expectCounter('0 remaining / 6', 'complete');
      if (await creationPage.locator('[name="charisma"]').inputValue() !== '1') failures.push('creation counter: non-combat + does not raise the stat');
      await creationPage.screenshot({ path: path.join(shotDir, 'creation-live-counter.png') });
    } finally {
      await creationPage.close();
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
        const actor = { type: 'unit', isOwner: true, system: { resources: { hp: { value: 30 } } }, flags: {} };
        const tokens = ['c0', 'c1', 'c2'].map(id => ({
          id, actor, document: { uuid: `Token.${id}`, parent: scene },
          control: () => { globalThis.controlledTrackerToken = id; }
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
        globalThis.foundry = { applications: { api: {
          HandlebarsApplicationMixin: base => base, ApplicationV2: class {}
        } } };
        const { default: HolActionMenu } = await import('/dist/modules/combat/actionMenu.js');
        HolActionMenu.open = async token => { globalThis.openedTrackerToken = token.id; };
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
      await trackerPage.waitForFunction(() => globalThis.openedTrackerToken === 'c0');
      if (await trackerPage.evaluate(() => globalThis.controlledTrackerToken) !== 'c0') {
        failures.push('phase tracker: activation did not select the unit');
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
