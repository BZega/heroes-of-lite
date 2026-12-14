/**
 * Rules conformance checks for the actor sheet derivations.
 * Run with: npm run test:rules
 *
 * `_prepareContext` is called against a minimal stub document so the maths can be
 * verified without a running Foundry instance.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Handlebars from 'handlebars';

// Minimal globals the sheet module touches at import/definition time.
globalThis.foundry = {
  applications: {
    api: {
      HandlebarsApplicationMixin: Base => Base,
      ApplicationV2: class {
        async render() {
          if (globalThis.failForecastRender) throw new Error('test render failure');
          globalThis.renderedForecast = { app: this, context: await this._prepareContext() };
          return this;
        }
      }
    },
    sheets: {
      ActorSheetV2: class { async _prepareContext() { return {}; } },
      ItemSheetV2: class { async _prepareContext() { return { system: {}, editable: false }; } }
    }
  },
  utils: { deepClone: value => structuredClone(value) }
};
globalThis.game = { actors: new Map(), user: { isGM: true } };

const { default: HolActorSheet } = await import('../modules/sheets/holActorSheet.ts');
const { default: HolSkillSheet } = await import('../modules/sheets/holSkillSheet.ts');
const { default: HolConsumableSheet } = await import('../modules/sheets/holConsumableSheet.ts');
const { default: HolWeaponSheet } = await import('../modules/sheets/holWeaponSheet.ts');
const { statusEffectData } = await import('../modules/effects/statuses.ts');

/** Build a sheet bound to a stub actor with the given system data. */
function sheetFor(system, items = [], statuses = []) {
  const itemMap = new Map(items.map(item => [item.id, item]));
  const document = {
    name: 'Test Unit',
    img: '',
    type: 'unit',
    effects: statuses.map(key => ({ id: `fx-${key}`, disabled: false, ...statusEffectData(key) })),
    system: {
      level: 1,
      race: '',
      money: 0,
      size: 'medium',
      status: 'healthy',
      trait: '',
      movementType: 'infantry',
      weaponProficiency: '',
      terrain: '',
      resources: { hp: { value: 15 } },
      stats: { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 },
      temp: {}, bonuses: {}, modifiers: {},
      nonCombat: { strength: 0, intellect: 0, perception: 0, charisma: 0 },
      charge: 0,
      gauge: 0,
      skills: [],
      inventory: { weapons: [], items: [], equipped: '' },
      supports: {},
      ...system
    },
    items: { get: id => itemMap.get(id) }
  };
  const sheet = Object.create(HolActorSheet.prototype);
  Object.defineProperty(sheet, 'document', { value: document });
  return sheet;
}

const weapon = (id, might, weaponGroup = 'sword') => ({
  id, type: 'weapon', system: { might, weaponGroup }
});

