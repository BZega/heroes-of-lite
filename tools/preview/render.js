/**
 * Renders every sheet template with mock data into standalone HTML pages so the
 * UI can be inspected (and screenshotted by Playwright) without a Foundry server.
 *
 * Usage: npm run preview
 */

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Handlebars from 'handlebars';

import { actorContext, weaponContext, refineContext, consumableContext, skillContext, forecastContext, actionMenuContext } from './fixtures.js';
import { itemPresentation } from '../../modules/sheets/itemPresentation.ts';
import { WEAPON_GROUP_LABELS } from '../../modules/constants.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const drawBackSeed = JSON.parse(await readFile(path.join(repoRoot, 'data', 'seed', 'skills.json'), 'utf8'))
  .find(skill => skill.id === 'skill.draw-back');
export const outDir = path.join(here, 'out');

Handlebars.registerHelper('includes', (array, value) => Array.isArray(array) && array.includes(value));
Handlebars.registerHelper('join', (array, separator) => (Array.isArray(array) ? array.join(separator) : ''));
Handlebars.registerHelper('eq', (a, b) => a === b);
Handlebars.registerHelper('add', (a, b) => Number(a ?? 0) + Number(b ?? 0));

const commerceContext = {
  title: 'Shop', shop: true, chooseActor: true, gold: 1500, showTabs: true,
  actors: [{ id: 'hero', name: 'Seris Aldwin', selected: true }],
  tabs: [...Object.entries(WEAPON_GROUP_LABELS).filter(([id]) => id !== 'siege'), ['items', 'Items'], ['all', 'All']]
    .map(([id, name]) => ({ id, name, selected: id === 'sword' })),
  offers: [
    { id: 'iron', item: { name: 'Iron Sword', type: 'weapon' }, enabled: true, price: 500, validPrice: true, canBuy: true,
      facts: '6 Might | Range 1-1 | No added Attributes' },
    { id: 'wind', item: { name: 'Wind Edge', type: 'weapon' }, enabled: true, price: 1300, validPrice: true, canBuy: true,
      facts: '4 Might | Range 1-2 | Cheap, Long' },
    { id: 'custom', item: { name: 'Custom Knight Commander Blade', type: 'weapon' }, enabled: true, price: 1500, validPrice: true, canBuy: true,
      facts: '10 Might | Range 1-1 | Enchanted [Spd], Silver' }
  ]
};
const forgeContext = {
  ...commerceContext, title: 'Blacksmith', shop: false, forge: true, showTabs: false, price: 1200, canForge: true,
  weapons: [{ id: 'sword', name: 'Iron Sword', selected: true }, { id: 'bow', name: 'Iron Bow' }],
  forgeInstructions: '200g service fee per purchase + the costs of new/replaced Attributes. No refund for removed Attributes. Innate Attributes use no slots. Permanent Attributes cannot be replaced.',
  slots: [
    { index: 0, label: 'Slot 1 - Basic', options: [
      { id: '', name: 'Empty' }, { id: 'spd', name: 'Enchanted [Spd] (basic)', selected: true, description: 'The user gains +2 Speed.' },
      { id: 'steel', name: 'Steel (basic)', description: "Adds +3 to the Weapon's Might." }] },
    { index: 1, label: 'Slot 2 - Basic / Advanced', options: [
      { id: '', name: 'Empty' }, { id: 'silver', name: 'Silver (advanced)', selected: true, description: "Adds +4 to the Weapon's Might." },
      { id: 'brave', name: 'Brave (advanced)', description: 'Two consecutive strikes per attack when initiating.' }] }
  ],
  preview: { might: 10, range: { min: 1, max: 1 } }
};

// Stand-in for Foundry's built-in helper, used by the generated terrain dropdowns.
Handlebars.registerHelper('selectOptions', (choices, options) => {
  const selected = String(options?.hash?.selected ?? '');
  const markup = Object.entries(choices ?? {})
    .map(([value, label]) => `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`)
    .join('');
  return new Handlebars.SafeString(markup);
});

/** Every window the system can open, with the classes Foundry applies to each. */
export const WINDOWS = [
  {
    slug: 'character-permissions', title: 'Character Permissions', template: 'creation-permissions.html',
    dir: 'apps', classes: 'creation-permissions-app', width: 520, height: 480,
    context: { hasActor: true, actors: [{ id: 'hero', name: 'Seris Aldwin', selected: true }],
      permissions: { personal: true, higherLevel: true }, startingLevel: 7 }
  },
  ...['wall', 'chest', 'siege', 'terrain'].map(kind => ({
    slug: `map-object-${kind}`, title: `Map Object - ${kind}`,
    template: 'map-object-sheet.html', classes: 'map-object-sheet', width: 540, height: 620,
    context: { name: kind === 'wall' ? 'Cracked Wall' : 'Treasure Chest', img: actorContext.img,
      isGM: true, isWall: kind === 'wall', isChest: kind === 'chest',
      isSiege: kind === 'siege', isTerrain: kind === 'terrain', isClosed: true, onScene: true,
      terrainOptions: { forest: 'Forest', water: 'Water', mountain: 'Mountain', fort: 'Fort' },
      system: { kind, maxHP: 30, resources: { hp: { value: 22 } }, wallIds: 'wall-1,wall-2',
        lootUuid: 'Compendium.heroes-of-lite.hol-weapons.Item.iron-sword', openState: 'closed',
        weaponUuid: 'Item.ballista', ammo: 8, terrainKey: 'forest', terrainPriority: 0 } }
  })),
  ...[
    { slug: 'shop', context: commerceContext },
    { slug: 'shop-stock', context: { ...commerceContext, title: 'Shop Stock (GM)', shop: false, stock: true, editing: true, serviceOpen: true, chooseActor: false,
      offers: commerceContext.offers.map((offer, index) => ({ ...offer, enabled: index < 2 })) } },
    { slug: 'blacksmith', context: forgeContext },
    { slug: 'blacksmith-stock', context: { ...commerceContext, title: 'Blacksmith Stock (GM)', shop: false, forgeStock: true,
      editing: true, serviceOpen: true, chooseActor: false, refines: [
        { id: 'steel', name: 'Steel', system: { category: 'basic' }, price: 200, enabled: true, description: "Adds +3 to the Weapon's Might." },
        { id: 'silver', name: 'Silver', system: { category: 'advanced' }, price: 600, enabled: true, description: "Adds +4 to the Weapon's Might." }
      ] } },
    { slug: 'weapon-designer', context: { ...forgeContext, title: 'Design Shop Weapon', customize: true, canEditListing: true,
      customName: 'Custom Knight Commander Blade', customPrice: 1500, price: 1500, chooseActor: false } }
  ].map(window => ({ ...window, title: window.context.title, template: 'commerce.html', dir: 'apps',
    classes: 'commerce-app', width: 820, height: 720 })),
  { slug: 'refine-reward', title: 'Level-Up Refinement', template: 'refine-reward.html', dir: 'apps',
    classes: 'refine-reward-app', width: 650, height: 600, context: {
      actorName: 'Seris Aldwin', gold: 1500, milestones: [{ level: 7, selected: true }, { level: 17 }],
      weapons: forgeContext.weapons, slots: [
        { index: 0, label: 'Slot 1 - Basic', options: [{ id: 'steel', name: 'Steel (basic)', selected: true }] },
        { index: 1, label: 'Slot 2 - Basic / Advanced', disabled: true, options: [] }
      ],
      description: 'Adds +3 to the weapon’s Might.', preview: { might: 9, range: { min: 1, max: 1 } },
      price: 0, canClaim: true
    } },
  {
    slug: 'actor-normal',
    title: 'HoL Character Sheet',
    icon: 'user',
    template: 'character-sheet.html',
    classes: 'actor-sheet character-sheet',
    context: actorContext,
    width: 1100,
    height: 760
  },
  {
    slug: 'actor-gm', title: 'HoL Character Sheet (GM)', icon: 'user',
    template: 'character-sheet.html', classes: 'actor-sheet character-sheet',
    context: { ...actorContext, isGM: true, combatStatRows: actorContext.combatStatRows.map(row =>
      ({ ...row, manualTemp: 0, manualBonus: 0 })) },
    width: 1100, height: 920
  },
  {
    slug: 'actor-shifter', title: 'HoL Character Sheet (Shifter)', icon: 'user',
    template: 'character-sheet.html', classes: 'actor-sheet character-sheet',
    context: { ...actorContext, showGauge: true, isTransformed: false, canTransform: true, transformReason: '' },
    width: 1100, height: 760
  },
  {
    slug: 'actor-battle',
    title: 'HoL Character Sheet (Battle Mode)',
    icon: 'khanda',
    template: 'character-sheet.html',
    classes: 'actor-sheet character-sheet battle-active',
    context: { ...actorContext, supportsLocked: true },
    width: 1100,
    height: 760
  },
  {
    slug: 'weapon',
    title: 'HoL Weapon Sheet',
    icon: 'khanda',
    template: 'weapon-sheet.html',
    classes: 'item-sheet weapon-sheet',
    context: weaponContext,
    width: 720,
    height: 620
  },
  {
    slug: 'weapon-compendium',
    title: 'HoL Weapon Sheet (Compendium)',
    icon: 'khanda',
    template: 'weapon-sheet.html',
    classes: 'item-sheet weapon-sheet compendium-item-readonly',
    context: weaponContext,
    width: 720,
    height: 620,
    disabled: true
  },
  {
    slug: 'refine',
    title: 'HoL Refine Sheet',
    icon: 'gem',
    template: 'refine-sheet.html',
    classes: 'item-sheet refine-sheet',
    context: refineContext,
    width: 720,
    height: 620
  },
  {
    slug: 'refine-compendium',
    title: 'HoL Refine Sheet (Compendium)',
    icon: 'gem',
    template: 'refine-sheet.html',
    classes: 'item-sheet refine-sheet compendium-item-readonly',
    context: refineContext,
    width: 720,
    height: 620,
    disabled: true
  },
  {
    slug: 'consumable',
    title: 'HoL Consumable Sheet',
    icon: 'flask',
    template: 'consumable-sheet.html',
    classes: 'item-sheet consumable-sheet',
    context: consumableContext,
    width: 720,
    height: 620
  },
  {
    slug: 'skill',
    title: 'HoL Skill Sheet',
    icon: 'bolt',
    template: 'skill-sheet.html',
    classes: 'item-sheet skill-sheet',
    context: skillContext,
    width: 720,
    height: 620
  },
  {
    slug: 'consumable-compendium',
    title: 'HoL Consumable Sheet (Compendium)',
    icon: 'flask',
    template: 'consumable-sheet.html',
    classes: 'item-sheet consumable-sheet compendium-item-readonly',
    context: consumableContext,
    width: 720,
    height: 620,
    disabled: true
  },
  {
    slug: 'skill-compendium',
    title: 'HoL Skill Sheet (Compendium)',
    icon: 'bolt',
    template: 'skill-sheet.html',
    classes: 'item-sheet skill-sheet compendium-item-readonly',
    context: skillContext,
    width: 720,
    height: 620,
    disabled: true
  },
  {
    slug: 'skill-draw-back-compendium',
    title: 'Draw Back (Player Compendium)',
    icon: 'bolt',
    template: 'skill-sheet.html',
    classes: 'item-sheet skill-sheet compendium-item-readonly',
    context: { name: drawBackSeed.name, img: skillContext.img,
      system: { ...drawBackSeed, prerequisite: drawBackSeed.prereq, requiredCharge: 0 } },
    width: 720,
    height: 620,
    disabled: true
  },
  {
    slug: 'skill-picker',
    title: 'Learn Skills',
    icon: 'star',
    template: 'skill-picker.html',
    dir: 'apps',
    classes: 'skill-picker',
    context: { remaining: 1, skills: [
      { id: 'skill.shove', name: 'Shove', type: 'action', effect: 'Push an adjacent ally one space.' },
      { id: 'skill.sol', name: 'Sol', type: 'technique', charge: 3, effect: 'Restore HP equal to half the damage dealt by this strike.' }
    ] },
    width: 640,
    height: 620
  },
  {
    slug: 'combat-forecast',
    title: 'Combat Forecast',
    icon: 'khanda',
    template: 'combat-forecast.html',
    dir: 'apps',
    classes: 'combat-forecast',
    context: forecastContext,
    width: 620,
    height: 460
  },
  {
    slug: 'combat-strategies',
    title: 'Combat Strategies',
    icon: 'khanda',
    template: 'combat-forecast.html',
    dir: 'apps',
    classes: 'combat-forecast',
    context: {
      ...forecastContext, distance: 4, rangeHint: 'Range 2-4, target is 4 away',
      attacker: { ...forecastContext.attacker, weapon: 'Brave Bow', attackCount: 3 },
      defender: { ...forecastContext.defender, canAct: false, attackCount: 0 },
      weapons: [{ id: 'bow', name: 'Brave Bow', equipped: true }],
      order: [{ side: 'attacker', label: 'Attack' }, { side: 'attacker', label: 'Attack' }, { side: 'attacker', label: 'Follow-up' }],
      showTechniques: false,
      strategies: [{
        key: 'curved-shot', name: 'Curved Shot', cost: 9, selected: true, variable: true, curved: true,
        values: Array.from({ length: 5 }, (_, index) => ({ value: index + 1, selected: index === 1, disabled: index > 1 })),
        attacks: Array.from({ length: 4 }, (_, index) => ({ value: index + 1, selected: index === 2, disabled: index === 3 }))
      }, { key: 'galeforce', name: 'Galeforce', cost: 4, disabled: true, reason: 'Galeforce has already been used this phase.' }]
    },
    width: 620,
    height: 620
  },
  {
    slug: 'action-menu',
    title: 'Actions',
    icon: 'bolt',
    template: 'action-menu.html',
    dir: 'apps',
    classes: 'action-menu',
    context: { ...actionMenuContext, isGM: true, canResetMovement: true, movementOverride: false },
    width: 320,
    height: 640
  },
  {
    slug: 'action-menu-player',
    title: 'Actions (Player)',
    icon: 'bolt',
    template: 'action-menu.html',
    dir: 'apps',
    classes: 'action-menu',
    context: { ...actionMenuContext, isGM: false, canResetMovement: false },
    width: 320,
    height: 640
  },
  {
    slug: 'action-menu-skills',
    title: 'Post-combat Actions',
    icon: 'bolt',
    template: 'action-menu.html',
    dir: 'apps',
    classes: 'action-menu',
    context: { ...actionMenuContext, folder: 'skills', canAct: false, canTeleport: false,
      hasPostMovement: true, canResolvePostMovement: true },
    width: 320,
    height: 640
  }
];