const tests = {
  'Item sheets render prepared model descriptions and skill prerequisites': async () => {
    Handlebars.registerHelper('eq', (a, b) => a === b);
    Handlebars.registerHelper('join', (array, separator) => (array ?? []).join(separator));
    for (const [Sheet, file, system] of [
      [HolSkillSheet, 'skill-sheet.html', { type: 'strategy', effect: 'Test skill effect',
        prerequisite: ['level:5', 'weapon:bow'], tags: ['variable:X'], requiredCharge: 1 }],
      [HolConsumableSheet, 'consumable-sheet.html', { effect: 'User regains 10HP', range: 'Self', uses: 6 }]
    ]) {
      const sheet = Object.create(Sheet.prototype);
      Object.defineProperty(sheet, 'document', { value: {
        name: 'Test', img: '', type: 'skill', pack: 'pack',
        system: { toObject: source => { assert.equal(source, false); return structuredClone(system); } }
      } });
      const context = await sheet._prepareContext({});
      const template = await readFile(new URL(`../templates/sheets/${file}`, import.meta.url), 'utf8');
      const html = Handlebars.compile(template)(context);
      assert.ok(html.includes(system.effect));
      assert.equal(context.isReadonly, true);
      if (system.prerequisite) {
        assert.ok(html.includes('level:5'));
        assert.ok(html.includes('weapon:bow'));
        assert.ok(html.includes('+ X'));
      }
    }
  },

  'Zero-cost Combat Arts count toward skill prerequisites': () => {
    const art = { id: 'art', name: 'Triangle Attack', system: { tags: ['combatArt'], requiredCharge: 0 } };
    const sheet = sheetFor({ skills: ['art'] }, [art]);
    assert.equal(sheet._skillContext().hasCombatArt, true);
  },

  'Equipped weapon action opens the forecast for a controlled unlinked token': async () => {
    const sheet = sheetFor({});
    const actor = sheet.document;
    Object.assign(actor, { id: 'hero', uuid: 'Actor.hero', token: null, isOwner: true, getActiveTokens: () => [] });
    const synthetic = sheetFor({}).document;
    Object.assign(synthetic, { id: 'hero', uuid: 'Scene.scene.Token.hero.Actor.hero', isOwner: true });
    const enemy = sheetFor({}).document;
    Object.assign(enemy, { id: 'enemy', uuid: 'Actor.enemy' });
    const token = (id, tokenActor, actorId, x) => ({
      id, name: id, actor: tokenActor,
      document: { actorId, x, y: 0, width: 1, height: 1, texture: {} }
    });
    const attacker = token('hero-token', synthetic, 'hero', 0);
    const defender = token('enemy-token', enemy, 'enemy', 100);
    globalThis.canvas = { tokens: { controlled: [attacker] }, grid: { size: 100, distance: 1 } };
    game.user.targets = new Set([defender]);
    const errors = [];
    globalThis.ui = { notifications: { warn: message => errors.push(message), error: message => errors.push(message) } };
    globalThis.renderedForecast = null;
    await HolActorSheet._onAttackTarget.call(sheet);
    assert.deepEqual(errors, []);
    assert.equal(globalThis.renderedForecast.app.attackerToken, attacker);
    assert.equal(globalThis.renderedForecast.app.defenderToken, defender);
    assert.equal(globalThis.renderedForecast.context.distance, 1);
  },

  'The attack action reports forecast rendering errors': async () => {
    const sheet = sheetFor({});
    const actor = sheet.document;
    Object.assign(actor, { id: 'hero', uuid: 'Actor.hero', token: null, isOwner: true, getActiveTokens: () => [] });
    const attacker = { id: 'a', actor, document: { actorId: 'hero' } };
    const defender = { id: 'b', actor: {}, document: {} };
    globalThis.canvas = { tokens: { controlled: [attacker] } };
    game.user.targets = new Set([defender]);
    const errors = [];
    globalThis.ui = { notifications: { warn: message => errors.push(message), error: message => errors.push(message) } };
    globalThis.failForecastRender = true;
    const originalError = console.error;
    console.error = () => {};
    try {
      await HolActorSheet._onAttackTarget.call(sheet);
    } finally {
      globalThis.failForecastRender = false;
      console.error = originalError;
    }
    assert.match(errors[0], /Could not open the combat forecast/);
  },

  'Clicking a sheet attack button invokes the attack handler once after rerenders': () => {
    const sheet = sheetFor({});
    const button = new EventTarget();
    sheet.element = { querySelectorAll: selector => selector === '.hol-attack-button' ? [button] : [] };
    const original = HolActorSheet._onAttackTarget;
    let calls = 0;
    HolActorSheet._onAttackTarget = function () { assert.equal(this, sheet); calls++; };
    try {
      sheet._activateAttackButtons();
      sheet._activateAttackButtons();
      button.dispatchEvent(new Event('click', { cancelable: true }));
      assert.equal(calls, 1);
    } finally {
      HolActorSheet._onAttackTarget = original;
    }
  },

  'Dropping a level-gated skill below its required level warns and does not assign it': async () => {
    const sheet = sheetFor({ level: 9 });
    const warnings = [];
    globalThis.ui = { notifications: { warn: message => warnings.push(message) } };
    sheet.document.items.find = () => undefined;
    let updated = false;
    sheet.document.update = async () => { updated = true; };
    sheet.document.createEmbeddedDocuments = async () => { throw new Error('ineligible skill was embedded'); };
    await sheet._addSkillToActor({
      name: 'Restricted Skill', type: 'skill',
      system: { typeGroup: 'all-access', prerequisite: ['level:10'] }
    }, 0);
    assert.equal(updated, false);
    assert.match(warnings[0], /level 10/);
  },

  'Seeded healing consumables restore HP and spend a use': async () => {
    const { useConsumable } = await import('../modules/combat/actions.ts');
    const herb = {
      id: 'herb', name: 'Herb', type: 'consumable',
      system: { range: 'Self', uses: 6, effect: 'User regains 10HP', temporaryStatBonuses: {} },
      async update(data) { this.system.uses = data['system.uses']; }
    };
    const actor = sheetFor({ resources: { hp: { value: 3 } } }, [herb]).document;
    actor.update = async data => { actor.system.resources.hp.value = data['system.resources.hp.value']; };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    await useConsumable({ name: 'Hero', actor, document: {} }, herb.id);
    assert.equal(actor.system.resources.hp.value, 13);
    assert.equal(herb.system.uses, 5);
  },

  'Staff healing refines increase healing without changing weapon Might': async () => {
    const { buildRefineIndex } = await import('../modules/refineIndex.ts');
    const { useStaffEffect } = await import('../modules/combat/actions.ts');
    const refine = { id: 'mend', name: 'Mend', type: 'refine', flags: {}, system: { tags: ['healBonus:5'] } };
    const packs = [{ collection: 'heroes-of-lite.hol-player-refines', documentName: 'Item', getDocuments: async () => [refine] }];
    packs.get = id => packs.find(pack => pack.collection === id);
    game.packs = packs;
    game.items = [];
    await buildRefineIndex();
    const staff = { id: 'staff', name: 'Staff', type: 'weapon',
      system: { weaponGroup: 'staff', might: 5, range: { min: 1, max: 1 }, refines: [{ id: 'mend' }] } };
    const caster = sheetFor({ inventory: { weapons: ['staff'], items: [], equipped: 'staff' } }, [staff]).document;
    caster.update = async () => {};
    const target = sheetFor({ resources: { hp: { value: 2 } }, stats: { hp: 30, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 } }).document;
    target.update = async data => { target.system.resources.hp.value = data['system.resources.hp.value']; };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    const token = (actor, x) => ({ actor, name: 'Unit', document: { x, y: 0 } });
    await useStaffEffect(token(caster, 0), token(target, 100));
    assert.equal(target.system.resources.hp.value, 15);
    assert.equal(staff.system.might, 5);
  },

  'Refining an unpriced weapon preserves its unknown cost': async () => {
    const sheet = Object.create(HolWeaponSheet.prototype);
    const updates = [];
    Object.defineProperty(sheet, 'document', { value: {
      pack: null,
      system: { weaponGroup: 'siege', might: 10, costG: null, range: { min: 3, max: 10 }, refines: [{}, {}] },
      async update(data) { updates.push(data); }
    } });
    sheet._generateWeaponName = () => 'Refined weapon';
    sheet._refreshWielderBonuses = async () => {};
    foundry.applications.ux = { TextEditor: { implementation: { getDragEventData: () => ({ type: 'Item' }) } } };
    globalThis.Item = { implementation: { fromDropData: async () => ({
      id: 'heavy', name: 'Heavy', type: 'refine',
      system: { appliesToWeaponGroups: ['siege'], category: 'gmOnly', costG: null, statBonuses: { might: 3 } }
    }) } };
    const target = { dataset: { slot: '0' }, classList: { remove() {} } };
    await sheet._onDropRefine({ preventDefault() {}, stopPropagation() {}, currentTarget: target });
    assert.equal(updates[0]['system.might'], 13);
    assert.equal(updates[0]['system.costG'], null);
  },

  'Close fixes range at one and cannot be replaced or removed': async () => {
    const seeds = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
    const close = { id: 'close', type: 'refine', name: 'Close', system: seeds.find(r => r.id === 'refine.close') };
    const reach = { id: 'reach', type: 'refine', name: 'Reach',
      system: { category: 'basic', appliesToWeaponGroups: ['dagger'], costG: 100, statBonuses: { maxRange: 1 }, tags: [] } };
    game.items = [close, reach];
    game.items.get = id => game.items.find(item => item.id === id);
    await (await import('../modules/refineIndex.ts')).buildRefineIndex();
    const warnings = [];
    globalThis.ui = { notifications: { warn: message => warnings.push(message) } };
    let dropped = close;
    globalThis.Item = { implementation: { fromDropData: async () => dropped } };
    const sheet = Object.create(HolWeaponSheet.prototype);
    const system = { weaponGroup: 'dagger', might: 4, costG: 500, range: { min: 2, max: 2 }, refines: [{}, {}] };
    Object.defineProperty(sheet, 'document', { value: {
      pack: null, system,
      async update(data) {
        for (const [key, value] of Object.entries(data)) {
          if (key.startsWith('system.')) system[key.slice(7)] = value;
        }
      }
    } });
    sheet._generateWeaponName = () => 'Weapon';
    sheet._refreshWielderBonuses = async () => {};
    const event = slot => ({ preventDefault() {}, stopPropagation() {},
      currentTarget: { dataset: { slot: String(slot) }, classList: { remove() {} } } });
    await sheet._onDropRefine(event(0));
    assert.deepEqual(system.range, { min: 1, max: 1 });
    dropped = reach;
    await sheet._onDropRefine(event(0));
    assert.match(warnings.pop(), /Remove the existing refine/);
    assert.equal(system.refines[0].id, 'close');
    await sheet._onDropRefine(event(1));
    assert.deepEqual(system.range, { min: 1, max: 1 });
    await sheet._onRemoveRefine(event(1));
    assert.deepEqual(system.range, { min: 1, max: 1 });
    await sheet._onRemoveRefine(event(0));
    assert.match(warnings.pop(), /cannot be removed or changed/);
    assert.equal(system.refines[0].id, 'close');
  },

  'Hit is floor(Dex / 4)': async () => {
    const ctx = await sheetFor({ stats: { hp: 15, atk: 3, spd: 3, dex: 6, def: 3, res: 3, luck: 3 } })._prepareContext({});
    assert.equal(ctx.derived.hit, 1);
  },

  'Avoid is floor(Luck / 4) + 4, Crit Avoid is Avoid + 15': async () => {
    const ctx = await sheetFor({ stats: { hp: 15, atk: 3, spd: 3, dex: 6, def: 3, res: 3, luck: 4 } })._prepareContext({});
    assert.equal(ctx.derived.avoid, 5);
    assert.equal(ctx.derived.critAvoid, 20);
  },

  'Power is Atk + Might and Tri is floor(Power / 5)': async () => {
    const ctx = await sheetFor(
      { stats: { hp: 15, atk: 7, spd: 3, dex: 3, def: 3, res: 3, luck: 3 }, inventory: { weapons: ['w'], items: [], equipped: 'w' } },
      [weapon('w', 6)]
    )._prepareContext({});
    assert.equal(ctx.derived.power, 13);
    assert.equal(ctx.derived.tri, 2);
  },

  'Non-combat pool is 6 points': async () => {
    const ctx = await sheetFor({ nonCombat: { strength: 2, intellect: 1, perception: 0, charisma: 0 } })._prepareContext({});
    assert.equal(ctx.unallocatedPoints, 3);
  },

  'Derived non-combat stats cap at 3': async () => {
    const ctx = await sheetFor({ stats: { hp: 15, atk: 3, spd: 20, dex: 5, def: 3, res: 3, luck: 16 } })._prepareContext({});
    assert.equal(ctx.nonCombat.acrobatics, 3);
    assert.equal(ctx.nonCombat.finesse, 1);
    assert.equal(ctx.nonCombat.fate, 3);
  },

  'Combat pool is 12 at level 1 and +3 per level': async () => {
    const level1 = await sheetFor({})._prepareContext({});
    assert.equal(level1.unallocatedCombatPoints, 12);
    const mercenary = await sheetFor({
      stats: { hp: 18, atk: 6, spd: 4, dex: 6, def: 5, res: 3, luck: 3 }
    })._prepareContext({});
    assert.equal(mercenary.unallocatedCombatPoints, 0);
    const level5 = await sheetFor({ level: 5 })._prepareContext({});
    assert.equal(level5.unallocatedCombatPoints, 24);
  },

  'Stat caps follow the level bands': async () => {
    assert.deepEqual((await sheetFor({ level: 1 })._prepareContext({})).statCaps, { hp: 20, stat: 8 });
    assert.deepEqual((await sheetFor({ level: 10 })._prepareContext({})).statCaps, { hp: 30, stat: 12 });
    assert.deepEqual((await sheetFor({ level: 15 })._prepareContext({})).statCaps, { hp: 35, stat: 16 });
    assert.deepEqual((await sheetFor({ level: 26 })._prepareContext({})).statCaps, { hp: 50, stat: 30 });
  },

  'Movement and Base Aid follow the movement type table': async () => {
    const expected = { infantry: [5, 2], cavalry: [7, 4], flier: [6, 4], armor: [4, 2] };
    for (const [movementType, [move, baseAid]] of Object.entries(expected)) {
      const ctx = await sheetFor({ movementType, nonCombat: { strength: 1 } })._prepareContext({});
      assert.equal(ctx.derived.move, move, movementType);
      assert.equal(ctx.derived.aid, baseAid + 1, movementType);
    }
  },

  'Armor units gain +2 Con': async () => {
    const ctx = await sheetFor({ movementType: 'armor', size: 'large' })._prepareContext({});
    assert.equal(ctx.derived.con, 5);
  },

  'Injured applies -3 to Atk, Spd, Def and Res only': async () => {
    const stats = { hp: 15, atk: 8, spd: 8, dex: 8, def: 8, res: 8, luck: 8 };
    const ctx = await sheetFor({ stats }, [], ['injured'])._prepareContext({});
    assert.deepEqual(ctx.combatStatTotals, { hp: 15, atk: 5, spd: 5, dex: 8, def: 5, res: 5, luck: 8 });
  },

  'Shocked zeroes Avoid and Move, and fixes Crit Avoid at 15': async () => {
    const stats = { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 16 };
    const ctx = await sheetFor({ stats }, [], ['shocked'])._prepareContext({});
    assert.equal(ctx.derived.avoid, 0);
    assert.equal(ctx.derived.critAvoid, 15);
    assert.equal(ctx.derived.move, 0);
  },

  'A unit can suffer several statuses at once': async () => {
    const stats = { hp: 15, atk: 8, spd: 8, dex: 8, def: 8, res: 8, luck: 16 };
    const ctx = await sheetFor({ stats }, [], ['injured', 'shocked', 'broken'])._prepareContext({});

    // Injured still takes its -3, Shocked still zeroes Avoid and Move,
    // and Broken still blocks the counter. None of them cancel the others.
    assert.deepEqual(ctx.combatStatTotals, { hp: 15, atk: 5, spd: 5, dex: 8, def: 5, res: 5, luck: 16 });
    assert.equal(ctx.derived.avoid, 0);
    assert.equal(ctx.derived.move, 0);
    assert.equal(ctx.profile.status.blocksCounter, true);
    assert.equal(ctx.profile.status.label, 'Broken, Shocked, Injured');
  },

  'Poison damage accumulates with nothing else at phase start': async () => {
    const poisoned = await sheetFor({}, [], ['poisoned'])._prepareContext({});
    assert.equal(poisoned.profile.status.hpStart, -4);
    const healthy = await sheetFor({})._prepareContext({});
    assert.equal(healthy.profile.status.hpStart, 0);
  },

  'Terrain grants Avoid and Def': async () => {
    const ctx = await sheetFor({ terrain: 'water' })._prepareContext({});
    assert.equal(ctx.derived.avoid, 8);
    assert.equal(ctx.combatStatTotals.def, 5);
  },

  'Fliers ignore terrain Avoid/Def but still gain or lose HP': async () => {
    const fort = await sheetFor({ movementType: 'flier', terrain: 'fort' })._prepareContext({});
    assert.equal(fort.derived.avoid, 4);
    assert.equal(fort.terrainHpStart, 3);
    const miasma = await sheetFor({ movementType: 'flier', terrain: 'miasma' })._prepareContext({});
    assert.equal(miasma.terrainHpStart, -3);
  },

  'Transformed shifters add Gauge to Might and +2 Size': async () => {
    const system = { inventory: { weapons: ['w'], items: [], equipped: 'w' }, charge: 0, gauge: 4 };
    const ctx = await sheetFor(system, [weapon('w', 3, 'strike')])._prepareContext({});
    assert.equal(ctx.isTransformed, true);
    assert.equal(ctx.derived.power, 10);
    assert.equal(ctx.derived.size, 4);
    assert.ok(ctx.traits.includes('Furred'));

    const rested = await sheetFor({ ...system, gauge: 0 }, [weapon('w', 3, 'strike')])._prepareContext({});
    assert.equal(rested.isTransformed, false);
    assert.equal(rested.derived.power, 6);
    assert.equal(rested.derived.size, 2);
  },

  'Traits come from movement type, equipped weapon and free text': async () => {
    const ctx = await sheetFor(
      { movementType: 'cavalry', trait: 'Noble', inventory: { weapons: ['w'], items: [], equipped: 'w' } },
      [weapon('w', 0, 'curse')]
    )._prepareContext({});
    assert.deepEqual(ctx.traits.sort(), ['Fiendish', 'Furred', 'Noble']);
  },

  'Rough terrain costs 2 for foot, 3 for cavalry, 1 for fliers': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    const expected = { infantry: 2, armor: 2, cavalry: 3, flier: 1 };
    for (const [movementType, cost] of Object.entries(expected)) {
      const result = terrainMoveCost('forest', { movementType, skills: new Set() });
      assert.equal(result.cost, cost, movementType);
      assert.equal(result.passable, true);
    }
  },

  'Only fliers cross difficult terrain': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    for (const terrain of ['mountain', 'water']) {
      for (const movementType of ['infantry', 'armor', 'cavalry']) {
        assert.equal(terrainMoveCost(terrain, { movementType, skills: new Set() }).passable, false,
          `${movementType} should not cross ${terrain}`);
      }
      assert.equal(terrainMoveCost(terrain, { movementType: 'flier', skills: new Set() }).cost, 1);
    }
  },

  'Impassable terrain stops everyone including fliers': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    for (const movementType of ['infantry', 'armor', 'cavalry', 'flier']) {
      assert.equal(terrainMoveCost('wall', { movementType, skills: new Set() }).passable, false, movementType);
    }
  },

  'Mountain Climber, Seafarer and Acrobat ease the going': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    const climber = terrainMoveCost('mountain', { movementType: 'infantry', skills: new Set(['mountain-climber']) });
    assert.equal(climber.passable, true);
    assert.equal(climber.cost, 2);

    const seafarer = terrainMoveCost('water', { movementType: 'infantry', skills: new Set(['seafarer']) });
    assert.equal(seafarer.cost, 2);

    const acrobat = terrainMoveCost('forest', { movementType: 'infantry', skills: new Set(['acrobat']) });
    assert.equal(acrobat.cost, 1);
  },

  'Shadow Gambit ignores penalties, Coral Cover doubles them': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    assert.equal(terrainMoveCost('forest', { movementType: 'cavalry', skills: new Set(['shadow-gambit']) }).cost, 1);
    assert.equal(terrainMoveCost('forest', { movementType: 'cavalry', skills: new Set(['coral-cover']) }).cost, 6);
    // Neither skill opens up genuinely impassable ground.
    assert.equal(terrainMoveCost('wall', { movementType: 'infantry', skills: new Set(['shadow-gambit']) }).passable, false);
  },

  'Magic-wielding infantry cross desert unhindered': async () => {
    const { terrainMoveCost } = await import('../modules/rules.ts');
    const mage = { movementType: 'infantry', skills: new Set(), equipped: { group: 'anima' } };
    const knight = { movementType: 'infantry', skills: new Set(), equipped: { group: 'sword' } };
    assert.equal(terrainMoveCost('desert', mage).cost, 1);
    assert.equal(terrainMoveCost('desert', knight).cost, 2);
    // The exception is for infantry only.
    assert.equal(terrainMoveCost('desert', { movementType: 'cavalry', skills: new Set(), equipped: { group: 'anima' } }).cost, 3);
  }
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} rules checks passed.`);
process.exit(failed ? 1 : 0);