/** Minimal stand-in for the parts of Foundry's application frame our CSS relies on. */
const HARNESS_CSS = `
  * { box-sizing: border-box; }
  /* Freeze transitions so screenshots capture settled state, not mid-animation. */
  *, *::before, *::after {
    transition: none !important;
    animation: none !important;
  }
  body {
    margin: 0;
    padding: 24px;
    background: #2b2b2b;
    font-family: "Signika", "Segoe UI", sans-serif;
    font-size: 14px;
  }
  .application {
    display: flex;
    flex-direction: column;
    margin: 0 auto;
    border: 1px solid #000;
    border-radius: 8px;
    overflow: hidden;
    box-shadow: 0 0 20px rgba(0, 0, 0, 0.6);
  }
  .window-header {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 32px;
    padding: 0 10px;
    background: #16181d;
    color: #e8e8e8;
    font-size: 13px;
    font-weight: 600;
  }
  .window-title { flex: 1; }
  .window-header button {
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .window-content { flex: 1; min-height: 0; }
  .fa-placeholder {
    display: inline-block;
    width: 14px;
    text-align: center;
    opacity: 0.8;
  }
`;

const page = (win, body) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${win.title}</title>
<link rel="stylesheet" href="/hol.css" />
<style>${HARNESS_CSS}</style>
</head>
<body>
<div class="application heroes-of-lite hol-sheet ${win.classes}" style="width:${win.width}px;height:${win.height}px">
  <header class="window-header">
    <span class="fa-placeholder">&#9670;</span>
    <span class="window-title">${win.title}</span>
    <button type="button" data-action="close" aria-label="Close">&times;</button>
  </header>
  <div class="window-content standard-form">
${body}
  </div>
</div>
<script type="module">
  // Exercise the real tab controller rather than a copy of it.
  import { activateSheetTabs } from '/dist/modules/helpers.js';
  const root = document.querySelector('.hol-sheet');
  activateSheetTabs({ element: root });

  const hpFill = root.querySelector('.battle-hp-fill');
  if (hpFill) {
    const percent = Number(hpFill.dataset.hpPercent) || 0;
    hpFill.style.width = Math.min(100, Math.max(0, percent)) + '%';
    hpFill.style.backgroundColor = percent > 50 ? '#27824f' : percent > 25 ? '#c98a27' : '#b3362c';
  }

  if (${win.classes.includes('item-sheet')}) {
    globalThis.foundry = { applications: {
      api: { HandlebarsApplicationMixin: base => base },
      sheets: { ItemSheetV2: class { _onRender() {} } }
    } };
    const { default: HolItemSheetBase } = await import('/dist/modules/sheets/holItemSheetBase.js');
    const sheet = {
      element: root, document: { pack: ${win.disabled ? "'heroes-of-lite.hol-weapons'" : 'null'} },
      _applyCompendiumLock: HolItemSheetBase.prototype._applyCompendiumLock,
      close: async () => root.remove()
    };
    HolItemSheetBase.prototype._onRender.call(sheet, {}, {});
  }
  root.querySelector('[data-action="close"]').addEventListener('click', () => root.remove());

  document.documentElement.dataset.ready = 'true';
</script>
</body>
</html>
`;

const indexPage = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><title>Heroes of Lite - sheet preview</title>
<style>${HARNESS_CSS} body{color:#eee} a{color:#e8d49a;display:block;padding:4px 0}</style>
</head><body>
<h1>Heroes of Lite sheet preview</h1>
${WINDOWS.map(w => `<a href="/tools/preview/out/${w.slug}.html">${w.title}</a>`).join('\n')}
</body></html>
`;

export async function renderPreviews() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  for (const win of WINDOWS) {
    const source = await readFile(path.join(repoRoot, 'templates', win.dir ?? 'sheets', win.template), 'utf8');
    const context = { ...win.context, isReadonly: Boolean(win.disabled) };
    if (win.classes.includes('item-sheet')) {
      const type = ['weapon', 'skill', 'consumable', 'refine'].find(type => win.classes.includes(`${type}-sheet`));
      Object.assign(context, itemPresentation(type, context.system, { name: context.name }));
      context.enrichedEffect = Handlebars.escapeExpression(context.system.effect ?? context.system.description ?? '');
      context.isGM = !win.disabled;
    }
    if (win.template === 'character-sheet.html') {
      const actions = await readFile(path.join(repoRoot, 'templates', 'apps', 'action-menu.html'), 'utf8');
      context.sheetActions = Handlebars.compile(actions)({ ...actionMenuContext, embedded: true,
        showMovement: true, showSkills: true, showAttack: true, showItems: true });
      context.canLearnSkills = true;
      context.isGM = Boolean(win.context.isGM);
      context.divineDiceEnabled = true;
    }
    if (win.template === 'action-menu.html') Object.assign(context, {
      showMovement: context.folder === 'movement', showSkills: context.folder === 'skills',
      showAttack: context.folder === 'attack', showItems: context.folder === 'items'
    });
    const body = Handlebars.compile(source)(context);
    await writeFile(path.join(outDir, `${win.slug}.html`), page(win, body), 'utf8');
  }
  await writeFile(path.join(outDir, 'index.html'), indexPage, 'utf8');
  return WINDOWS.map(win => win.slug);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const slugs = await renderPreviews();
  console.log(`Rendered ${slugs.length} preview pages into ${outDir}`);
}
