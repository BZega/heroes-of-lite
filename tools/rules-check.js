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
    ux: { TextEditor: { implementation: { enrichHTML: async value => String(value) } } },
    api: {
      HandlebarsApplicationMixin: Base => Base,
      ApplicationV2: class {
        constructor(options) { this.options = options; }
        _onRender() {}
        _onClose() {}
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
globalThis.game = { actors: new Map(), scenes: new Map(), user: { isGM: true, targets: new Set() }, settings: { get: () => false } };
globalThis.canvas = null;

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
  document.toObject = () => ({ system: structuredClone(document.system) });
  const sheet = Object.create(HolActorSheet.prototype);
  Object.defineProperty(sheet, 'document', { value: document });
  return sheet;
}

const weapon = (id, might, weaponGroup = 'sword') => ({
  id, type: 'weapon', system: { might, weaponGroup }
});

async function setSceneFlag(scope, key, value) {
  this.flags ??= {}; this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value);
}

async function withTechniqueEncounter(run) {
  const previous = { game: globalThis.game, canvas: globalThis.canvas, hooks: globalThis.Hooks,
    chat: globalThis.ChatMessage, roll: globalThis.Roll, config: globalThis.CONFIG, ui: globalThis.ui,
    handlebars: foundry.applications.handlebars };
  const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
  const arts = ['sol', 'luna', 'astra', 'cease-conflict'].map(key => {
    const seed = seeds.find(seed => seed.id === `skill.${key}`);
    return { id: key, name: seed.name, type: 'skill', system: seed, flags: { 'heroes-of-lite': { sourceId: seed.id } } };
  });
  const actor = (id, speed) => {
    const actor = sheetFor({ level: 25, charge: 6, skills: arts.map(art => art.id), weaponProficiency: 'sword',
      stats: { hp: 100, atk: 3, spd: speed, dex: 3, def: 3, res: 3, luck: 3 },
      resources: { hp: { value: id === 'hero' ? 10 : 100 } },
      inventory: { equipped: 'w', weapons: ['w'], items: [] }
    }, [weapon('w', 6), ...arts]).document;
    Object.assign(actor, { id, uuid: `Actor.${id}`, name: id, isOwner: id === 'hero',
      testUserPermission: user => user.isGM || user.id === id,
      async update(changes) {
        for (const [path, value] of Object.entries(changes)) {
          const keys = path.split('.');
          let node = this;
          for (const key of keys.slice(0, -1)) node = node[key] ??= {};
          node[keys.at(-1)] = structuredClone(value);
        }
      } });
    return actor;
  };
  const hero = actor('hero', 8), foe = actor('foe', 3);
  const scene = { id: 'techniques', grid: { size: 100 }, tiles: [], tokens: [], setFlag: setSceneFlag };
  const token = (actor, x) => ({ id: actor.id, name: actor.name, actor, scene,
    document: { id: actor.id, uuid: `Scene.techniques.Token.${actor.id}`, actor, parent: scene,
      x, y: 0, width: 1, height: 1, flags: {}, texture: {} } });
  const attacker = token(hero, 0), defender = token(foe, 100);
  scene.tokens.push(attacker.document, defender.document);
  const owner = { id: 'hero', isGM: false, targets: new Set([defender]) };
  const gm = { id: 'gm', isGM: true, isSelf: true };
  const handlers = new Map(), messages = [], warnings = [];
  globalThis.game = { ...previous.game, combat: null, user: owner, users: { activeGM: gm, get: id => id === owner.id ? owner : gm } };
  globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: [attacker, defender] } };
  globalThis.Hooks = { on: (name, handler) => { handlers.set(name, handler); return 1; }, off() {} };
  globalThis.ui = { notifications: { warn: text => warnings.push(text), error: text => warnings.push(text) } };
  globalThis.CONFIG = { sounds: { dice: 'dice' } };
  globalThis.Roll = class {
    constructor(formula) { this.count = Number.parseInt(formula, 10); }
    async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 10 })) }]; return this; }
  };
  globalThis.ChatMessage = { getSpeaker: () => ({}), async create(data) {
    let finish;
    const message = { ...data, completed: new Promise(resolve => { finish = resolve; }),
      async delete() { finish('deleted'); }, async update(changes) { Object.assign(this, changes); finish('failed'); } };
    messages.push(message);
    return message;
  } };
  foundry.applications.handlebars = { renderTemplate: async () => 'combat result' };
  try { await run({ hero, foe, attacker, defender, owner, gm, messages, handlers, warnings }); }
  finally {
    globalThis.game = previous.game; globalThis.canvas = previous.canvas; globalThis.Hooks = previous.hooks;
    globalThis.ChatMessage = previous.chat; globalThis.Roll = previous.roll; globalThis.CONFIG = previous.config;
    globalThis.ui = previous.ui; foundry.applications.handlebars = previous.handlebars;
  }
}

async function withSeedRefines(run) {
  const { buildRefineIndex } = await import('../modules/refineIndex.ts');
  const previous = { items: game.items, packs: game.packs };
  const seeds = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
  const items = seeds.map(seed => ({ id: seed.id, name: seed.name, type: 'refine', system: seed,
    flags: { 'heroes-of-lite': { sourceId: seed.id } },
    toObject() { return structuredClone({ system: this.system, flags: this.flags }); } }));
  items.get = id => items.find(item => item.id === id);
  game.items = items;
  game.packs = [];
  game.packs.get = () => undefined;
  try {
    await buildRefineIndex();
    await run(items);
  } finally {
    game.items = previous.items;
    game.packs = previous.packs;
    await buildRefineIndex();
  }
}

async function withStrategyEncounter(run) {
  await withTechniqueEncounter(async fixture => {
    const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
    const previousDialog = foundry.applications.api.DialogV2;
    const previousDocument = globalThis.document;
    const assign = async function(changes) {
      for (const [path, value] of Object.entries(changes)) {
        const keys = path.split('.');
        let parent = this;
        for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
        parent[keys.at(-1)] = structuredClone(value);
      }
      return this;
    };
    const flag = async function(scope, key, value) { await this.update({ [`flags.${scope}.${key}`]: value }); };
    const collections = new Map();
    let serial = 0;
    for (const actor of [fixture.hero, fixture.foe]) {
      const entries = new Map(['w', ...actor.system.skills].map(id => [id, actor.items.get(id)]));
      collections.set(actor, entries);
      actor.items = { get: id => entries.get(id), find: fn => [...entries.values()].find(fn),
        some: fn => [...entries.values()].some(fn), [Symbol.iterator]: () => entries.values() };
      actor.flags = {};
      actor.system.skills = [];
      actor.system.money = 0;
      actor.system.resources.hp.value = 90;
      actor.setFlag = flag;
      actor.createEmbeddedDocuments = async (type, data) => {
        const documents = data.map(entry => ({ ...structuredClone(entry), id: `new-${++serial}`, disabled: false,
          toObject() { const { toObject, ...data } = this; return structuredClone(data); } }));
        if (type === 'ActiveEffect') actor.effects.push(...documents);
        else for (const item of documents) entries.set(item.id, item);
        return documents;
      };
      actor.deleteEmbeddedDocuments = async (type, ids) => {
        if (type === 'ActiveEffect') actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
        else for (const id of ids) entries.delete(id);
      };
    }
    const grant = (actor, key) => {
      const seed = seeds.find(seed => seed.id === `skill.${key}`);
      assert.ok(seed, key);
      const data = { id: key, name: seed.name, img: '', uuid: `${actor.uuid}.Item.${key}`, type: 'skill',
        system: structuredClone(seed), flags: { 'heroes-of-lite': { sourceId: seed.id } } };
      collections.get(actor).set(key, data);
      actor.system.skills.push(key);
      return data;
    };
    for (const token of [fixture.attacker, fixture.defender]) {
      Object.assign(token.document, { name: token.name, update: assign, setFlag: flag,
        disposition: token === fixture.attacker ? 1 : -1 });
    }
    const entries = [fixture.attacker, fixture.defender].map(token => ({
      id: `c-${token.id}`, actor: token.actor, token: token.document, flags: {}, update: assign, setFlag: flag
    }));
    const phases = { types: ['Player', 'Enemy', 'Partner'], assignments: { 'c-hero': 'Player', 'c-foe': 'Enemy' },
      index: 0, round: 1, activationRequired: true };
    const combat = { id: 'strategies', round: 1, combatants: entries,
      flags: { 'heroes-of-lite': { phases, activeUnit: { id: 'c-hero', round: 1, type: 'Player' } } },
      update: assign, setFlag: flag };
    game.combat = combat;
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; } }) };
    foundry.applications.api.DialogV2 = { confirm: async () => true, prompt: async () => null };
    try { await run({ ...fixture, grant, collections, entries, phases, combat }); }
    finally { foundry.applications.api.DialogV2 = previousDialog; globalThis.document = previousDocument; }
  });
}

async function updateCombatantFlags(data) {
  this.flags['heroes-of-lite'] ??= {};
  for (const [key, value] of Object.entries(data)) {
    this.flags['heroes-of-lite'][key.split('.').at(-1)] = structuredClone(value);
  }
}

const tests = {
  'Character level stepper can advance beyond level 20': async () => {
    const sheet = sheetFor({ level: 20 });
    const previous = foundry.utils.getProperty;
    foundry.utils.getProperty = (actor, field) => field === 'system.level' ? actor.system.level : undefined;
    sheet.document.update = async data => { sheet.document.system.level = data['system.level']; };
    try {
      await HolActorSheet._onAdjustField.call(sheet, {}, {
        dataset: { field: 'system.level', delta: '1', min: '1' }
      });
      assert.equal(sheet.document.system.level, 21);
      const template = await readFile(new URL('../templates/sheets/character-sheet.html', import.meta.url), 'utf8');
      assert.doesNotMatch(template, /(?:name="system\.level"[^>]*max="20"|data-field="system\.level"[^>]*data-max="20")/);
    } finally {
      foundry.utils.getProperty = previous;
    }
  },

  'Portrait picker updates only an owned character': async () => {
    const sheet = sheetFor({});
    let options;
    let opened = 0;
    const previous = foundry.applications.apps;
    foundry.applications.apps = { FilePicker: { implementation: class {
      constructor(value) { options = value; }
      async browse() { opened++; }
    } } };
    sheet.document.update = async data => { sheet.document.img = data.img; };
    try {
      sheet.document.isOwner = false;
      await HolActorSheet._onEditPortrait.call(sheet);
      assert.equal(opened, 0);
      sheet.document.isOwner = true;
      await HolActorSheet._onEditPortrait.call(sheet);
      assert.equal(opened, 1);
      assert.equal(options.type, 'image');
      options.callback('portraits/hero.webp');
      assert.equal(sheet.document.img, 'portraits/hero.webp');
    } finally {
      foundry.applications.apps = previous;
    }
  },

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
        name: 'Test', img: '', type: file === 'skill-sheet.html' ? 'skill' : 'consumable', pack: 'pack',
        system: { toObject: source => { assert.equal(source, false); return structuredClone(system); } }
      } });
      const context = await sheet._prepareContext({});
      const template = await readFile(new URL(`../templates/sheets/${file}`, import.meta.url), 'utf8');
      const html = Handlebars.compile(template)(context);
      assert.ok(html.includes(system.effect));
      assert.equal(context.isReadonly, true);
      if (system.prerequisite) {
        assert.ok(html.includes('Level 5 or higher'));
        assert.ok(html.includes('Bow proficiency'));
        assert.ok(!html.includes('level:5'));
        assert.ok(!html.includes('weapon:bow'));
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
    const scene = { id: 'scene', grid: { size: 100, type: 1 }, tiles: [], regions: [], tokens: [] };
    const token = (id, tokenActor, actorId, x) => ({
      id, name: id, actor: tokenActor,
      document: { id, actorId, actor: tokenActor, parent: scene, x, y: 0, width: 1, height: 1, texture: {} }
    });
    const attacker = token('hero-token', synthetic, 'hero', 0);
    const defender = token('enemy-token', enemy, 'enemy', 100);
    scene.tokens.push(attacker.document, defender.document);
    globalThis.canvas = { tokens: { controlled: [attacker] }, grid: { size: 100, distance: 1 } };
    game.user.targets = new Set([defender]);
    const errors = [];
    globalThis.ui = { notifications: { warn: message => errors.push(message), error: message => errors.push(message) } };
    globalThis.renderedForecast = null;
    await HolActorSheet.DEFAULT_OPTIONS.actions.attackTarget.call(sheet);
    assert.deepEqual(errors, []);
    assert.equal(globalThis.renderedForecast.app.attackerToken, attacker);
    assert.equal(globalThis.renderedForecast.app.defenderToken, defender);
    assert.equal(globalThis.renderedForecast.context.distance, 1);
  },

  'The attack action reports forecast rendering errors': async () => {
    const sheet = sheetFor({});
    const actor = sheet.document;
    Object.assign(actor, { id: 'hero', uuid: 'Actor.hero', token: null, isOwner: true, getActiveTokens: () => [] });
    const attacker = { id: 'a', actor, document: { actorId: 'hero', x: 0, y: 0, width: 1, height: 1 } };
    const defender = { id: 'b', actor: sheetFor({}).document, document: { x: 100, y: 0, width: 1, height: 1 } };
    globalThis.canvas = { tokens: { controlled: [attacker] }, grid: { size: 100, distance: 1 } };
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

  'The active GM validates and resolves player combat requests': async () => {
    const { registerCombatAuthority, resolveAuthoritativeCombat, requestCombat, requestWait } = await import('../modules/combat/authority.ts');
    const previousUser = game.user;
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    const attacker = sheetFor({ weaponProficiency: 'sword', inventory: { weapons: ['w'], items: [], equipped: 'w' } }, [weapon('w', 6)]).document;
    const defender = sheetFor({ weaponProficiency: 'sword', inventory: { weapons: ['w'], items: [], equipped: 'w' } }, [weapon('w', 3)]).document;
    const owner = { id: 'player', isGM: false, targets: new Set() };
    const other = { id: 'other', isGM: false, targets: new Set() };
    attacker.isOwner = true;
    attacker.testUserPermission = user => user.id === owner.id;
    for (const actor of [attacker, defender]) {
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.charge' in data) actor.system.charge = data['system.charge'];
      };
    }
    const scene = { id: 'scene', grid: { size: 100, distance: 1 }, tiles: [], setFlag: setSceneFlag };
    const makeToken = (id, actor, x) => ({
      id, name: id, actor, scene, document: { id, actor, x, y: 0, width: 1, height: 1, parent: scene, texture: {} }
    });
    const hero = makeToken('hero', attacker, 0);
    const enemy = makeToken('enemy', defender, 100);
    scene.tokens = [hero.document, enemy.document];
    owner.targets.add(enemy);
    globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: [hero, enemy] } };
    game.user = owner;
    game.users = { activeGM: { id: 'gm', isSelf: true, isGM: true }, get: id => id === owner.id ? owner : other };
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 20 })) }]; return this; }
    };
    const created = [];
    globalThis.ChatMessage = { create: async data => { created.push(data); return {}; }, getSpeaker: () => ({}) };
    foundry.applications.handlebars = { renderTemplate: async () => 'combat result' };
    globalThis.ui = { notifications: { error() {} } };
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, other), /do not control/);
    owner.targets.clear();
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, owner), /Target the defending/);
    owner.targets.add(enemy);
    defender.system.weaponProficiency = 'axe';
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, owner), /non-proficient/);
    defender.system.weaponProficiency = 'sword';
    await requestCombat(hero, enemy);
    assert.deepEqual(created[0].whisper, ['gm', 'player']);
    registerCombatAuthority();
    let finish;
    const completed = new Promise(resolve => { finish = resolve; });
    const request = { flags: created[0].flags, async delete() { finish('deleted'); } };
    handler(request, {}, 'player');
    assert.equal(await completed, 'deleted');
    assert.ok(defender.system.resources.hp.value < 15);
    assert.equal(attacker.system.charge, 1);
    assert.equal(created[1].content, 'combat result');
    globalThis.document = { createElement: () => ({
      set textContent(value) { this.innerHTML = value; }, innerHTML: ''
    }) };
    const oldError = console.error;
    console.error = () => {};
    try {
      const rejected = new Promise(resolve => {
        handler({ flags: created[0].flags, async update(data) { resolve(data); } }, {}, 'other');
      });
      assert.match((await rejected).content, /do not control/);
      assert.equal(attacker.system.charge, 1);
    } finally {
      console.error = oldError;
    }
    hero.document.uuid = 'Scene.scene.Token.hero';
    enemy.document.uuid = 'Scene.scene.Token.enemy';
    const heroEntry = {
      id: 'hero-combatant', actor: attacker, token: hero.document, flags: {},
      update: updateCombatantFlags,
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); }
    };
    const phases = { types: ['Player', 'Enemy'], assignments: { 'hero-combatant': 'Player' }, index: 0, round: 1 };
    game.combat = { combatants: [heroEntry], flags: { 'heroes-of-lite': { phases } } };
    enemy.document.x = 1000;
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, owner), /current weapon at that range/);
    assert.equal(heroEntry.flags['heroes-of-lite'], undefined);
    enemy.document.x = 100;
    await requestWait(hero);
    const waitRequest = created.at(-1);
    const waited = new Promise(resolve => {
      handler({ flags: waitRequest.flags, async delete() { resolve('deleted'); } }, {}, 'player');
    });
    assert.equal(await waited, 'deleted');
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, owner), /already ended/);
    phases.round = 2;
    defender.system.resources.hp.value = 15;
    const results = await Promise.allSettled([
      resolveAuthoritativeCombat(hero, enemy, owner),
      resolveAuthoritativeCombat(hero, enemy, owner)
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /already spent/);
    game.combat = null;
    game.users.activeGM.isSelf = false;
    await assert.rejects(resolveAuthoritativeCombat(hero, enemy, owner), /Only the active GM/);
    game.user = previousUser;
  },

  'The active GM validates and spends selected combat Strategies': async () => {
    const { registerCombatAuthority, resolveAuthoritativeCombat } =
      await import('../modules/combat/authority.ts');
    const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
    const art = { id: 'gamble', name: 'Gamble', type: 'skill',
      flags: { 'heroes-of-lite': { skillKey: 'skill.gamble' } },
      system: { type: 'strategy', tags: ['combatArt'] } };
    const attacker = sheetFor({
      skills: ['gamble'], charge: 1, weaponProficiency: 'sword', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 6), art]).document;
    const defender = sheetFor({}).document;
    attacker.uuid = 'Actor.strategy-attacker';
    defender.uuid = 'Actor.strategy-defender';
    const owner = { id: 'owner', isGM: false, targets: new Set() };
    attacker.isOwner = true;
    attacker.testUserPermission = user => user.id === owner.id;
    for (const actor of [attacker, defender]) {
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.charge' in data) actor.system.charge = data['system.charge'];
      };
    }
    const scene = { id: 'strategy-scene', grid: { size: 100 }, tiles: [], setFlag: setSceneFlag };
    const token = (id, actor, x) => ({
      id, name: id, actor, scene, document: { id, actor, x, y: 0, width: 1, height: 1, parent: scene, texture: {} }
    });
    const hero = token('hero', attacker, 0);
    const foe = token('foe', defender, 100);
    scene.tokens = [hero.document, foe.document];
    owner.targets.add(foe);
    const previous = { user: game.user, users: game.users, combat: game.combat, canvas: globalThis.canvas };
    game.user = owner;
    game.users = { activeGM: { id: 'gm', isSelf: true }, get: () => owner };
    game.combat = null;
    globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: [hero, foe] } };
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 20 })) }]; return this; }
    };
    const created = [];
    globalThis.ChatMessage = { create: async data => { created.push(data); return {}; }, getSpeaker: () => ({}) };
    foundry.applications.handlebars = { renderTemplate: async (_path, data) => {
      assert.ok(data.attackerSkills.includes('Gamble'));
      return 'combat result';
    } };
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    try {
      const forecast = new HolCombatForecast(hero, foe);
      assert.deepEqual((await forecast._prepareContext()).strategies.map(item => item.key), ['gamble']);
      const base = Object.getPrototypeOf(HolCombatForecast.prototype);
      const originalRender = base._onRender;
      base._onRender = () => {};
      const choice = new EventTarget();
      choice.dataset = { strategy: 'gamble' };
      choice.checked = true;
      forecast.element = { querySelector: () => null, querySelectorAll: selector => selector === 'input[data-strategy]' ? [choice] : [] };
      forecast.render = async () => forecast;
      forecast.close = async () => {};
      try {
        forecast._onRender({}, {});
        choice.dispatchEvent(new Event('change'));
        const context = await forecast._prepareContext();
        assert.equal(context.strategies[0].selected, true);
        assert.equal(context.attacker.hit, 5);
      } finally {
        base._onRender = originalRender;
      }
      await assert.rejects(resolveAuthoritativeCombat(hero, foe, owner, ['gamble', 'gamble']), /more than once/);
      await assert.rejects(resolveAuthoritativeCombat(hero, foe, owner, ['deep-bite']), /unavailable/);
      attacker.system.charge = 0;
      await assert.rejects(resolveAuthoritativeCombat(hero, foe, owner, ['gamble']), /Not enough Charge/);
      assert.equal(defender.system.resources.hp.value, 15);
      attacker.system.charge = 1;
      await HolCombatForecast._onFight.call(forecast);
      assert.deepEqual(created[0].flags['heroes-of-lite'].combatRequest.strategies, ['gamble']);
      registerCombatAuthority();
      const finished = new Promise(resolve => handler({
        flags: created[0].flags, async delete() { resolve('deleted'); }
      }, {}, owner.id));
      assert.equal(await finished, 'deleted');
      assert.equal(attacker.system.charge, 1);
      assert.ok(defender.system.resources.hp.value < 15);
    } finally {
      game.user = previous.user;
      game.users = previous.users;
      game.combat = previous.combat;
      globalThis.canvas = previous.canvas;
    }
  },

  'Technique dropdowns reserve and release Charge locally, stack per strike, and save actual costs through GM authority': async () => withTechniqueEncounter(async f => {
    const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
    const { registerCombatAuthority } = await import('../modules/combat/authority.ts');
    const forecast = new HolCombatForecast(f.attacker, f.defender);
    forecast.render = async () => forecast;
    forecast.close = async () => {};
    const choose = (strike, slot, value) => {
      const select = new EventTarget();
      select.dataset = { techniqueSide: 'attacker', techniqueStrike: String(strike), techniqueSlot: String(slot) };
      select.value = value;
      forecast.element = { querySelector: () => null, querySelectorAll: selector => selector === 'select[data-technique-side]' ? [select] : [] };
      forecast._onRender({}, {});
      select.dispatchEvent(new Event('change'));
    };
    choose(0, 0, 'sol');
    let context = await forecast._prepareContext();
    assert.deepEqual(context.chargePools.map(pool => pool.remaining), [3, 6]);
    assert.equal(f.hero.system.charge, 6);
    assert.equal(context.techniqueStrikes.find(row => row.side === 'defender').canEdit, false);
    choose(0, 1, 'luna');
    assert.equal((await forecast._prepareContext()).chargePools[0].remaining, 0);
    choose(1, 0, 'astra');
    assert.match(f.warnings.at(-1), /Not enough Charge/);
    choose(0, 0, '');
    assert.equal((await forecast._prepareContext()).chargePools[0].remaining, 3);
    choose(0, 0, '');
    assert.equal((await forecast._prepareContext()).chargePools[0].remaining, 6);
    await HolCombatForecast._onCancel.call(forecast);
    assert.equal(f.hero.system.charge, 6);
    choose(0, 0, 'sol');
    choose(1, 0, 'luna');
    registerCombatAuthority();
    await HolCombatForecast._onFight.call(forecast);
    const request = f.messages[0];
    assert.deepEqual(request.flags['heroes-of-lite'].combatRequest.techniques, [
      { side: 'attacker', strike: 0, skills: ['sol'] }, { side: 'attacker', strike: 1, skills: ['luna'] }
    ]);
    assert.equal(f.hero.system.charge, 6);
    f.handlers.get('createChatMessage')(request, {}, f.owner.id);
    assert.equal(await request.completed, 'deleted');
    assert.equal(f.hero.system.charge, 1, '6 initial - 6 actual Technique cost + 1 earned');
    assert.equal(f.foe.system.charge, 7);
  }),
  'Live Charge or strike-order changes block stale Technique plans until selections are cleared': async () => withTechniqueEncounter(async f => {
    const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
    const forecast = new HolCombatForecast(f.attacker, f.defender);
    forecast._techniques = [{ side: 'attacker', strike: 1, skills: ['sol'] }];
    f.hero.system.charge = 2;
    let context = await forecast._prepareContext();
    assert.match(context.selectionError, /Not enough Charge/);
    assert.equal(context.chargePools[0].remaining, 0);
    assert.equal(context.outOfRange, true);
    await HolCombatForecast._onFight.call(forecast);
    assert.equal(f.messages.length, 0);
    f.hero.system.charge = 6; f.hero.system.stats.spd = 3;
    context = await forecast._prepareContext();
    assert.match(context.selectionError, /strike order/);
    forecast.render = async () => forecast;
    HolCombatForecast._onResetArts.call(forecast);
    assert.equal((await forecast._prepareContext()).selectionError, '');
  }),
  'The GM revalidates Technique ownership and funds, releases KO-skipped costs, and applies Cease Conflict disarming': async () => withTechniqueEncounter(async f => {
    const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
    const choices = [{ side: 'defender', strike: 0, skills: ['sol'] }];
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, [], choices), /defender's owner/);
    assert.equal(f.hero.system.charge, 6);
    f.hero.system.charge = 2;
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.gm, [],
      [{ side: 'attacker', strike: 0, skills: ['sol'] }]), /Not enough Charge/);
    assert.equal(f.foe.system.resources.hp.value, 100);
    f.hero.system.charge = 6;
    f.foe.system.resources.hp.value = 1;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, [],
      [{ side: 'attacker', strike: 0, skills: ['sol'] }, { side: 'attacker', strike: 1, skills: ['luna'] }]);
    assert.equal(f.hero.system.charge, 4);
    f.foe.system.resources.hp.value = 100;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.gm, [], choices);
    assert.equal(f.foe.system.charge, 5, '7 after previous combat - 3 Technique + 1 earned');
    f.hero.system.charge = 6;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.gm, [],
      [{ side: 'attacker', strike: 0, skills: ['cease-conflict'] }]);
    assert.equal(f.foe.system.inventory.equipped, '');
    assert.equal(f.hero.system.charge, 5);
  }),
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
      id: 'herb', name: '<Herb>', type: 'consumable',
      system: { range: 'Self', uses: 6, effect: 'User regains 10HP', temporaryStatBonuses: {} },
      async update(data) { this.system.uses = data['system.uses']; }
    };
    const actor = sheetFor({ resources: { hp: { value: 3 } },
      inventory: { weapons: [], items: ['herb'], equipped: '' } }, [herb]).document;
    actor.update = async data => { actor.system.resources.hp.value = data['system.resources.hp.value']; };
    const messages = [];
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; }, getSpeaker: () => ({}) };
    await useConsumable({ name: '<Hero>', actor, document: {} }, herb.id);
    assert.equal(actor.system.resources.hp.value, 13);
    assert.equal(herb.system.uses, 5);
    assert.match(messages[0].content, /&lt;Herb&gt;/);
    assert.match(messages[0].content, /&lt;Hero&gt;/);
  },

  'Configured-phase consumables are validated and spent by the active GM': async () => {
    const { registerCombatAuthority, resolveAuthoritativeConsumable, resolveAuthoritativeWait } =
      await import('../modules/combat/authority.ts');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const herb = {
      id: 'herb', name: 'Herb', type: 'consumable',
      system: { range: 'Self', uses: 2, effect: 'User regains 10HP', temporaryStatBonuses: {} },
      async update(data) { this.system.uses = data['system.uses']; }
    };
    const torch = { id: 'torch', name: 'Torch', type: 'consumable',
      system: { range: 'Self', uses: 1, effect: 'Increases sight', temporaryStatBonuses: {} } };
    const barrier = { id: 'barrier', name: 'Barrier', type: 'consumable',
      system: { range: '1', uses: 1, effect: 'Creates a barrier', temporaryStatBonuses: {} } };
    const antidote = { id: 'antidote', name: 'Antitoxin', type: 'consumable',
      system: { range: 'Self', uses: 1, effect: 'Removes poisoned status from user', temporaryStatBonuses: {} },
      async update(data) { this.system.uses = data['system.uses']; } };
    const tonic = { id: 'tonic', name: 'Attack Tonic', type: 'consumable', flags: {},
      system: { range: 'Self', uses: 1, effect: 'User gains +2 Attack', temporaryStatBonuses: { atk: 2 } },
      async update(data) { this.system.uses = data['system.uses']; } };
    const actor = sheetFor({
      resources: { hp: { value: 3 } },
      inventory: { weapons: [], items: ['herb', 'torch', 'barrier', 'antidote', 'tonic'], equipped: '' }
    }, [herb, torch, barrier, antidote, tonic]).document;
    const owner = { id: 'owner', isGM: false, targets: new Set() };
    const other = { id: 'other', isGM: false, targets: new Set() };
    actor.isOwner = true;
    actor.testUserPermission = user => user.id === owner.id;
    actor.update = async data => {
      if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
    };
    actor.deleteEmbeddedDocuments = async (_type, ids) => {
      actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
    };
    actor.createEmbeddedDocuments = async (_type, data) => {
      actor.effects.push(...data.map(effect => ({ id: 'tonic-effect', disabled: false, ...effect })));
    };
    const scene = { id: 'map', tiles: [] };
    const token = { id: 'hero', name: 'Hero', actor, document: { uuid: 'Scene.map.Token.hero', actor, parent: scene } };
    const entry = { id: 'c1', actor, token: token.document, flags: {},
      update: updateCombatantFlags,
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const phases = { types: ['Player', 'Enemy'], assignments: { c1: 'Player' }, index: 0, round: 1 };
    const previous = { combat: game.combat, users: game.users, user: game.user, canvas: globalThis.canvas,
      dialog: foundry.applications.api.DialogV2 };
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    globalThis.canvas = { scene, tokens: { placeables: [token] } };
    const created = [];
    globalThis.ChatMessage = { create: async data => { created.push(data); return {}; }, getSpeaker: () => ({}) };
    game.combat = { id: 'encounter', combatants: [entry], flags: { 'heroes-of-lite': { phases } } };
    game.user = owner;
    game.users = { activeGM: { id: 'gm', isSelf: true }, get: id => id === owner.id ? owner : other };
    try {
      foundry.applications.api.DialogV2 = { confirm: async () => false };
      registerCombatAuthority();
      const menu = new HolActionMenu(token);
      assert.equal((await menu._prepareContext()).canAct, true);
      await assert.rejects(resolveAuthoritativeConsumable(token, 'herb', other), /do not control/);
      await assert.rejects(resolveAuthoritativeConsumable(token, 'missing', owner), /not in this unit/);
      await assert.rejects(resolveAuthoritativeConsumable(token, 'torch', owner), /not automated/);
      await assert.rejects(resolveAuthoritativeConsumable(token, 'barrier', owner), /self-use/);
      assert.equal(entry.flags['heroes-of-lite'], undefined);

      await HolActionMenu._onUseItem.call({ token, refresh() {} }, {}, { dataset: { itemId: 'herb' } });
      assert.equal(created.length, 0);
      foundry.applications.api.DialogV2.confirm = async () => true;
      await HolActionMenu._onUseItem.call({ token, refresh() {} }, {}, { dataset: { itemId: 'herb' } });
      assert.deepEqual(created[0].flags['heroes-of-lite'].consumableRequest,
        { sceneId: 'map', attackerId: 'hero', itemId: 'herb' });
      const completed = new Promise(resolve => {
        handler({ flags: created[0].flags, async delete() { resolve('deleted'); } }, {}, owner.id);
      });
      assert.equal(await completed, 'deleted');
      const spentMenu = await menu._prepareContext();
      assert.equal(spentMenu.canAct, false);
      assert.match(spentMenu.actionReason, /already spent/);
      assert.equal(actor.system.resources.hp.value, 13);
      assert.equal(herb.system.uses, 1);
      await assert.rejects(resolveAuthoritativeConsumable(token, 'herb', owner), /already spent/);
      assert.equal(spentMenu.canWait, true);
      await resolveAuthoritativeWait(token, owner);
      await assert.rejects(resolveAuthoritativeWait(token, owner), /already ended/);

      phases.round = 2;
      const results = await Promise.allSettled([
        resolveAuthoritativeConsumable(token, 'herb', owner),
        resolveAuthoritativeConsumable(token, 'herb', owner)
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(herb.system.uses, 0);
      assert.equal(actor.system.resources.hp.value, 15);
      phases.round = 3;
      await assert.rejects(resolveAuthoritativeConsumable(token, 'herb', owner), /no valid uses/);
      assert.equal(entry.flags['heroes-of-lite'].wholeAction.round, 2);
      phases.index = 1;
      await assert.rejects(resolveAuthoritativeConsumable(token, 'herb', owner), /outside its unit type phase/);
      phases.index = 0;
      actor.effects.push({ id: 'poison', disabled: false, ...statusEffectData('poisoned') });
      await resolveAuthoritativeConsumable(token, 'antidote', owner);
      assert.equal(actor.effects.length, 0);
      assert.equal(antidote.system.uses, 0);
      phases.round = 4;
      await resolveAuthoritativeConsumable(token, 'tonic', owner);
      assert.equal(actor.effects[0].name, 'Attack Tonic');
      assert.equal(tonic.system.uses, 0);
    } finally {
      game.combat = previous.combat;
      game.users = previous.users;
      game.user = previous.user;
      globalThis.canvas = previous.canvas;
      foundry.applications.api.DialogV2 = previous.dialog;
    }
  },

  'Equipment changes spend half actions through the active GM': async () => {
    const { resolveAuthoritativeEquipment, resolveAuthoritativeWait, resolveAuthoritativeTransform } =
      await import('../modules/combat/authority.ts');
    const blade = weapon('blade', 4);
    const axe = weapon('axe', 4, 'axe');
    const actor = sheetFor({
      weaponProficiency: 'sword', inventory: { weapons: ['blade', 'axe'], items: [], equipped: '' }
    }, [blade, axe]).document;
    const owner = { id: 'owner', isGM: false, targets: new Set() };
    actor.testUserPermission = user => user.id === owner.id;
    actor.update = async data => { actor.system.inventory.equipped = data['system.inventory.equipped']; };
    const token = { id: 'hero', name: 'Hero', actor, document: { uuid: 'Scene.map.Token.hero' } };
    const entry = { id: 'c1', actor, token: token.document, flags: {},
      async update(changes) {
        this.flags['heroes-of-lite'] ??= {};
        for (const [key, value] of Object.entries(changes)) {
          this.flags['heroes-of-lite'][key.split('.').at(-1)] = structuredClone(value);
        }
      },
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = value; } };
    const phases = { types: ['Player', 'Enemy'], assignments: { c1: 'Player' }, index: 0, round: 1 };
    const previous = { combat: game.combat, users: game.users };
    game.combat = { combatants: [entry], flags: { 'heroes-of-lite': { phases } } };
    game.users = { activeGM: { isSelf: true } };
    try {
      await assert.rejects(resolveAuthoritativeEquipment(token, 'axe', owner), /proficiency/);
      assert.deepEqual(entry.flags, {});
      await resolveAuthoritativeEquipment(token, 'blade', owner);
      assert.equal(actor.system.inventory.equipped, 'blade');
      assert.equal(entry.flags['heroes-of-lite'].halfActions.count, 1);
      await assert.rejects(resolveAuthoritativeTransform(token, owner), /before using any actions/);
      await resolveAuthoritativeEquipment(token, '', owner);
      assert.equal(actor.system.inventory.equipped, '');
      assert.equal(entry.flags['heroes-of-lite'].halfActions.count, 2);
      await resolveAuthoritativeWait(token, owner);
      assert.equal(entry.flags['heroes-of-lite'].endedTurn.round, 1);
      phases.round = 2;
      await resolveAuthoritativeEquipment(token, 'blade', owner);
      assert.equal(entry.flags['heroes-of-lite'].halfActions.count, 1);
      await resolveAuthoritativeWait(token, owner);
      assert.equal(entry.flags['heroes-of-lite'].wholeAction.round, 2);
    } finally {
      game.combat = previous.combat;
      game.users = previous.users;
    }
  },

  'Selecting one token opens its action panel and deselecting closes it': async () => {
    const previousData = foundry.data;
    foundry.data = { fields: {} };
    const { registerActionSelection } = await import('../modules/automation/register.ts');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const original = { hooks: globalThis.Hooks, canvas: globalThis.canvas, select: HolActionMenu.select };
    const callbacks = new Map();
    const selections = [];
    globalThis.Hooks = { on: (name, callback) => callbacks.set(name, callback) };
    const listeners = new Map();
    const token = { id: 'hero', on: (name, handler) => listeners.set(name, handler),
      off: name => listeners.delete(name) };
    globalThis.canvas = { tokens: { controlled: [token] } };
    HolActionMenu.select = async selected => { selections.push(selected); };
    try {
      registerActionSelection();
      assert.equal(callbacks.has('renderTokenHUD'), false);
      callbacks.get('controlToken')();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(selections[0], token);
      callbacks.get('drawToken')(token);
      listeners.get('pointertap')();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(selections[1], token, 'clicking an already-selected unit reopens its action panel');
      canvas.tokens.controlled = [];
      callbacks.get('controlToken')();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(selections[2], null);
    } finally {
      globalThis.Hooks = original.hooks;
      globalThis.canvas = original.canvas;
      HolActionMenu.select = original.select;
      foundry.data = previousData;
    }
  },

  'An open action panel refreshes after activation and after actions are spent': async () => {
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const actor = sheetFor({}).document;
    actor.uuid = 'Actor.hero'; actor.isOwner = true;
    const token = { id: 'hero', name: 'Hero', actor, document: { uuid: 'Token.hero', actor } };
    const entry = { id: 'c1', actor, token: token.document, flags: {} };
    const phases = { types: ['Player'], assignments: { c1: 'Player' }, index: 0, round: 1, activationRequired: true };
    const combat = { combatants: [entry], flags: { 'heroes-of-lite': { phases } } };
    const previous = { combat: game.combat, user: game.user, hooks: globalThis.Hooks };
    const hooks = {};
    globalThis.Hooks = { on: (name, callback) => { hooks[name] = callback; return 1; }, off() {} };
    game.combat = combat; game.user = { targets: new Set() };
    const menu = new HolActionMenu(token);
    menu._trackPosition = () => {};
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const contexts = [];
    menu.render = async () => {
      contexts.push(await menu._prepareContext());
      if (contexts.length === 1) await gate;
      return menu;
    };
    try {
      menu._onRender({}, {});
      assert.equal((await menu._prepareContext()).canAct, false);
      combat.flags['heroes-of-lite'].activeUnit = { id: 'c1', round: 1, type: 'Player' };
      hooks.updateCombat(combat);
      await new Promise(resolve => setTimeout(resolve, 10));
      entry.flags['heroes-of-lite'] = { wholeAction: { round: 1, type: 'Player' } };
      hooks.updateCombatant(entry);
      await new Promise(resolve => setTimeout(resolve, 10));
      release();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(contexts.length, 2);
      assert.equal(contexts[0].canAct, true);
      assert.equal(contexts[1].canAct, false);
      assert.equal(contexts[1].canWait, true);
      menu._onClose({});
    } finally {
      game.combat = previous.combat; game.user = previous.user; globalThis.Hooks = previous.hooks;
    }
  },

  'Target refresh waits for the initial action panel render and reports underlying errors': async () => {
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const previous = { hooks: globalThis.Hooks, ui: globalThis.ui, active: HolActionMenu._active,
      initialPosition: HolActionMenu._initialPosition, render: HolActionMenu.prototype.render,
      track: HolActionMenu.prototype._trackPosition, error: console.error };
    const hooks = {}, notices = [], logs = [];
    globalThis.Hooks = { on: (name, callback) => { hooks[name] = callback; return 1; }, off() {} };
    globalThis.ui = { notifications: { error: message => notices.push(message) } };
    console.error = (...args) => logs.push(args);
    HolActionMenu._active = null;
    HolActionMenu._initialPosition = () => ({ left: 0, top: 0 });
    HolActionMenu.prototype._trackPosition = () => {};
    let release, rendering = false, renders = 0, fail = false;
    const gate = new Promise(resolve => { release = resolve; });
    HolActionMenu.prototype.render = async function() {
      assert.equal(rendering, false, 'action panel renders must not overlap');
      rendering = true;
      try {
        renders++;
        if (renders === 1) { this._onRender({}, {}); await gate; }
        if (fail) throw new Error('test target forecast failure');
        return this;
      } finally { rendering = false; }
    };
    const token = { actor: { type: 'unit', isOwner: true }, document: {} };
    try {
      const opening = HolActionMenu.select(token);
      await new Promise(resolve => setTimeout(resolve, 0));
      hooks.targetToken();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(renders, 1, 'targeting during initial rendering is queued');
      release();
      await opening;
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(renders, 2);
      assert.deepEqual(notices, []);
      fail = true;
      hooks.targetToken();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.match(notices[0], /test target forecast failure/);
      assert.match(logs[0][1].message, /test target forecast failure/);
      HolActionMenu._active._onClose({});
    } finally {
      HolActionMenu._active = previous.active;
      HolActionMenu._initialPosition = previous.initialPosition;
      HolActionMenu.prototype.render = previous.render;
      HolActionMenu.prototype._trackPosition = previous.track;
      globalThis.Hooks = previous.hooks;
      globalThis.ui = previous.ui;
      console.error = previous.error;
    }
  },

  'Overlapping unit selections open one action panel and pending refreshes never reopen a closed one': async () => {
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const base = Object.getPrototypeOf(HolActionMenu.prototype);
    const previous = { hooks: globalThis.Hooks, active: HolActionMenu._active,
      initialPosition: HolActionMenu._initialPosition, render: HolActionMenu.prototype.render,
      track: HolActionMenu.prototype._trackPosition, close: base.close };
    globalThis.Hooks = { on: () => 1, off() {} };
    HolActionMenu._active = null;
    HolActionMenu._initialPosition = () => ({ left: 0, top: 0 });
    HolActionMenu.prototype._trackPosition = () => {};
    const renders = [];
    HolActionMenu.prototype.render = async function (options = {}) {
      renders.push({ app: this, force: !!options.force });
      return this;
    };
    base.close = async function () { await new Promise(resolve => setTimeout(resolve, 5)); return this; };
    const unit = () => ({ actor: { type: 'unit', isOwner: true }, document: {} });
    const other = unit(), token = unit();
    try {
      await HolActionMenu.select(other);
      // Activation both controls the token and opens its panel.
      await Promise.all([HolActionMenu.select(token), HolActionMenu.select(token)]);
      await new Promise(resolve => setTimeout(resolve, 10));
      const panels = new Set(renders.filter(entry => entry.app.token === token).map(entry => entry.app));
      assert.equal(panels.size, 1, 'one panel per selected unit');
      assert.deepEqual(renders.map(entry => entry.force), [true, true, false], 'refreshes do not force a render');
      const panel = HolActionMenu._active;
      panel.refresh();
      await panel.close();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(renders.length, 3, 'a refresh pending at close does not reopen the panel');
      assert.equal(HolActionMenu._active, null);
    } finally {
      HolActionMenu._active = previous.active;
      HolActionMenu._initialPosition = previous.initialPosition;
      HolActionMenu.prototype.render = previous.render;
      HolActionMenu.prototype._trackPosition = previous.track;
      if (previous.close) base.close = previous.close; else delete base.close;
      globalThis.Hooks = previous.hooks;
    }
  },

  'Action panel remembers each user drag and keeps reopened positions on screen': async () => {
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const previous = { user: game.user, settings: game.settings, ui: globalThis.ui,
      window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
      saved: HolActionMenu._savedPosition, write: HolActionMenu._positionWrite, active: HolActionMenu._active,
      render: HolActionMenu.prototype.render, close: HolActionMenu.prototype.close };
    class Header extends EventTarget {
      closest(selector) { return selector === '.window-header' ? this : null; }
    }
    const storage = new Map();
    const writes = [];
    globalThis.Element = Header;
    globalThis.document = new EventTarget();
    globalThis.window = { innerWidth: 1200, innerHeight: 800 };
    globalThis.ui = {
      controls: { element: { getBoundingClientRect: () => ({ right: 132, width: 120 }) } },
      nav: { element: { getBoundingClientRect: () => ({ bottom: 64, height: 48 }) } },
      notifications: { error: message => { throw new Error(message); } }
    };
    game.user = { id: 'alice' };
    game.settings = {
      get: () => storage.get(game.user.id) ?? {},
      set: async (_scope, _key, value) => {
        writes.push(value);
        storage.set(game.user.id, value);
      }
    };
    HolActionMenu._savedPosition = null;
    HolActionMenu._positionWrite = Promise.resolve();
    const menu = new HolActionMenu({});
    menu.element = new Header();
    menu.position = { left: 140, top: 72 };
    const event = (type, pointerId = 1) => {
      const e = new Event(type);
      Object.defineProperty(e, 'pointerId', { value: pointerId });
      return e;
    };
    try {
      assert.deepEqual(HolActionMenu._initialPosition(), { left: 140, top: 72 });
      menu._trackPosition();
      menu.element.dispatchEvent(event('pointerdown'));
      document.dispatchEvent(event('pointerup'));
      await HolActionMenu._positionWrite;
      assert.equal(writes.length, 0);

      menu.element.dispatchEvent(event('pointerdown'));
      menu.position = { left: 430, top: 215 };
      document.dispatchEvent(event('pointerup'));
      assert.deepEqual(HolActionMenu._initialPosition(), { left: 430, top: 215 });
      await HolActionMenu._positionWrite;
      assert.deepEqual(storage.get('alice'), { left: 430, top: 215 });
      const opened = [];
      HolActionMenu._active = null;
      HolActionMenu.prototype.render = async function () { opened.push(this); return this; };
      HolActionMenu.prototype.close = async function () { return this; };
      const actor = { type: 'unit', isOwner: true };
      await HolActionMenu.select({ actor });
      await HolActionMenu.select({ actor });
      assert.equal(opened.length, 2);
      assert.deepEqual(opened[1].options.position, { left: 430, top: 215 });

      menu.element.dispatchEvent(event('pointerdown'));
      menu.position = { left: 500, top: 250 };
      document.dispatchEvent(event('pointercancel'));
      document.dispatchEvent(event('pointerup'));
      await HolActionMenu._positionWrite;
      assert.equal(writes.length, 1);
      game.user = { id: 'bob' };
      assert.deepEqual(HolActionMenu._initialPosition(), { left: 140, top: 72 });
      game.user = { id: 'alice' };
      window.innerWidth = 500;
      window.innerHeight = 200;
      assert.deepEqual(HolActionMenu._initialPosition(), { left: 180, top: 160 });
    } finally {
      menu._positionListeners?.abort();
      game.user = previous.user;
      game.settings = previous.settings;
      globalThis.ui = previous.ui;
      globalThis.window = previous.window;
      globalThis.document = previous.document;
      globalThis.Element = previous.Element;
      HolActionMenu._savedPosition = previous.saved;
      HolActionMenu._positionWrite = previous.write;
      HolActionMenu._active = previous.active;
      HolActionMenu.prototype.render = previous.render;
      HolActionMenu.prototype.close = previous.close;
    }
  },

  'Action folders toggle and insufficient Charge is reported before requesting a skill': async () => {
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const menu = { _folder: '', refresh() {} };
    const folder = name => HolActionMenu._onFolder.call(menu, {}, { dataset: { folder: name } });
    folder('skills');
    assert.equal(menu._folder, 'skills');
    folder('attack');
    assert.equal(menu._folder, 'attack');
    folder('attack');
    assert.equal(menu._folder, '');
    const skill = { id: 'alert', name: 'Alert Stance', type: 'skill',
      flags: { 'heroes-of-lite': { skillKey: 'skill.alert-stance' } },
      system: { type: 'action', tags: [] } };
    const actor = sheetFor({ skills: ['alert'], charge: 0 }, [skill]).document;
    const previous = globalThis.ui;
    let message = '';
    globalThis.ui = { notifications: { error: value => { message = value; } } };
    try {
      await HolActionMenu._onActionSkill.call({ token: { actor } }, {}, { dataset: { skillId: 'alert' } });
      assert.equal(message, 'Not enough charge');
    } finally {
      globalThis.ui = previous;
    }
  },

  'Action skills use GM authority and expire on the correct phase': async () => {
    const { registerCombatAuthority, resolveAuthoritativeActionSkill, resolveAuthoritativeActivation } = await import('../modules/combat/authority.ts');
    const { advanceUnitPhase } = await import('../modules/combat/phases.ts');
    const { buildUnitProfile } = await import('../modules/rules.ts');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const skill = (id, type = 'action') => ({
      id, name: id, img: '', uuid: `Item.${id}`, type: 'skill',
      flags: { 'heroes-of-lite': { skillKey: `skill.${id}` } }, system: { type, tags: [] }
    });
    const skills = ['rally-offenses', 'rally-movement', 'bliss', 'alert-stance', 'dark-spikes',
      'gm.upheaval', 'gm.self-destruct'].map(id => skill(id));
    skills.push(skill('quickened-pulse', 'passive'));
    const hero = sheetFor({ skills: skills.map(item => item.id), charge: 4 }, skills).document;
    const ally = sheetFor({ charge: 2 }).document;
    const enemy = sheetFor({}).document;
    const distantEnemy = sheetFor({}).document;
    let effectId = 0;
    for (const [index, actor] of [hero, ally, enemy, distantEnemy].entries()) {
      actor.id = `action-actor-${index}`;
      actor.uuid = `Actor.${actor.id}`;
      actor.isOwner = true;
      actor.testUserPermission = user => user.id === 'owner';
      actor.update = async data => {
        if ('system.charge' in data) actor.system.charge = data['system.charge'];
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
      };
      actor.createEmbeddedDocuments = async (_type, data) => {
        const effects = data.map(effect => ({ id: `effect-${++effectId}`, disabled: false, ...structuredClone(effect) }));
        actor.effects.push(...effects);
        return effects;
      };
      actor.deleteEmbeddedDocuments = async (_type, ids) => {
        actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
      };
    }
    const scene = { id: 'map', grid: { size: 100 }, tiles: [] };
    const tokens = [hero, ally, enemy, distantEnemy].map((actor, index) => {
      const document = { uuid: `Scene.map.Token.${index}`, actor, parent: scene, x: index * 100,
        y: 0, width: 1, height: 1 };
      return { id: `t${index}`, name: actor.name, actor, scene, document };
    });
    scene.tokens = tokens.map(token => token.document);
    let removed = false;
    tokens[0].document.delete = async () => { removed = true; };
    const entries = tokens.map((token, index) => ({
      id: `c${index}`, actor: token.actor, token: token.document, flags: {},
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); }
    }));
    const phases = { types: ['Player', 'Enemy', 'Partner'],
      assignments: { c0: 'Player', c1: 'Partner', c2: 'Enemy', c3: 'Enemy' }, index: 0, round: 1 };
    const combat = { id: 'action-combat', combatants: entries, flags: { 'heroes-of-lite': { phases } },
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const owner = { id: 'owner', isGM: false, targets: new Set([tokens[1]]) };
    const stranger = { id: 'stranger', isGM: false, targets: new Set([tokens[1]]) };
    const previous = { users: game.users, user: game.user, combat: game.combat, canvas: globalThis.canvas,
      document: globalThis.document, dialog: foundry.applications.api.DialogV2 };
    game.user = owner;
    game.users = { activeGM: { id: 'gm', isSelf: true }, get: id => id === owner.id ? owner : stranger };
    game.combat = combat;
    globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: tokens } };
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    const messages = [];
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; } };
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    foundry.applications.api.DialogV2 = { prompt: async () => [0] };
    try {
      registerCombatAuthority();
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], tokens[1], ['rally-offenses'], stranger), /do not control/);
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], tokens[2], ['rally-offenses'], owner), /Target the ally/);
      tokens[1].document.x = 300;
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], tokens[1], ['rally-offenses'], owner), /adjacent/);
      tokens[1].document.x = 100;
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], tokens[1], ['rally-offenses', 'bliss'], owner), /Only Rally/);
      assert.equal(entries[0].flags['heroes-of-lite'], undefined);

      await HolActionMenu._onActionSkill.call({ token: tokens[0], target: tokens[1], refresh() {} }, {},
        { dataset: { skillId: 'rally-offenses' } });
      assert.deepEqual(messages[0].flags['heroes-of-lite'].actionSkillRequest.skillIds, ['rally-offenses', 'rally-movement']);
      const finished = new Promise(resolve => handler({
        flags: messages[0].flags, async delete() { resolve('deleted'); }
      }, {}, owner.id));
      assert.equal(await finished, 'deleted');
      assert.equal(ally.effects.length, 2);
      assert.deepEqual(ally.effects[0].changes.map(change => [change.key, change.value]),
        [['system.bonuses.atk', 3], ['system.modifiers.hit', 1]]);
      assert.equal(ally.effects[1].changes[0].key, 'system.modifiers.mov');
      ally.system.modifiers.mov = 1;
      assert.equal(buildUnitProfile(ally).derived.move, 6);
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], tokens[1], ['bliss'], owner), /already spent/);
      ally.effects.push({ id: 'end', flags: { 'heroes-of-lite': { buff: {
        kind: 'phaseSkill', key: 'test', encounterId: combat.id, phaseOwner: 'Player', expires: 'phaseEnd'
      } } } });
      await advanceUnitPhase(combat);
      assert.equal(ally.effects.length, 2);
      await advanceUnitPhase(combat);
      assert.equal(ally.effects.length, 2);
      await advanceUnitPhase(combat);
      assert.equal(ally.effects.length, 0);

      await resolveAuthoritativeActivation(tokens[0], owner);
      await resolveAuthoritativeActionSkill(tokens[0], tokens[1], ['bliss'], owner);
      assert.equal(hero.system.charge, 0);
      assert.equal(ally.system.charge, 5);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      hero.system.charge = 1;
      await resolveAuthoritativeActivation(tokens[0], owner);
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], null, ['alert-stance'], owner), /Not enough Charge/);
      hero.system.charge = 2;
      await resolveAuthoritativeActionSkill(tokens[0], null, ['alert-stance'], owner);
      assert.equal(hero.system.charge, 0);
      assert.deepEqual(hero.effects[0].changes.map(change => [change.key, change.value]), [['system.modifiers.avoid', 5]]);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      assert.equal(hero.effects.length, 1);
      await advanceUnitPhase(combat);
      assert.equal(hero.effects.length, 0);

      hero.system.charge = 3;
      await resolveAuthoritativeActivation(tokens[0], owner);
      const unassigned = { actor: sheetFor({}).document, uuid: 'Scene.map.Token.unassigned' };
      scene.tokens.push(unassigned);
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], null, ['dark-spikes'], owner), /Assign every unit/);
      scene.tokens.pop();
      await resolveAuthoritativeActionSkill(tokens[0], null, ['dark-spikes'], owner);
      assert.equal(enemy.system.resources.hp.value, 5);
      assert.equal(distantEnemy.system.resources.hp.value, 15);
      assert.equal(ally.system.resources.hp.value, 15);
      assert.equal(hero.system.charge, 0);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      hero.system.charge = 3;
      await resolveAuthoritativeActivation(tokens[0], owner);
      enemy.effects.push({ id: 'poison', disabled: false, ...statusEffectData('poisoned') });
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], null, ['gm.upheaval'], owner), /GM-only/);
      owner.isGM = true;
      await resolveAuthoritativeActionSkill(tokens[0], null, ['gm.upheaval'], owner);
      assert.equal(enemy.system.resources.hp.value, 0);
      assert.equal(distantEnemy.system.resources.hp.value, 10);
      assert.equal(enemy.effects.length, 0);
      assert.equal(ally.system.resources.hp.value, 15);
      assert.equal(hero.system.charge, 0);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      owner.isGM = false;
      await resolveAuthoritativeActivation(tokens[0], owner);
      await assert.rejects(resolveAuthoritativeActionSkill(tokens[0], null, ['gm.self-destruct'], owner), /GM-only/);
      assert.equal(removed, false);
      owner.isGM = true;
      await resolveAuthoritativeActionSkill(tokens[0], null, ['gm.self-destruct'], owner);
      assert.equal(ally.system.resources.hp.value, 12);
      assert.equal(distantEnemy.system.resources.hp.value, 10);
      assert.equal(removed, true);
    } finally {
      game.users = previous.users;
      game.user = previous.user;
      game.combat = previous.combat;
      globalThis.canvas = previous.canvas;
      globalThis.document = previous.document;
      foundry.applications.api.DialogV2 = previous.dialog;
    }
  },

  'Transformation retains its Gauge until the next resting phase': async () => {
    const { toggleTransform, runPhaseStart } = await import('../modules/combat/actions.ts');
    const shifter = sheetFor({
      gauge: 2, weaponProficiency: 'strike', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')]).document;
    shifter.update = async data => {
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith('system.') && !key.slice(7).includes('.')) shifter.system[key.slice(7)] = value;
      }
    };
    const messages = [];
    globalThis.ChatMessage = { create: async data => { messages.push(data); }, getSpeaker: () => ({}) };
    const token = { name: 'Shifter', actor: shifter, document: {} };

    await toggleTransform(token);
    assert.equal(shifter.system.gauge, 0);
    assert.equal(shifter.system.restingGauge, 2);
    await toggleTransform(token);
    assert.equal(shifter.system.gauge, 2);
    assert.match(messages.at(-1).content, /Gauge 2/);

    await runPhaseStart(shifter);
    assert.equal(shifter.system.gauge, 1);
    await runPhaseStart(shifter);
    assert.equal(shifter.system.gauge, 1);
    assert.equal((await sheetFor(shifter.system, [weapon('w', 3, 'strike')])._prepareContext({})).isTransformed, true);
    await toggleTransform(token);
    assert.equal(shifter.system.restingGauge, 1);
    await runPhaseStart(shifter);
    assert.equal(shifter.system.restingGauge, 1);
    const combat = { id: 'encounter', round: 1 };
    await runPhaseStart(shifter, combat);
    assert.equal(shifter.system.restingGauge, 1);
    await runPhaseStart(shifter, combat);
    assert.equal(shifter.system.restingGauge, 1);
    combat.round = 2;
    await runPhaseStart(shifter, combat);
    assert.equal(shifter.system.gauge, 0);
    assert.equal(shifter.system.restingGauge, 4);
    assert.equal(shifter.system.gaugeRestPending, false);
    await toggleTransform(token);
    assert.equal(shifter.system.gauge, 4);
  },

  'Sheet transformation confirms and preserves transformed state when a weapon is unequipped': async () => {
    const sheet = sheetFor({
      weaponProficiency: 'strike', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')]);
    const actor = sheet.document;
    actor.uuid = 'Actor.shifter';
    actor.isOwner = true;
    actor.update = async data => {
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith('system.') && !key.slice(7).includes('.')) actor.system[key.slice(7)] = value;
      }
    };
    const token = { name: 'Shifter', actor, document: { uuid: 'Scene.map.Token.shifter', actor } };
    const previous = { canvas: globalThis.canvas, combat: game.combat, dialog: foundry.applications.api.DialogV2,
      handlebars: foundry.applications.handlebars };
    foundry.applications.handlebars = { renderTemplate: async () => '<div>Unit actions</div>' };
    globalThis.canvas = { tokens: { controlled: [token] } };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    game.combat = null;
    try {
      foundry.applications.api.DialogV2 = { confirm: async () => false };
      let context = await sheet._prepareContext({});
      assert.equal(context.showGauge, true);
      assert.equal(context.canTransform, true);
      await HolActorSheet._onTransform.call(sheet);
      assert.equal(actor.system.gauge, 0);
      foundry.applications.api.DialogV2.confirm = async () => true;
      await HolActorSheet._onTransform.call(sheet);
      assert.equal(actor.system.gauge, 4);
      actor.system.inventory.equipped = '';
      context = await sheet._prepareContext({});
      assert.equal(context.isTransformed, true);
      assert.equal(context.derived.gauge, 4);
      await HolActorSheet._onTransform.call(sheet);
      assert.equal(actor.system.gauge, 0);
      context = await sheet._prepareContext({});
      assert.equal(context.canTransform, false);
      assert.match(context.transformReason, /Equip a proficient/);
      const template = await readFile(new URL('../templates/sheets/character-sheet.html', import.meta.url), 'utf8');
      assert.doesNotMatch(template, /name="system\.gauge"/);
      assert.match(template, /data-action="transform"/);
    } finally {
      globalThis.canvas = previous.canvas;
      game.combat = previous.combat;
      foundry.applications.api.DialogV2 = previous.dialog;
      foundry.applications.handlebars = previous.handlebars;
    }
  },

  'Transformation is limited to once per combat phase': async () => {
    const { toggleTransform, runPhaseStart } = await import('../modules/combat/actions.ts');
    const shifter = sheetFor({
      gauge: 2, weaponProficiency: 'strike', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')]).document;
    shifter.update = async data => {
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith('system.') && !key.slice(7).includes('.')) shifter.system[key.slice(7)] = value;
      }
    };
    const document = { uuid: 'Scene.map.Token.shifter' };
    const token = { name: 'Shifter', actor: shifter, document };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    const oldCombat = game.combat;
    game.combat = { id: 'encounter', round: 1, combatants: [{ token: document }] };
    try {
      await toggleTransform(token);
      await assert.rejects(toggleTransform(token), /once per phase/);
      assert.equal(shifter.system.gauge, 0);
      game.combat.round = 2;
      await runPhaseStart(shifter);
      await toggleTransform(token);
      assert.equal(shifter.system.gauge, 4);
    } finally {
      game.combat = oldCombat;
    }
  },

  'Configured-phase transformation is GM-authoritative and precedes actions': async () => {
    const { registerCombatAuthority, resolveAuthoritativeTransform, resolveAuthoritativeWait } =
      await import('../modules/combat/authority.ts');
    const { runPhaseStart } = await import('../modules/combat/actions.ts');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const shifter = sheetFor({
      gauge: 0, restingGauge: 4, weaponProficiency: 'strike', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')]).document;
    const owner = { id: 'owner', isGM: false, targets: new Set() };
    const other = { id: 'other', isGM: false, targets: new Set() };
    shifter.isOwner = true;
    shifter.testUserPermission = user => user.id === owner.id;
    shifter.update = async data => {
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith('system.') && !key.slice(7).includes('.')) shifter.system[key.slice(7)] = value;
      }
    };
    const scene = { id: 'map', tiles: [] };
    const token = { id: 'shifter', name: 'Shifter', actor: shifter,
      document: { uuid: 'Scene.map.Token.shifter', actor: shifter, parent: scene } };
    const entry = { id: 'c1', actor: shifter, token: token.document, flags: {},
      update: updateCombatantFlags,
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const phases = { types: ['Player', 'Enemy'], assignments: { c1: 'Player' }, index: 0, round: 1 };
    const combat = { id: 'encounter', round: 0, combatants: [entry], flags: { 'heroes-of-lite': { phases } } };
    const previous = { combat: game.combat, users: game.users, user: game.user, canvas: globalThis.canvas,
      dialog: foundry.applications.api.DialogV2 };
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    globalThis.canvas = { scene, tokens: { placeables: [token] } };
    const created = [];
    globalThis.ChatMessage = { create: async data => { created.push(data); return {}; }, getSpeaker: () => ({}) };
    game.combat = combat;
    game.user = owner;
    game.users = { activeGM: { id: 'gm', isSelf: true }, get: id => id === owner.id ? owner : other };
    try {
      foundry.applications.api.DialogV2 = { confirm: async () => false };
      registerCombatAuthority();
      await HolActionMenu._onTransform.call({ token, refresh() {} });
      assert.equal(created.length, 0);
      foundry.applications.api.DialogV2.confirm = async () => true;
      await HolActionMenu._onTransform.call({ token, refresh() {} });
      assert.deepEqual(created[0].whisper, ['gm', 'owner']);
      assert.deepEqual(created[0].flags['heroes-of-lite'].transformRequest, { sceneId: 'map', attackerId: 'shifter' });
      const completed = new Promise(resolve => {
        handler({ flags: created[0].flags, async delete() { resolve('deleted'); } }, {}, owner.id);
      });
      assert.equal(await completed, 'deleted');
      assert.equal(shifter.system.gauge, 4);
      assert.equal((await new HolActionMenu(token)._prepareContext()).canTransform, false);
      assert.deepEqual(entry.flags['heroes-of-lite'].movementResetBlocked, { round: 1, type: 'Player' });
      assert.equal(entry.flags['heroes-of-lite'].wholeAction, undefined);
      assert.equal(entry.flags['heroes-of-lite'].halfActions, undefined);
      await assert.rejects(resolveAuthoritativeTransform(token, owner), /once per phase/);
      await assert.rejects(resolveAuthoritativeTransform(token, other), /do not control/);
      shifter.system.resources.hp.value = 0;
      await assert.rejects(resolveAuthoritativeTransform(token, owner), /defeated/);
      shifter.system.resources.hp.value = 15;

      phases.round = 2;
      await runPhaseStart(shifter, combat);
      assert.equal(shifter.system.gauge, 3);
      assert.equal((await new HolActionMenu(token)._prepareContext()).canTransform, true);
      const toggles = await Promise.allSettled([
        resolveAuthoritativeTransform(token, owner), resolveAuthoritativeTransform(token, owner)
      ]);
      assert.equal(toggles.filter(result => result.status === 'fulfilled').length, 1);
      assert.match(toggles.find(result => result.status === 'rejected').reason.message, /once per phase/);
      assert.equal(shifter.system.gauge, 0);
      assert.equal(shifter.system.restingGauge, 3);

      phases.round = 3;
      await runPhaseStart(shifter, combat);
      assert.equal(shifter.system.restingGauge, 4);
      phases.index = 1;
      await assert.rejects(resolveAuthoritativeTransform(token, owner), /outside its unit type phase/);
      phases.index = 0;
      await resolveAuthoritativeWait(token, owner);
      await assert.rejects(resolveAuthoritativeTransform(token, owner), /already ended/);
      assert.equal(shifter.system.gauge, 0);
    } finally {
      game.combat = previous.combat;
      game.users = previous.users;
      game.user = previous.user;
      globalThis.canvas = previous.canvas;
      foundry.applications.api.DialogV2 = previous.dialog;
    }
  },

  'Unit activation is exclusive until Wait ends the turn even after actions are spent': async () => {
    const { registerCombatAuthority, requestActivation, resolveAuthoritativeActivation,
      resolveAuthoritativeWait, resolveAuthoritativeEquipment } =
      await import('../modules/combat/authority.ts');
    const { activeUnit, availableWholeAction } = await import('../modules/combat/actionState.ts');
    const actors = ['alice', 'bob'].map(owner => {
      const actor = sheetFor({ weaponProficiency: 'sword',
        inventory: { weapons: ['w'], items: [], equipped: '' } }, [weapon('w', 3)]).document;
      actor.isOwner = true;
      actor.testUserPermission = user => user.isGM || user.id === owner;
      actor.update = async data => { if ('system.inventory.equipped' in data) actor.system.inventory.equipped = data['system.inventory.equipped']; };
      return actor;
    });
    const tokens = actors.map((actor, index) => ({
      id: `t${index}`, name: `Unit ${index}`, actor, document: { uuid: `Scene.map.Token.${index}` }
    }));
    const entries = tokens.map((token, index) => ({
      id: `c${index}`, actor: token.actor, token: token.document, flags: {},
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); },
      async update(data) {
        this.flags['heroes-of-lite'] ??= {};
        for (const [key, value] of Object.entries(data)) {
          this.flags['heroes-of-lite'][key.split('.').at(-1)] = structuredClone(value);
        }
      }
    }));
    const phases = { types: ['Player', 'Enemy'], assignments: { c0: 'Player', c1: 'Player' },
      index: 0, round: 1, activationRequired: true };
    const combat = { id: 'encounter', combatants: entries, flags: { 'heroes-of-lite': { phases } },
      async setFlag(scope, key, value) { this.flags[scope][key] = structuredClone(value); } };
    const alice = { id: 'alice', isGM: false };
    const bob = { id: 'bob', isGM: false };
    const gm = { id: 'gm', isGM: true };
    const previous = { combat: game.combat, users: game.users, user: game.user,
      canvas: globalThis.canvas, hooks: globalThis.Hooks, chat: globalThis.ChatMessage };
    game.combat = combat;
    game.users = { activeGM: { isSelf: true } };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    try {
      assert.throws(() => availableWholeAction(tokens[0], true), /Activate/);
      await assert.rejects(resolveAuthoritativeActivation(tokens[1], alice), /do not control/);
      const results = await Promise.allSettled([
        resolveAuthoritativeActivation(tokens[0], alice), resolveAuthoritativeActivation(tokens[1], bob)
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.match(results.find(result => result.status === 'rejected').reason.message, /Another unit/);
      assert.equal(activeUnit(combat).id, 'c0');
      await assert.rejects(resolveAuthoritativeWait(tokens[1], bob), /Activate/);
      await resolveAuthoritativeEquipment(tokens[0], 'w', alice);
      assert.equal(activeUnit(combat).id, 'c0');
      await resolveAuthoritativeEquipment(tokens[0], '', alice);
      assert.equal(activeUnit(combat).id, 'c0');
      await assert.rejects(resolveAuthoritativeActivation(tokens[1], bob), /Another unit/);
      await resolveAuthoritativeWait(tokens[0], alice);
      assert.equal(activeUnit(combat), null);
      await assert.rejects(resolveAuthoritativeActivation(tokens[0], alice), /already ended/);
      await resolveAuthoritativeActivation(tokens[1], gm);
      await resolveAuthoritativeWait(tokens[1], bob);
      assert.equal(activeUnit(combat), null);
      phases.index = 1;
      await assert.rejects(resolveAuthoritativeActivation(tokens[0], alice), /outside its unit type phase/);
      phases.index = 0;
      phases.round = 2;
      await resolveAuthoritativeActivation(tokens[0], alice);
      assert.equal(activeUnit(combat).id, 'c0');
      phases.index = 1;
      assert.equal(activeUnit(combat), null);
      phases.index = 0;
      phases.round = 3;
      const scene = { id: 'map', tiles: [] };
      tokens.forEach(token => { token.document.parent = scene; });
      globalThis.canvas = { scene, tokens: { placeables: tokens } };
      game.user = alice;
      game.users = { activeGM: { id: 'gm', isSelf: true }, get: id => id === alice.id ? alice : bob };
      let handler;
      globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
      const messages = [];
      globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; }, getSpeaker: () => ({}) };
      registerCombatAuthority();
      await requestActivation(tokens[0]);
      assert.deepEqual(messages[0].flags['heroes-of-lite'].activateRequest,
        { sceneId: 'map', attackerId: 't0', combatId: 'encounter' });
      const completed = new Promise(resolve => handler({
        flags: messages[0].flags, async delete() { resolve('deleted'); }
      }, {}, alice.id));
      assert.equal(await completed, 'deleted');
      assert.equal(activeUnit(combat).id, 'c0');
      actors[0].system.resources.hp.value = 0;
      assert.equal(activeUnit(combat), null);
      await resolveAuthoritativeActivation(tokens[1], bob);
      assert.equal(activeUnit(combat).id, 'c1');
    } finally {
      game.combat = previous.combat;
      game.users = previous.users;
      game.user = previous.user;
      globalThis.canvas = previous.canvas;
      globalThis.Hooks = previous.hooks;
      globalThis.ChatMessage = previous.chat;
    }
  },

  'Configured unit types advance independently and expire their own statuses': async () => {
    const { configureUnitTypes, assignUnitType, advanceUnitPhase } = await import('../modules/combat/phases.ts');
    const { phaseState, unitPhase } = await import('../modules/combat/phaseState.ts');
    const hero = sheetFor({ terrain: 'fort', resources: { hp: { value: 10 } } }).document;
    const enemy = sheetFor({ terrain: 'miasma' }).document;
    const rival = sheetFor({}).document;
    const cured = sheetFor({ terrain: 'magicVein', resources: { hp: { value: 10 } } }, [], ['poisoned']).document;
    [hero, enemy, rival, cured].forEach((actor, index) => {
      actor.id = `actor${index}`;
      actor.uuid = `Actor.actor${index}`;
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
      };
      actor.deleteEmbeddedDocuments = async (_type, ids) => {
        actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
      };
      actor.updateEmbeddedDocuments = async (_type, updates) => {
        for (const update of updates) {
          const effect = actor.effects.find(item => item.id === update._id);
          effect.flags['heroes-of-lite'].status.remaining = update['flags.heroes-of-lite.status.remaining'];
        }
      };
    });
    const entries = [hero, enemy, rival, cured].map((actor, index) => ({
      id: `c${index}`, actor, token: { uuid: `Scene.map.Token.${index}`, disposition: index ? -1 : 1 }
    }));
    const combat = { id: 'encounter', round: 0, combatants: entries, flags: {},
      async setFlag(scope, key, value) {
        this.flags[scope] ??= {};
        this.flags[scope][key] = { ...this.flags[scope][key], ...structuredClone(value) };
      } };
    const oldUsers = game.users;
    const oldDocument = globalThis.document;
    const oldCombat = game.combat;
    const oldActors = game.actors;
    game.actors = new Map([hero, enemy, rival, cured].map(actor => [actor.id, actor]));
    game.users = { activeGM: { isSelf: true }, contents: [] };
    game.combat = combat;
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    globalThis.ChatMessage = { create: async () => ({}) };
    try {
      await configureUnitTypes(combat, ['Player', 'Army', 'Bandits', 'Enemy']);
      await assignUnitType(combat, ['c0', 'c3'], 'Player');
      await assignUnitType(combat, ['c1'], 'Army');
      await assert.rejects(advanceUnitPhase(combat), /Assign every unit/);
      await assignUnitType(combat, ['c2'], 'Bandits');
      hero.system.activeSupport = cured.id;
      cured.system.activeSupport = hero.id;
      hero.system.supports = { [cured.id]: 'B' };
      cured.system.supports = { [hero.id]: 'A' };
      await assert.rejects(advanceUnitPhase(combat), /mutual support with matching ranks/);
      assert.equal(phaseState(combat).index, -1);
      assert.equal(phaseState(combat).blocked, undefined);
      assert.equal(hero.system.resources.hp.value, 10, 'invalid supports do not begin phase effects');
      cured.system.supports[hero.id] = 'B';
      await advanceUnitPhase(combat);
      assert.deepEqual(combat.flags['heroes-of-lite'].supportChoices[hero.id], { partnerId: cured.id, rank: 'B' });
      assert.equal(combat.flags['heroes-of-lite'].supportChoices[rival.id].partnerId, '');
      assert.equal(phaseState(combat).blocked, false);
      assert.equal(hero.system.resources.hp.value, 13);
      assert.equal(enemy.system.resources.hp.value, 15);
      assert.equal(cured.system.resources.hp.value, 10);
      assert.equal(cured.effects.length, 0);
      assert.equal(unitPhase(combat, entries[1].token), 'phase:Army');
      hero.effects.push({ id: 'poison', disabled: false,
        ...statusEffectData('poisoned', { phaseOwner: 'phase:Army', turns: 2 }) });
      await advanceUnitPhase(combat);
      assert.equal(enemy.system.resources.hp.value, 12);
      assert.equal(hero.effects[0].flags['heroes-of-lite'].status.remaining, 1);
      hero.testUserPermission = () => true;
      const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
      await assert.rejects(resolveAuthoritativeCombat(
        { id: 'hero', actor: hero, document: entries[0].token },
        { id: 'enemy', actor: enemy, document: entries[1].token },
        { isGM: true, targets: new Set() }
      ), /outside its unit type phase/);
      await assignUnitType(combat, ['c0'], 'Army');
      assert.equal(unitPhase(combat, entries[0].token), 'phase:Army', 'GMs can switch a unit to another phase mid-encounter');
      await assignUnitType(combat, ['c0'], 'Player');
      await advanceUnitPhase(combat);
      assert.equal(hero.effects[0].flags['heroes-of-lite'].status.remaining, 1);
      await advanceUnitPhase(combat);
      assert.equal(phaseState(combat).round, 2);
      assert.equal(hero.system.resources.hp.value, 11);
      await advanceUnitPhase(combat);
      assert.equal(hero.effects.length, 0);
      const previousUpdate = rival.update;
      rival.update = async () => { throw new Error('test phase failure'); };
      rival.system.terrain = 'miasma';
      await assert.rejects(advanceUnitPhase(combat), /test phase failure/);
      assert.equal(phaseState(combat).blocked, true);
      await assert.rejects(advanceUnitPhase(combat), /interrupted/);
      rival.update = previousUpdate;
    } finally {
      game.users = oldUsers;
      game.combat = oldCombat;
      game.actors = oldActors;
      globalThis.document = oldDocument;
    }
  },

  'Player and Enemy phases are required, player units auto-join Player, and GMs can add phases or switch units mid-encounter': async () => {
    const { configureUnitTypes, assignUnitType, advanceUnitPhase, registerPhaseAutomation } = await import('../modules/combat/phases.ts');
    const { phaseState, unitPhase } = await import('../modules/combat/phaseState.ts');
    const player = { id: 'player', isGM: false };
    const owned = sheetFor({}).document, partner = sheetFor({}).document, foe = sheetFor({}).document;
    [owned, partner, foe].forEach((actor, index) => {
      actor.id = `phase-unit-${index}`;
      actor.uuid = `Actor.${actor.id}`;
      actor.update = async () => {};
      actor.deleteEmbeddedDocuments = async () => {};
      actor.testUserPermission = user => user.isGM || (actor === owned && user.id === player.id);
    });
    const combat = { id: 'phase-join', round: 0, combatants: [], flags: {},
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const join = (id, actor) => {
      const entry = { id, actor, parent: combat, flags: {}, token: { uuid: `Scene.map.Token.${id}` } };
      combat.combatants.push(entry);
      return entry;
    };
    join('c0', owned); join('c1', partner); join('c2', foe);
    const previous = { users: game.users, combat: game.combat, actors: game.actors, hooks: globalThis.Hooks,
      document: globalThis.document, chat: globalThis.ChatMessage };
    let created;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createCombatant') created = callback; } };
    game.users = { activeGM: { isSelf: true }, contents: [player] };
    game.combat = combat;
    game.actors = new Map([owned, partner, foe].map(actor => [actor.id, actor]));
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    globalThis.ChatMessage = { create: async () => ({}) };
    const assignments = () => phaseState(combat).assignments;
    try {
      registerPhaseAutomation();
      await assert.rejects(configureUnitTypes(combat, ['Player', 'Partner']), /Enemy phases/);
      await assert.rejects(configureUnitTypes(combat, ['Partner', 'enemy']), /Player phases/);
      await configureUnitTypes(combat, ['Player', 'Partner', 'Enemy']);
      assert.deepEqual(assignments(), { c0: 'Player' }, 'only player-owned units are placed automatically');
      await assignUnitType(combat, ['c1'], 'Partner');
      await assignUnitType(combat, ['c2'], 'Enemy');
      await advanceUnitPhase(combat);
      assert.equal(phaseState(combat).types[phaseState(combat).index], 'Player');

      created(join('c3', owned));
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(assignments().c3, 'Player', 'player units added mid-encounter join the Player phase');

      await assert.rejects(configureUnitTypes(combat, ['Partner', 'Player', 'Enemy']), /keep existing/);
      await assert.rejects(configureUnitTypes(combat, ['Player', 'Enemy', 'Other']), /Reassign units/);
      await configureUnitTypes(combat, ['Reinforcements', 'Player', 'Partner', 'Enemy', 'Other']);
      const state = phaseState(combat);
      assert.equal(state.types[state.index], 'Player', 'adding phases keeps the current phase');
      assert.equal(state.round, 1);

      combat.flags['heroes-of-lite'].activeUnit = { id: 'c0', round: 1, type: 'Player' };
      await assignUnitType(combat, ['c0'], 'Other');
      assert.deepEqual([assignments().c0, assignments().c3], ['Other', 'Other'], 'linked copies switch together');
      assert.equal(combat.flags['heroes-of-lite'].activeUnit, null, 'a unit leaving the phase is no longer active');
      await assignUnitType(combat, ['c1'], 'Enemy');
      assert.equal(unitPhase(combat, combat.combatants[1].token), 'phase:Enemy', 'a Partner unit can defect to the Enemy');
      await advanceUnitPhase(combat);
      assert.equal(phaseState(combat).types[phaseState(combat).index], 'Enemy', 'the emptied Partner phase is skipped');
    } finally {
      game.users = previous.users;
      game.combat = previous.combat;
      game.actors = previous.actors;
      globalThis.Hooks = previous.hooks;
      globalThis.document = previous.document;
      globalThis.ChatMessage = previous.chat;
    }
  },

  'Token HUD statuses become system statuses on the unit and count down on its own phase': async () => {
    const { registerStatusHudAutomation } = await import('../modules/effects/statusHud.ts');
    const { configureUnitTypes, assignUnitType, advanceUnitPhase } = await import('../modules/combat/phases.ts');
    const { SELF_PHASE, statusFlags: flagsOf } = await import('../modules/effects/statuses.ts');
    const { buildUnitProfile } = await import('../modules/rules.ts');
    const previous = { hooks: globalThis.Hooks, users: game.users, combat: game.combat, actors: game.actors,
      document: globalThis.document, chat: globalThis.ChatMessage, ui: globalThis.ui };
    let preCreate;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'preCreateActiveEffect') preCreate = callback; } };
    const warnings = [];
    globalThis.ui = { ...globalThis.ui, notifications: { warn: text => warnings.push(text), info() {}, error() {} } };
    const steady = { id: 'steady', type: 'skill', name: 'Steady', system: { type: 'passive', tags: ['mod:statusDuration:2'] } };
    const hero = sheetFor({ skills: ['steady'] }, [steady]).document;
    const foe = sheetFor({}).document;
    const hud = (actor, key) => {
      const effect = { parent: actor, statuses: new Set([key]), name: key, flags: {},
        updateSource(data) { Object.assign(this, structuredClone(data)); } };
      const allowed = preCreate(effect, {}, {}, 'gm');
      if (allowed !== false) actor.effects.push({ id: `hud-${key}-${actor.effects.length}`, disabled: false, ...effect });
      return allowed;
    };
    try {
      registerStatusHudAutomation();
      for (const [index, actor] of [hero, foe].entries()) {
        Object.assign(actor, { documentName: 'Actor', id: `hud-${index}`, uuid: `Actor.hud-${index}`, name: `Unit ${index}` });
        actor.update = async () => {};
        actor.deleteEmbeddedDocuments = async (_type, ids) => { actor.effects = actor.effects.filter(effect => !ids.includes(effect.id)); };
        actor.updateEmbeddedDocuments = async (_type, updates) => {
          for (const update of updates) {
            flagsOf(actor.effects.find(effect => effect.id === update._id)).remaining = update['flags.heroes-of-lite.status.remaining'];
          }
        };
      }
      hud(hero, 'poisoned');
      hud(foe, 'shocked');
      assert.deepEqual([...buildUnitProfile(hero).status.keys], ['poisoned'], 'the sheet and rules see a HUD status');
      assert.deepEqual([flagsOf(hero.effects[0]).phaseOwner, flagsOf(hero.effects[0]).remaining], [SELF_PHASE, 2],
        'duration-shortening skills still apply');
      assert.equal(flagsOf(foe.effects[0]).remaining, 3);
      assert.equal(hud(hero, 'poisoned'), false, 'an active status is not duplicated');
      assert.equal(preCreate({ parent: { documentName: 'Item', type: 'weapon' }, statuses: new Set(['poisoned']) }), undefined);

      const entries = [hero, foe].map((actor, index) => ({ id: `h${index}`, actor, token: { uuid: `Scene.map.Token.h${index}` } }));
      const combat = { id: 'hud-combat', round: 0, combatants: entries, flags: {},
        async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
      game.users = { activeGM: { isSelf: true, id: 'gm' }, contents: [] };
      game.combat = combat;
      game.actors = new Map([hero, foe].map(actor => [actor.id, actor]));
      globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
      globalThis.ChatMessage = { create: async () => ({}) };
      await configureUnitTypes(combat, ['Player', 'Enemy']);
      await assignUnitType(combat, ['h0'], 'Player');
      await assignUnitType(combat, ['h1'], 'Enemy');
      await advanceUnitPhase(combat);
      assert.equal(flagsOf(hero.effects[0]).remaining, 1, 'the Player phase counts down the Player unit status');
      assert.equal(flagsOf(foe.effects[0]).remaining, 3, 'but not the Enemy unit status');
      await advanceUnitPhase(combat);
      assert.equal(flagsOf(foe.effects[0]).remaining, 2);
      await advanceUnitPhase(combat);
      assert.equal(hero.effects.some(effect => flagsOf(effect)?.key === 'poisoned'), false, 'it wears off on the unit\'s own phase');
    } finally {
      globalThis.Hooks = previous.hooks;
      game.users = previous.users;
      game.combat = previous.combat;
      game.actors = previous.actors;
      globalThis.document = previous.document;
      globalThis.ChatMessage = previous.chat;
      globalThis.ui = previous.ui;
    }
  },

  'Empty phases are skipped and only unit changes are announced': async () => {
    const { advanceUnitPhase } = await import('../modules/combat/phases.ts');
    const hero = sheetFor({ resources: { hp: { value: 10 } } }).document;
    hero.id = 'hero'; hero.uuid = 'Actor.hero'; hero.name = '<Hero>';
    hero.update = async data => { if ('system.resources.hp.value' in data) hero.system.resources.hp.value = data['system.resources.hp.value']; };
    hero.updateEmbeddedDocuments = async (_type, changes) => {
      for (const change of changes) hero.effects.find(effect => effect.id === change._id).flags['heroes-of-lite'].status.remaining =
        change['flags.heroes-of-lite.status.remaining'];
    };
    hero.deleteEmbeddedDocuments = async (_type, ids) => { hero.effects = hero.effects.filter(effect => !ids.includes(effect.id)); };
    const enemy = sheetFor({}).document;
    enemy.id = 'enemy'; enemy.uuid = 'Actor.enemy'; enemy.name = 'Secret Enemy';
    enemy.deleteEmbeddedDocuments = async (_type, ids) => { enemy.effects = enemy.effects.filter(effect => !ids.includes(effect.id)); };
    const entries = [
      { id: 'hero', actor: hero, token: { uuid: 'Token.hero' } },
      { id: 'duplicate', actor: hero, token: { uuid: 'Token.duplicate' } },
      { id: 'enemy', actor: enemy, token: { uuid: 'Token.enemy', hidden: true } }
    ];
    const phases = { types: ['Empty', 'Player', 'Empty 2', 'Enemy', 'Empty 3'],
      assignments: { hero: 'Player', duplicate: 'Player', enemy: 'Enemy' }, index: -1, round: 0 };
    const combat = { id: 'encounter', combatants: entries, flags: { 'heroes-of-lite': { phases } },
      async setFlag(scope, key, value) { this.flags[scope][key] = structuredClone(value); } };
    const previous = { combat: game.combat, users: game.users, chat: globalThis.ChatMessage, document: globalThis.document };
    const messages = [];
    game.combat = combat; game.users = { activeGM: { id: 'gm', isSelf: true } };
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; } };
    globalThis.document = { createElement: () => ({ set textContent(value) {
      this.innerHTML = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }, innerHTML: '' }) };
    try {
      await advanceUnitPhase(combat);
      assert.equal(combat.flags['heroes-of-lite'].phases.index, 1);
      assert.equal(messages.length, 0);
      hero.effects.push({ id: 'poison', ...statusEffectData('poisoned', { phaseOwner: 'phase:Enemy', turns: 2 }) });
      enemy.effects.push({ id: 'silence', ...statusEffectData('silenced', { phaseOwner: 'phase:Player', turns: 1 }) });
      await advanceUnitPhase(combat);
      assert.equal(combat.flags['heroes-of-lite'].phases.index, 3);
      assert.equal(messages.length, 0);
      await advanceUnitPhase(combat);
      assert.equal(combat.flags['heroes-of-lite'].phases.index, 1);
      assert.equal(combat.flags['heroes-of-lite'].phases.round, 2);
      assert.equal(hero.system.resources.hp.value, 6);
      assert.equal(messages.length, 2);
      assert.match(messages.find(message => message.content.includes('&lt;Hero&gt;')).content, /Poisoned -4 HP/);
      assert.deepEqual(messages.find(message => message.content.includes('Secret Enemy')).whisper, ['gm']);
      await advanceUnitPhase(combat);
      assert.equal(messages.length, 3);
      assert.match(messages.at(-1).content, /recovered from Poisoned/);
      assert.equal(hero.effects.length, 0);
      assert.ok(messages.every(message => !/phase begins|Turn \d/.test(message.content)));
      entries.splice(2, 1);
      await advanceUnitPhase(combat);
      assert.equal(combat.flags['heroes-of-lite'].phases.index, 1);
      assert.equal(combat.flags['heroes-of-lite'].phases.round, 3);
    } finally {
      game.combat = previous.combat; game.users = previous.users;
      globalThis.ChatMessage = previous.chat; globalThis.document = previous.document;
    }
  },

  'Phase-start skills use configured alliances and run before negative effects': async () => {
    const { configureUnitTypes, assignUnitType, advanceUnitPhase } = await import('../modules/combat/phases.ts');
    const skill = name => ({ id: name.toLowerCase(), name, type: 'skill',
      system: { type: 'passive', tags: [] } });
    const boon = skill('Boon');
    const vigor = skill('Vigor');
    const camaraderie = skill('Camaraderie');
    const leader = sheetFor({
      skills: [boon.id, vigor.id, camaraderie.id], resources: { hp: { value: 8 } }
    }, [boon, vigor, camaraderie], ['poisoned']).document;
    const partner = sheetFor({
      gauge: 2, inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')], ['poisoned', 'injured']).document;
    const enemy = sheetFor({ skills: [camaraderie.id], resources: { hp: { value: 5 } } }, [camaraderie]).document;
    const bandit = sheetFor({}).document;
    const enemyAlly = sheetFor({}).document;
    const activeAlly = sheetFor({
      gauge: 4, resources: { hp: { value: 10 } },
      inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 3, 'strike')], ['poisoned']).document;
    const actors = [leader, partner, enemy, bandit, enemyAlly, activeAlly];
    actors.forEach((actor, index) => {
      actor.id = `phase-actor-${index}`;
      actor.uuid = `Actor.${actor.id}`;
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.gauge' in data) actor.system.gauge = data['system.gauge'];
      };
      actor.deleteEmbeddedDocuments = async (_type, ids) => {
        actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
      };
    });
    const scene = { id: 'phase-map', grid: { size: 100, distance: 5 }, tiles: [] };
    const positions = [100, 0, 400, 500, 800, 200];
    const entries = actors.map((actor, index) => ({
      id: `c${index}`, actor, token: { uuid: `Scene.phase-map.Token.${index}`, parent: scene,
        x: positions[index], y: 0, width: 1, height: 1, disposition: index < 2 ? 1 : -1 }
    }));
    const combat = { id: 'phase-combat', round: 0, combatants: entries, flags: {},
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const previous = { users: game.users, combat: game.combat, document: globalThis.document };
    game.users = { activeGM: { isSelf: true }, contents: [] };
    game.combat = combat;
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    const messages = [];
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; } };
    try {
      await configureUnitTypes(combat, ['Player', 'Partner', 'Enemy', 'Bandits']);
      await assignUnitType(combat, ['c0', 'c5'], 'Player');
      await assignUnitType(combat, ['c1'], 'Partner');
      await assignUnitType(combat, ['c2', 'c4'], 'Enemy');
      await assignUnitType(combat, ['c3'], 'Bandits');
      await advanceUnitPhase(combat);
      assert.equal(leader.system.resources.hp.value, 9);
      assert.equal(partner.system.gauge, 3);
      assert.equal(partner.effects.length, 1);
      assert.equal(partner.effects[0].flags['heroes-of-lite'].status.key, 'injured');
      assert.equal(activeAlly.effects.length, 0);
      assert.equal(activeAlly.system.resources.hp.value, 10);
      assert.equal(activeAlly.system.gauge, 3);
      assert.match(messages.map(message => message.content).join(' '), /Camaraderie/);
      assert.match(messages.map(message => message.content).join(' '), /Boon/);
      assert.match(messages.map(message => message.content).join(' '), /Vigor/);
      await advanceUnitPhase(combat);
      assert.equal(partner.system.gauge, 2);
      await advanceUnitPhase(combat);
      assert.equal(enemy.system.resources.hp.value, 5);
      entries[4].token.x = 600;
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      await advanceUnitPhase(combat);
      assert.equal(enemy.system.resources.hp.value, 10);
    } finally {
      game.users = previous.users;
      game.combat = previous.combat;
      globalThis.document = previous.document;
    }
  },

  'Staff effects validate range and targets, spend an action and roll debilitating effects': async () => {
    const { buildRefineIndex } = await import('../modules/refineIndex.ts');
    const { registerCombatAuthority, resolveAuthoritativeStaffEffect } = await import('../modules/combat/authority.ts');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const { staffEffects } = await import('../modules/combat/staff.ts');
    const refine = (id, tags) => ({ id, name: id, type: 'refine',
      flags: { 'heroes-of-lite': { sourceId: `refine.${id}` } }, system: { tags } });
    const refines = [refine('mend', ['healBonus:5']), refine('silence', ['status:silenced', 'target:enemy', 'requires:hit']),
      refine('restore', ['statusCure:all']), refine('physic', [])];
    const packs = [{ collection: 'heroes-of-lite.hol-player-refines', documentName: 'Item', getDocuments: async () => refines }];
    packs.get = id => packs.find(pack => pack.collection === id);
    const staff = { id: 'staff', name: 'Staff', type: 'weapon',
      system: { weaponGroup: 'staff', might: 5, range: { min: 1, max: 7 }, refines: [{ id: 'mend' }, { id: 'silence' }] } };
    const caster = sheetFor({ weaponProficiency: 'staff',
      inventory: { weapons: ['staff'], items: [], equipped: 'staff' } }, [staff]).document;
    const ally = sheetFor({ resources: { hp: { value: 2 } } }, [], ['poisoned']).document;
    const enemy = sheetFor({}).document;
    const actors = [caster, ally, enemy];
    actors.forEach((actor, index) => {
      actor.id = `a${index}`; actor.uuid = `Actor.a${index}`; actor.isOwner = true;
      actor.testUserPermission = user => user.id === 'owner';
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.charge' in data) actor.system.charge = data['system.charge'];
      };
      actor.createEmbeddedDocuments = async (_type, docs) => actor.effects.push(...docs.map((doc, i) => ({ ...doc, id: `effect${i}` })));
      actor.deleteEmbeddedDocuments = async (_type, ids) => { actor.effects = actor.effects.filter(effect => !ids.includes(effect.id)); };
    });
    const scene = { id: 'map', grid: { size: 100 }, tiles: [] };
    const tokens = actors.map((actor, index) => ({ id: `t${index}`, name: `Unit ${index}`, actor,
      document: { uuid: `Token.${index}`, parent: scene, x: index * 100, y: 0, width: 1, height: 1, disposition: index === 2 ? -1 : 1 } }));
    const entries = tokens.map((token, index) => ({ id: `c${index}`, actor: token.actor, token: token.document, flags: {},
      update: updateCombatantFlags, async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = value; } }));
    const phases = { types: ['Player', 'Enemy'], assignments: { c0: 'Player', c1: 'Player', c2: 'Enemy' },
      index: 0, round: 1, activationRequired: true };
    const combat = { id: 'encounter', combatants: entries, flags: { 'heroes-of-lite': {
      phases, activeUnit: { id: 'c0', round: 1, type: 'Player' }
    } } };
    const owner = { id: 'owner', isGM: false, targets: new Set([tokens[1]]) };
    const previous = { packs: game.packs, items: game.items, combat: game.combat, users: game.users, user: game.user,
      chat: globalThis.ChatMessage, document: globalThis.document, roll: globalThis.Roll, config: globalThis.CONFIG,
      hooks: globalThis.Hooks, canvas: globalThis.canvas, dialog: foundry.applications.api.DialogV2 };
    let die = 20;
    const messages = [];
    game.packs = packs; game.items = []; game.combat = combat; game.users = { activeGM: { id: 'gm', isSelf: true } };
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; }, getSpeaker: () => ({}) };
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    globalThis.Roll = class { constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: die })) }]; return this; } };
    try {
      await buildRefineIndex();
      assert.deepEqual(staffEffects(staff).map(effect => [effect.key, effect.range]), [['heal', 1], ['silenced', 2]]);
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal',
        { id: 'stranger', isGM: false, targets: new Set([tokens[1]]) }), /do not control/);
      tokens[1].document.x = 200;
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner), /range 1-1/);
      assert.deepEqual(entries[0].flags, {});
      tokens[1].document.x = 100;
      await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner);
      assert.equal(ally.system.resources.hp.value, 15);
      assert.equal(ally.effects.length, 1);
      assert.equal(caster.system.charge, 1);
      assert.equal(entries[0].flags['heroes-of-lite'].wholeAction.round, 1);
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner), /already spent/);
      phases.round = 2; combat.flags['heroes-of-lite'].activeUnit.round = 2;
      owner.targets = new Set([tokens[2]]);
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'heal', owner), /range 1-1/);
      tokens[2].document.x = 100;
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'heal', owner), /Target an ally/);
      tokens[2].document.x = 300;
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'silenced', owner), /range 1-2/);
      tokens[2].document.x = 200;
      await resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'silenced', owner);
      assert.equal(enemy.effects[0].flags['heroes-of-lite'].status.phaseOwner, 'phase:Player');
      assert.equal(caster.system.charge, 2);
      assert.equal(messages.at(-1).rolls.length, 1);
      phases.round = 3; combat.flags['heroes-of-lite'].activeUnit.round = 3;
      await resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'silenced', owner);
      assert.equal(enemy.effects.length, 1);
      assert.equal(enemy.effects[0].flags['heroes-of-lite'].status.remaining, 3);
      phases.round = 4; combat.flags['heroes-of-lite'].activeUnit.round = 4;
      die = 1;
      enemy.effects = [];
      await resolveAuthoritativeStaffEffect(tokens[0], tokens[2], 'silenced', owner);
      assert.match(messages.at(-1).content, /miss/);
      assert.equal(enemy.effects.length, 0);
      assert.equal(caster.system.charge, 4);
      staff.system.refines = [{ id: 'restore' }, { id: 'physic' }];
      assert.deepEqual(staffEffects(staff).map(effect => [effect.key, effect.range]), [['heal', 7], ['restore', 7]]);
      phases.round = 5; combat.flags['heroes-of-lite'].activeUnit.round = 5;
      owner.targets = new Set([tokens[1]]);
      tokens[1].document.x = 700;
      await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'restore', owner);
      assert.equal(ally.effects.length, 0);
      assert.equal(ally.system.resources.hp.value, 15);
      caster.effects.push({ id: 'silence', ...statusEffectData('silenced') });
      phases.round = 6; combat.flags['heroes-of-lite'].activeUnit.round = 6;
      await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner), /Silenced/);

      caster.effects = [];
      staff.system.refines = [{ id: 'silence' }];
      phases.round = 7; combat.flags['heroes-of-lite'].activeUnit.round = 7;
      owner.targets = new Set([tokens[2]]);
      game.user = owner;
      game.users.get = id => id === owner.id ? owner : undefined;
      globalThis.canvas = { scene, tokens: { placeables: tokens } };
      foundry.applications.api.DialogV2 = { prompt: async () => 'silenced' };
      let handler;
      globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
      registerCombatAuthority();
      die = 20;
      await HolActionMenu._onStaffEffect.call({ token: tokens[0], target: tokens[2] });
      const request = messages.at(-1);
      assert.equal(request.flags['heroes-of-lite'].staffRequest.effect, 'silenced');
      const completed = new Promise(resolve => handler({
        flags: request.flags, async delete() { resolve('deleted'); }
      }, {}, owner.id));
      assert.equal(await completed, 'deleted');
      assert.equal(enemy.effects[0].flags['heroes-of-lite'].status.key, 'silenced');
    } finally {
      game.packs = previous.packs; game.items = previous.items; game.combat = previous.combat; game.users = previous.users; game.user = previous.user;
      globalThis.ChatMessage = previous.chat; globalThis.document = previous.document; globalThis.Roll = previous.roll; globalThis.CONFIG = previous.config;
      globalThis.Hooks = previous.hooks; globalThis.canvas = previous.canvas; foundry.applications.api.DialogV2 = previous.dialog;
    }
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
    foundry.applications.ux.TextEditor.implementation.getDragEventData = () => ({ type: 'Item' });
    globalThis.Item = { implementation: { fromDropData: async () => ({
      id: 'heavy', name: 'Heavy', type: 'refine',
      toObject() { return { system: structuredClone(this.system) }; },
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
    for (const item of [close, reach]) item.toObject = function() { return { system: structuredClone(this.system) }; };
    game.items = [close, reach];
    game.items.get = id => game.items.find(item => item.id === id);
    game.packs = [];
    game.packs.get = () => undefined;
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

  'Gauge refines update sheet stats, movement and attack range without mixing divisors': async () => withSeedRefines(async () => {
    const { buildForecast } = await import('../modules/combat/engine.ts');
    const combinations = [
      ['strike', ['faster', 'precise'], { spd: 1, hit: 0.5 }],
      ['strike', ['bulkier', 'luckier'], { def: 1, avoid: 0.5 }],
      ['strike', ['calmed', 'precise'], { res: 1, hit: 0.5 }],
      ['talons', ['faster', 'nimbler'], { spd: 1, move: 0.5 }],
      ['breath', ['precise', 'broader'], { hit: 0.5, maxRange: 0.5 }]
    ];
    for (const [group, refines, expected] of combinations) {
      const w = { ...weapon('w', 3, group), name: 'Shifter weapon' };
      w.system.range = { min: 1, max: 1 };
      w.system.refines = refines.map(id => ({ id: `refine.${id}` }));
      const sheet = sheetFor({ inventory: { equipped: 'w' } }, [w]);
      const base = (await sheet._prepareContext({})).profile;
      for (const gauge of [1, 3, 4, 0]) {
        sheet.document.system.gauge = gauge;
        const { profile } = await sheet._prepareContext({});
        for (const [key, multiplier] of Object.entries(expected)) {
          const value = p => key === 'maxRange' ? p.equipped.range.max
            : key in p.totals ? p.totals[key] : p.derived[key];
          assert.equal(value(profile) - value(base), Math.ceil(gauge * multiplier), `${group} ${key} at ${gauge}`);
        }
        if (group === 'breath') {
          const foe = (await sheetFor({}, [weapon('foe', 6)])._prepareContext({})).profile;
          const max = profile.equipped.range.max;
          assert.equal(buildForecast({ attacker: profile, defender: foe, distance: max }).attacker.canAct, true);
          assert.equal(buildForecast({ attacker: profile, defender: foe, distance: max + 1 }).attacker.canAct, false);
        }
      }
      sheet.document.system.gauge = 4;
      sheet.document.system.inventory.equipped = '';
      const unequipped = (await sheet._prepareContext({})).profile;
      assert.equal(unequipped.totals.spd, base.totals.spd);
      assert.equal(unequipped.derived.move, base.derived.move);
    }
    const w = { ...weapon('w', 3, 'talons'), name: 'Talons' };
    w.system.refines = [{ id: 'refine.nimbler' }, { id: 'refine.luckier' }];
    const shocked = await sheetFor({ gauge: 4, inventory: { equipped: 'w' } }, [w], ['shocked'])._prepareContext({});
    assert.equal(shocked.derived.move, 0);
    assert.equal(shocked.derived.avoid, 0);
    assert.equal(shocked.derived.critAvoid, 15);
  }),

  'Parity healing uses the configured round, caps HP and precedes Poison': async () => withSeedRefines(async () => {
    const { runPhaseStart, runPositivePhaseStart } = await import('../modules/combat/actions.ts');
    for (const [refine, round, amount, damageRefine] of [
      ['evenbrighter', 2, 6, 'oddshaped'], ['oddlyglowing', 1, 7, 'evenstronger']
    ]) {
      const w = { ...weapon('w', 6, 'shiftingStone'), name: 'Healing Stone' };
      w.system.refines = [{ id: `refine.${damageRefine}` }, { id: `refine.${refine}` }];
      const actor = sheetFor({ inventory: { equipped: 'w' }, resources: { hp: { value: 5 } } }, [w], ['poisoned']).document;
      actor.update = async data => {
        if ('system.resources.hp.value' in data) actor.system.resources.hp.value = data['system.resources.hp.value'];
      };
      const combat = { id: 'parity', round: round + 1,
        flags: { 'heroes-of-lite': { phases: { types: ['Player'], assignments: {}, index: 0, round } } } };
      const notes = await runPhaseStart(actor, combat);
      assert.equal(actor.system.resources.hp.value, 5 + amount - 4);
      assert.match(notes[0], new RegExp(`Healing Stone \\+${amount} HP`));
      assert.match(notes[1], /Poisoned -4 HP/);
      actor.system.resources.hp.value = 13;
      assert.deepEqual(await runPositivePhaseStart(actor, combat), ['Healing Stone +2 HP']);
      assert.equal(actor.system.resources.hp.value, 15);
      assert.deepEqual(await runPositivePhaseStart(actor, combat), []);
      actor.system.resources.hp.value = 5;
      assert.deepEqual(await runPositivePhaseStart(actor, { round: round + 1 }), []);
      assert.deepEqual(await runPositivePhaseStart(actor, null), []);
      actor.system.inventory.equipped = '';
      assert.deepEqual(await runPositivePhaseStart(actor, combat), []);
      actor.system.inventory.equipped = 'w';
      actor.system.resources.hp.value = 0;
      assert.deepEqual(await runPositivePhaseStart(actor, combat), []);
    }
  }),

  'Live forecasts and GM combat resolution use configured-round parity': async () => withSeedRefines(async () => {
    const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
    const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
    const previous = { combat: game.combat, user: game.user, users: game.users, canvas: globalThis.canvas,
      chat: globalThis.ChatMessage, roll: globalThis.Roll, config: globalThis.CONFIG, handlebars: foundry.applications.handlebars };
    const w = { ...weapon('w', 6, 'shiftingStone'), name: 'Even Stronger Stone' };
    w.system.refines = [{ id: 'refine.evenstronger' }];
    const actor = sheetFor({ weaponProficiency: 'shiftingStone', inventory: { weapons: ['w'], equipped: 'w' } }, [w]).document;
    const target = sheetFor({}).document;
    actor.testUserPermission = () => true;
    const scene = { id: 'parity-scene', grid: { size: 100 }, tiles: [], setFlag: setSceneFlag };
    const attackerToken = { id: 'a', name: 'Attacker', actor,
      document: { id: 'a', actor, uuid: 'Token.a', width: 1, height: 1, x: 0, y: 0, parent: scene } };
    const defenderToken = { id: 'b', name: 'Defender', actor: target,
      document: { id: 'b', actor: target, uuid: 'Token.b', width: 1, height: 1, x: 100, y: 0, parent: scene } };
    scene.tokens = [attackerToken.document, defenderToken.document];
    for (const unit of [actor, target]) {
      unit.update = async data => {
        if ('system.resources.hp.value' in data) unit.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.charge' in data) unit.system.charge = data['system.charge'];
      };
    }
    const entry = { id: 'a', actor, token: attackerToken.document, flags: {}, update: updateCombatantFlags,
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = structuredClone(value); } };
    const phases = { types: ['Player'], assignments: { a: 'Player' }, index: 0, round: 1 };
    game.combat = { round: 2, combatants: [entry], flags: { 'heroes-of-lite': { phases } } };
    game.user = { id: 'gm', isGM: true };
    game.users = { activeGM: { isSelf: true } };
    globalThis.canvas = { scene, grid: scene.grid };
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 1 })) }]; return this; }
    };
    globalThis.ChatMessage = { create: async () => ({}), getSpeaker: () => ({}) };
    foundry.applications.handlebars = { renderTemplate: async () => 'combat' };
    try {
      const forecast = Object.assign(Object.create(HolCombatForecast.prototype), { attackerToken, defenderToken, _strategies: [] });
      for (const round of [1, 2]) {
        phases.round = round;
        game.combat.round = round + 1;
        target.system.resources.hp.value = 15;
        const snapshot = forecast.computeForecast();
        assert.equal(snapshot.forecast.turn, round);
        assert.equal(snapshot.forecast.attacker.postCombatDamage, round === 2 ? 4 : 0);
        await resolveAuthoritativeCombat(attackerToken, defenderToken, game.user);
        assert.equal(target.system.resources.hp.value, round === 2 ? 11 : 15);
      }
    } finally {
      game.combat = previous.combat; game.user = previous.user; game.users = previous.users;
      globalThis.canvas = previous.canvas; globalThis.ChatMessage = previous.chat; globalThis.Roll = previous.roll;
      globalThis.CONFIG = previous.config; foundry.applications.handlebars = previous.handlebars;
    }
  }),

  'Cheap and Sealed cannot be removed or replaced after application': async () => withSeedRefines(async refines => {
    const { buildRefineIndex } = await import('../modules/refineIndex.ts');
    const previous = { item: globalThis.Item, ui: globalThis.ui };
    const warnings = [];
    globalThis.ui = { notifications: { warn: text => warnings.push(text) } };
    const event = { preventDefault() {}, stopPropagation() {},
      currentTarget: { dataset: { slot: '0' }, classList: { remove() {} } } };
    try {
      for (const id of ['cheap', 'sealed']) {
        const seed = refines.find(refine => refine.id === `refine.${id}`);
        const legacy = { ...seed, id: `legacy.${id}`, system: { ...seed.system, tags: [] } };
        refines.push(legacy);
        await buildRefineIndex();
        let dropped = legacy;
        globalThis.Item = { implementation: { fromDropData: async () => dropped } };
        const sheet = Object.create(HolWeaponSheet.prototype);
        const system = { weaponGroup: 'sword', might: 6, costG: 500, range: { min: 1, max: 1 }, refines: [{}, {}] };
        const updates = [];
        Object.defineProperty(sheet, 'document', { value: { system, pack: null, async update(data) {
          updates.push(data);
          for (const [key, value] of Object.entries(data)) {
            if (key.startsWith('system.')) system[key.slice(7)] = value;
          }
        } } });
        sheet._generateWeaponName = () => 'Weapon';
        sheet._refreshWielderBonuses = async () => {};
        await sheet._onDropRefine(event);
        assert.equal(updates.length, 1);
        await sheet._onRemoveRefine(event);
        assert.match(warnings.pop(), /cannot be removed or changed/);
        dropped = refines.find(refine => refine.system.category === 'basic' && refine.system.appliesToWeaponGroups.includes('sword'));
        await sheet._onDropRefine(event);
        assert.match(warnings.pop(), /Remove the existing refine/);
        assert.equal(updates.length, 1);
        assert.equal(system.refines[0].id, `refine.${id}`);
      }
    } finally {
      globalThis.Item = previous.item;
      globalThis.ui = previous.ui;
    }
  }),

  'Resolved Curse statuses are all persisted with source, duration and immunity rules': async () => withSeedRefines(async () => {
    const { buildUnitProfile } = await import('../modules/rules.ts');
    const { weaponTags } = await import('../modules/refineIndex.ts');
    const { buildForecast, resolveCombat } = await import('../modules/combat/engine.ts');
    const { applyCombatResult } = await import('../modules/combat/apply.ts');
    const previous = { combat: game.combat, chat: globalThis.ChatMessage, handlebars: foundry.applications.handlebars };
    const curse = { ...weapon('w', 0, 'curse'), name: 'Eerie Curse' };
    curse.system.innateAttributes = ['refine.poison'];
    curse.system.refines = [{ id: 'refine.eerie' }];
    const source = sheetFor({ inventory: { equipped: 'w' } }, [curse]).document;
    const target = sheetFor({}).document;
    Object.assign(source, { id: 'source', uuid: 'Actor.source' });
    Object.assign(target, { id: 'target', uuid: 'Actor.target' });
    for (const actor of [source, target]) {
      actor.update = async data => {
        actor.system.resources.hp.value = data['system.resources.hp.value'];
        if ('system.charge' in data) actor.system.charge = data['system.charge'];
      };
      actor.createEmbeddedDocuments = async (_type, docs) => actor.effects.push(...docs.map(doc => ({
        ...doc, id: `effect${actor.effects.length}`, disabled: false
      })));
    }
    const attackerToken = { name: 'Source', actor: source, document: { uuid: 'Token.source' } };
    const defenderToken = { name: 'Target', actor: target, document: { uuid: 'Token.target' } };
    game.combat = { flags: { 'heroes-of-lite': { phases: {
      types: ['Player', 'Enemy'], assignments: { a: 'Player', b: 'Enemy' }, index: 0, round: 1
    } } }, combatants: [
      { id: 'a', token: attackerToken.document }, { id: 'b', token: defenderToken.document }
    ] };
    let card;
    foundry.applications.handlebars = { renderTemplate: async (_path, data) => { card = data; return 'combat'; } };
    globalThis.ChatMessage = { getSpeaker: () => ({}), create: async () => ({}) };
    try {
      const profiles = { attacker: buildUnitProfile(source, { weaponTags }), defender: buildUnitProfile(target, { weaponTags }) };
      const forecast = buildForecast({ attacker: profiles.attacker, defender: profiles.defender });
      const result = resolveCombat(forecast,
        { attacker: { hp: 15, maxHp: 15 }, defender: { hp: 15, maxHp: 15 } }, () => 20);
      const apply = () => applyCombatResult({ attackerToken, defenderToken, profiles, forecast, result });
      await apply();
      const flags = () => target.effects.map(effect => effect.flags['heroes-of-lite'].status);
      assert.deepEqual(flags().map(flag => flag.key), ['poisoned', 'silenced']);
      assert.ok(flags().every(flag => flag.sourceActorId === 'source' && flag.phaseOwner === 'phase:Player' && flag.remaining === 3));
      assert.deepEqual(card.postCombat.map(entry => entry.statusLabel), ['Poisoned', 'Silenced']);
      for (const flag of flags()) flag.remaining = 1;
      await apply();
      assert.equal(target.effects.length, 2);
      assert.ok(flags().every(flag => flag.remaining === 1));
      target.effects = [];
      profiles.defender.skillTags = new Set(['immune:statusEffects']);
      await apply();
      assert.deepEqual(target.effects, []);
      profiles.defender.skillTags = new Set(['mod:statusDuration:1']);
      await apply();
      assert.equal(target.effects.length, 2);
      assert.ok(flags().every(flag => flag.remaining === 1));
    } finally {
      game.combat = previous.combat;
      globalThis.ChatMessage = previous.chat;
      foundry.applications.handlebars = previous.handlebars;
    }
  }),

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

  'The sheet shows the detected terrain and the bonuses it applies': async () => {
    const plain = await sheetFor({ terrain: 'plain' })._prepareContext({});
    const forest = await sheetFor({ terrain: 'forest' })._prepareContext({});
    assert.deepEqual([forest.terrain.label, forest.terrain.effects], ['Forest / Pillar', '+2 Avoid · +1 Def']);
    assert.equal(forest.derived.avoid - plain.derived.avoid, 2, 'the terrain Avoid bonus is applied');
    assert.equal(forest.combatStatTotals.def - plain.combatStatTotals.def, 1, 'the terrain Def bonus is applied');
    assert.equal(plain.terrain.effects, 'No bonuses');
    const fort = await sheetFor({ terrain: 'fort' })._prepareContext({});
    assert.match(fort.terrain.effects, /\+3 HP each phase/);
    const flier = await sheetFor({ terrain: 'forest', movementType: 'flier' })._prepareContext({});
    assert.equal(flier.terrain.effects, 'No bonuses');
    assert.match(flier.terrain.note, /Fliers ignore/);
  },

  'Stat steppers disable at floors, caps and an empty budget instead of allowing rejected updates': async () => {
    const row = (ctx, key) => ctx.combatStatRows.find(entry => entry.key === key);
    const card = (ctx, key) => ctx.nonCombatRows.find(entry => entry.key === key);
    const spending = await sheetFor({ stats: { hp: 15, atk: 7, spd: 3, dex: 3, def: 3, res: 3, luck: 3 },
      nonCombat: { strength: 3, intellect: 1, perception: 0, charisma: 0 } })._prepareContext({});
    assert.deepEqual([row(spending, 'atk').canIncrease, row(spending, 'atk').ceiling], [true, 8], 'the level cap limits +');
    assert.deepEqual([row(spending, 'spd').canDecrease, row(spending, 'spd').ceiling], [false, 8], 'the stat floor disables -');
    assert.equal(row(spending, 'hp').ceiling, 20);
    assert.deepEqual([card(spending, 'strength').canIncrease, card(spending, 'intellect').ceiling], [false, 3]);
    assert.equal(spending.combatBudget.state, 'remaining');
    assert.equal(spending.canLevelDown, false, 'level 1 cannot level down');

    const spent = await sheetFor({ stats: { hp: 20, atk: 8, spd: 5, dex: 3, def: 3, res: 3, luck: 3 },
      nonCombat: { strength: 3, intellect: 3, perception: 0, charisma: 0 } })._prepareContext({});
    assert(spent.combatStatRows.every(entry => !entry.canIncrease), 'no points left disables every combat +');
    assert(spent.nonCombatRows.every(entry => !entry.canIncrease), 'no points left disables every non-combat +');
    assert.equal(row(spent, 'atk').canDecrease, true);
    assert.deepEqual([spent.combatBudget, spent.nonCombatBudget].map(budget => budget.state), ['complete', 'complete']);
    assert.equal(row(spent, 'atk').ceiling, 8, 'typed values clamp to the current value when nothing is unspent');
  },

  'Overspending never displays negative unallocated points': async () => {
    const ctx = await sheetFor({
      nonCombat: { strength: 3, intellect: 3, perception: 2, charisma: 0 },
      stats: { hp: 30, atk: 10, spd: 10, dex: 10, def: 10, res: 10, luck: 10 }
    })._prepareContext({});
    assert.equal(ctx.unallocatedPoints, 0);
    assert.equal(ctx.unallocatedCombatPoints, 0);
    assert.equal(ctx.overspentPoints, 2);
    assert.equal(ctx.overspentCombatPoints, 45);
  },

  'Point allocations cannot exceed either budget, but a level decrease may expose a deficit': async () => {
    const previousActor = globalThis.Actor;
    const previousSetProperty = foundry.utils.setProperty;
    const previousUI = globalThis.ui;
    globalThis.Actor = class { async _preUpdate() { return true; } };
    foundry.utils.setProperty = (object, path, value) => {
      const keys = path.split('.');
      let current = object;
      for (const key of keys.slice(0, -1)) current = current[key] ??= {};
      current[keys.at(-1)] = value;
      return true;
    };
    globalThis.ui = { notifications: { warn() {} } };
    try {
      const { default: UnitActor, pointUpdate } = await import('../modules/documents/holActor.ts');
      const system = sheetFor({
        level: 2,
        stats: { hp: 20, atk: 8, spd: 8, dex: 3, def: 3, res: 3, luck: 3 },
        nonCombat: { strength: 3, intellect: 3, perception: 0, charisma: 0 }
      }).document.system;
      assert.match(pointUpdate(system, { 'system.stats.dex': 4 }).error, /combat points/);
      assert.match(pointUpdate(system, { system: { nonCombat: { perception: 1 } } }).error, /non-combat points/);
      assert.equal(pointUpdate(system, { 'system.level': 1 }).levelDeficit, true);
      assert.equal(pointUpdate(system, { 'system.level': 3, 'system.stats.dex': 4 }).error, null);
      const actor = Object.create(UnitActor.prototype);
      Object.assign(actor, { type: 'unit', system, flags: {} });
      assert.equal(await actor._preUpdate({ 'system.stats.dex': 4 }, {}, {}), false);
      const levelChange = { 'system.level': 1 };
      assert.equal(await actor._preUpdate(levelChange, {}, {}), true);
      assert.equal(levelChange.flags['heroes-of-lite'].levelPointDeficit, true);
      const deficit = sheetFor({ ...system, level: 1 }).document;
      deficit.flags = { 'heroes-of-lite': { levelPointDeficit: true } };
      const sheet = Object.create(HolActorSheet.prototype);
      Object.defineProperty(sheet, 'document', { value: deficit });
      assert.equal((await sheet._prepareContext({})).unallocatedCombatPoints, -3);
    } finally {
      globalThis.Actor = previousActor;
      foundry.utils.setProperty = previousSetProperty;
      globalThis.ui = previousUI;
    }
  },

  'Equipping requires an actual granted proficiency and a carried weapon': async () => {
    const { canEquipWeapon } = await import('../modules/skills.ts');
    const sword = weapon('sword', 4);
    const lance = weapon('lance', 4, 'lance');
    const axe = weapon('axe', 4, 'axe');
    const dual = { id: 'dual', type: 'skill', system: { tags: ['grant:weaponProficiency:+1'] } };
    const actor = sheetFor({
      weaponProficiency: 'sword', extraProficiencies: ['lance', 'axe'],
      skills: [], inventory: { weapons: ['sword', 'lance'], items: [], equipped: '' }
    }, [sword, lance, axe, dual]).document;
    assert.equal(canEquipWeapon(actor, sword), true);
    assert.equal(canEquipWeapon(actor, lance), false);
    actor.system.skills = ['dual'];
    assert.equal(canEquipWeapon(actor, lance), true);
    assert.equal(canEquipWeapon(actor, axe), false);
    actor.system.inventory.weapons.push('axe');
    assert.equal(canEquipWeapon(actor, axe), false);

    const sheet = sheetFor({
      weaponProficiency: 'sword', inventory: { weapons: ['lance'], items: [], equipped: '' }
    }, [lance]);
    let updated = false;
    let warning = '';
    const previousUI = globalThis.ui;
    globalThis.ui = { notifications: { warn: message => { warning = message; } } };
    sheet.document.update = async () => { updated = true; };
    try {
      await HolActorSheet._onEquipWeapon.call(sheet, {}, { dataset: { weaponId: 'lance' } });
      assert.equal(updated, false);
      assert.match(warning, /lacks its proficiency/);
    } finally {
      globalThis.ui = previousUI;
    }
  },

  'Sheet equipment buttons can unequip and re-equip a carried weapon outside a scene': async () => {
    const sheet = sheetFor({
      weaponProficiency: 'sword', inventory: { weapons: ['w'], items: [], equipped: 'w' }
    }, [weapon('w', 6)]);
    Object.assign(sheet.document, { id: 'hero', uuid: 'Actor.hero', isOwner: true,
      getActiveTokens: () => [], update: async changes => {
        sheet.document.system.inventory.equipped = changes['system.inventory.equipped'];
      } });
    const previous = { canvas: globalThis.canvas, combat: game.combat };
    globalThis.canvas = null; game.combat = null;
    try {
      await HolActorSheet.DEFAULT_OPTIONS.actions.equipWeapon.call(sheet, {}, { dataset: { weaponId: 'w' } });
      assert.equal(sheet.document.system.inventory.equipped, '');
      await HolActorSheet.DEFAULT_OPTIONS.actions.equipWeapon.call(sheet, {}, { dataset: { weaponId: 'w' } });
      assert.equal(sheet.document.system.inventory.equipped, 'w');
    } finally { globalThis.canvas = previous.canvas; game.combat = previous.combat; }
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

tests['Reflex decisions persist combatant and Guardian HP/Charge while respecting reserved Techniques'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
  const add = (actor, key) => {
    const seed = seeds.find(seed => seed.id === `skill.${key}`);
    const previousGet = actor.items.get;
    const item = { id: key, name: seed.name, type: 'skill', system: seed, flags: { 'heroes-of-lite': { sourceId: seed.id } } };
    actor.items.get = id => id === key ? item : previousGet(id);
    actor.system.skills.push(key);
  };
  await withTechniqueEncounter(async f => {
    const previous = { dialog: foundry.applications.api.DialogV2, randomID: foundry.utils.randomID };
    let prompts = 0;
    foundry.utils.randomID = () => `reflex-${++prompts}`;
    foundry.applications.api.DialogV2 = { prompt: async options => {
      assert.match(options.content, /Do you want to use Pavise/);
      return 'pavise';
    } };
    try {
      add(f.foe, 'pavise');
      f.foe.system.charge = 2;
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
      assert.equal(f.foe.system.resources.hp.value, 91);
      assert.equal(f.foe.system.charge, 1);
      assert.equal(prompts, 1, 'no second offer after spending all available Charge');
      f.hero.system.resources.hp.value = 100;
      f.hero.system.charge = 6;
      add(f.hero, 'pavise');
      f.foe.system.skills = [];
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, [],
        [{ side: 'attacker', strike: 0, skills: ['sol'] }, { side: 'attacker', strike: 1, skills: ['sol'] }]);
      assert.equal(prompts, 1, 'reserved attack Techniques cannot be double-spent on a Reflex');
      assert.equal(f.hero.system.charge, 1);
      f.attacker.document.disposition = -1; f.defender.document.disposition = 1;
      const guardian = { ...f.hero, id: 'protector', uuid: 'Actor.protector', name: 'Protector',
        system: structuredClone(f.hero.system), effects: [],
        async deleteEmbeddedDocuments(_type, ids) { this.effects = this.effects.filter(effect => !ids.includes(effect.id)); } };
      guardian.system.skills = [];
      guardian.system.charge = 1;
      guardian.system.resources.hp.value = 4;
      add(guardian, 'guardian');
      const protector = { id: 'protector', uuid: 'Token.protector', actor: guardian, parent: f.attacker.document.parent,
        x: 100, y: 100, width: 1, height: 1, disposition: 1, flags: {} };
      f.attacker.document.parent.tokens.push(protector);
      f.hero.system.skills = []; f.foe.system.resources.hp.value = 100;
      foundry.applications.api.DialogV2.prompt = async options => { assert.match(options.content, /Guardian/); return 'guardian'; };
      protector.x = 500;
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
      assert.equal(guardian.system.charge, 1, 'nonadjacent allies are never offered Guardian');
      protector.x = 100;
      protector.flags = { 'heroes-of-lite': { rescue: { carriedBy: 'carrier' } } };
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
      assert.equal(guardian.system.charge, 1, 'carried units cannot protect allies');
      protector.flags = {};
      f.foe.system.resources.hp.value = 100;
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
      assert.equal(guardian.system.resources.hp.value, 0);
      assert.equal(guardian.system.charge, 0);
      assert.equal(f.foe.system.resources.hp.value, 94, 'only the first incoming strike is redirected');
      f.foe.system.charge = 2;
      add(f.foe, 'pavise');
      foundry.applications.api.DialogV2.prompt = async () => { f.foe.system.charge = 0; return 'pavise'; };
      await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner), /participant changed/);
      assert.equal(f.foe.system.resources.hp.value, 94, 'stale reactions do not apply HP changes');
    } finally {
      foundry.applications.api.DialogV2 = previous.dialog; foundry.utils.randomID = previous.randomID;
    }
  });
};

tests['Reflex prompts accept only the selected active owner and fall back to the GM on timeout'] = async () => {
  const { promptReflex, registerReflexPrompts } = await import('../modules/combat/reflexPrompt.ts');
  await withTechniqueEncounter(async f => {
    const previous = { dialog: foundry.applications.api.DialogV2, randomID: foundry.utils.randomID,
      create: ChatMessage.create, warn: console.warn, timeout: globalThis.setTimeout, clear: globalThis.clearTimeout };
    const owner = { id: 'foe', active: true, isGM: false, character: f.foe };
    game.users.contents = [owner, { id: 'offline', active: false, isGM: false }];
    let nonce = 0, unauthorized = 0, localPrompts = 0;
    foundry.utils.randomID = () => `owner-reflex-${++nonce}`;
    foundry.applications.api.DialogV2 = { prompt: async () => { localPrompts++; return null; } };
    console.warn = () => unauthorized++;
    registerReflexPrompts();
    const hook = f.handlers.get('createChatMessage');
    const options = [{ key: 'pavise', name: 'Pavise', cost: 2 }];
    let requestData;
    ChatMessage.create = async data => {
      const message = await previous.create(data);
      if (data.flags?.['heroes-of-lite']?.reflexPrompt) {
        requestData = data.flags['heroes-of-lite'].reflexPrompt;
        const reply = choice => ({ flags: { 'heroes-of-lite': { reflexReply: { id: requestData.id, choice } } }, async delete() {} });
        hook(reply('pavise'), {}, f.owner.id);
        hook(reply('aegis'), {}, owner.id);
        hook(reply('pavise'), {}, owner.id);
        hook(reply('pavise'), {}, owner.id);
      }
      return message;
    };
    try {
      assert.equal(await promptReflex(f.foe, 'foe', options, 'Incoming attack'), 'pavise');
      assert.equal(requestData.userId, owner.id);
      assert.equal(unauthorized, 2, 'wrong owner and invalid art rejected; duplicate response ignored');
      assert.equal(localPrompts, 0, 'GM is not prompted while the player answers');
      owner.active = false;
      await promptReflex(f.foe, 'foe', options, 'Incoming attack');
      assert.equal(localPrompts, 1, 'offline owners use the GM immediately');
      owner.active = true;
      ChatMessage.create = previous.create;
      globalThis.setTimeout = callback => { queueMicrotask(callback); return 1; };
      globalThis.clearTimeout = () => {};
      await promptReflex(f.foe, 'foe', options, 'Incoming attack');
      assert.equal(localPrompts, 2);
      assert.match(f.warnings.at(-1), /60 seconds.*GM will decide/);
    } finally {
      foundry.applications.api.DialogV2 = previous.dialog; foundry.utils.randomID = previous.randomID;
      ChatMessage.create = previous.create; console.warn = previous.warn;
      globalThis.setTimeout = previous.timeout; globalThis.clearTimeout = previous.clear;
    }
  });
};

tests['Only the requested player sees and answers a GM-authored Reflex prompt'] = async () => {
  const { registerReflexPrompts } = await import('../modules/combat/reflexPrompt.ts');
  await withTechniqueEncounter(async f => {
    const previous = { dialog: foundry.applications.api.DialogV2, create: ChatMessage.create };
    const owner = { id: 'foe', active: true, isGM: false, character: f.foe };
    game.user = owner; f.gm.isSelf = false;
    let prompts = 0, finish;
    const response = new Promise(resolve => { finish = resolve; });
    foundry.applications.api.DialogV2 = { prompt: async options => {
      prompts++;
      assert.match(options.content, /Do you want to use Pavise/);
      return 'pavise';
    } };
    ChatMessage.create = async data => { finish(data); return {}; };
    registerReflexPrompts();
    const hook = f.handlers.get('createChatMessage');
    const message = { id: 'reaction', flags: { 'heroes-of-lite': { reflexPrompt: {
      id: 'owner-only', userId: owner.id, name: 'Foe', reason: 'Incoming attack',
      options: [{ key: 'pavise', name: 'Pavise', cost: 2 }]
    } } } };
    try {
      hook(message, {}, f.owner.id);
      assert.equal(prompts, 0, 'non-GM prompt forgery ignored');
      hook(message, {}, f.gm.id);
      const reply = await response;
      assert.equal(prompts, 1);
      assert.deepEqual(reply.flags['heroes-of-lite'].reflexReply, { id: 'owner-only', choice: 'pavise' });
      assert.deepEqual(reply.whisper, [f.gm.id, owner.id]);
      await Promise.resolve();
    } finally { foundry.applications.api.DialogV2 = previous.dialog; ChatMessage.create = previous.create; }
  });
};

tests['Miracle uses the Divine Dice-reviewed hit without replaying accepted reactions'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  await withTechniqueEncounter(async f => {
    const previous = { dialog: foundry.applications.api.DialogV2, settings: game.settings, randomID: foundry.utils.randomID };
    const seed = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'))
      .find(seed => seed.id === 'skill.miracle');
    const get = f.foe.items.get;
    f.foe.items.get = id => id === 'miracle' ? { name: seed.name, system: seed } : get(id);
    f.foe.system.skills.push('miracle');
    f.foe.system.resources.hp.value = 3;
    f.foe.system.charge = 4;
    f.hero.system.resources.hp.value = 100;
    const settings = new Map([['divineDice', true], ['divineState', { session: 1, recharged: 1, used: [] }]]);
    game.settings = { get: (_scope, key) => settings.get(key), set: async (_scope, key, value) => settings.set(key, value) };
    let divine = 0, reflex = 0;
    foundry.utils.randomID = () => 'miracle-divine';
    foundry.applications.api.DialogV2 = { prompt: async options => {
      if (options.window.title.startsWith('Divine Dice')) return ++divine === 1 ? { index: 0, value: 1 } : { value: 0 };
      reflex++; return 'miracle';
    } };
    try {
      await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
      assert.equal(reflex, 1, 'miss after replacement does not offer Miracle; lethal follow-up does');
      assert.equal(f.foe.system.resources.hp.value, 1);
      assert.equal(f.foe.system.charge, 1);
    } finally {
      foundry.applications.api.DialogV2 = previous.dialog; game.settings = previous.settings;
      foundry.utils.randomID = previous.randomID;
    }
  });
};

tests['Staff Techniques heal and cure other allied units, spend validated Charge, and expose Cease Conflict without Wrathful Staff'] = async () => {
  const { buildRefineIndex } = await import('../modules/refineIndex.ts');
  const { resolveAuthoritativeStaffEffect, registerCombatAuthority } = await import('../modules/combat/authority.ts');
  const { promptStaffEffect } = await import('../modules/combat/staff.ts');
  const previous = { game: globalThis.game, ui: globalThis.ui, canvas: globalThis.canvas, document: globalThis.document,
    chat: globalThis.ChatMessage, dialog: foundry.applications.api.DialogV2, hooks: globalThis.Hooks };
  const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
  const skills = ['revitalize', 'heavenly-light', 'cease-conflict', 'quickened-pulse', 'imbue', 'multitask'].map(key => {
    const seed = seeds.find(entry => entry.id === `skill.${key}`);
    return { id: key, name: seed.name, type: 'skill', system: seed,
      flags: { 'heroes-of-lite': { sourceId: seed.id } } };
  });
  skills.push({ id: 'nihil', name: 'Nihil', type: 'skill', system: { type: 'passive' } });
  const staff = { id: 'staff', name: 'Restore', type: 'weapon', system: {
    weaponGroup: 'staff', might: 5, range: { min: 1, max: 1 }, innateAttributes: ['refine.restore'] } };
  const actors = Array.from({ length: 7 }, (_, index) => {
    const actor = sheetFor({
      level: 25, charge: 6, weaponProficiency: 'staff',
      resources: { hp: { value: index === 5 ? 0 : 2 } },
      inventory: { weapons: ['staff'], items: [], equipped: 'staff' },
      skills: index === 0 ? skills.filter(skill => skill.id !== 'nihil').map(skill => skill.id) : []
    }, [staff, ...skills], ['poisoned', 'injured']).document;
    Object.assign(actor, { id: `s${index}`, uuid: `Actor.s${index}`, isOwner: true,
      testUserPermission: user => user.id === 'owner' || user.isGM,
      async update(data) {
        for (const [key, value] of Object.entries(data)) {
          const parts = key.split('.');
          const parent = parts.slice(0, -1).reduce((object, part) => object[part], this);
          parent[parts.at(-1)] = value;
        }
      },
      async deleteEmbeddedDocuments(_type, ids) { this.effects = this.effects.filter(effect => !ids.includes(effect.id)); }
    });
    return actor;
  });
  const scene = { id: 'staff-techniques', grid: { size: 100 }, tiles: [], tokens: [] };
  const tokens = actors.map((actor, index) => ({ id: actor.id, name: actor.id, actor, document: {
    id: actor.id, name: actor.id, uuid: `Token.${actor.id}`, actor, parent: scene,
    x: index === 1 || index === 3 ? 100 : index * 1000, y: 0, width: 1, height: 1,
    disposition: index === 3 ? -1 : 1,
    flags: index === 4 ? { 'heroes-of-lite': { rescue: { carriedBy: 's0' } } } : {}
  } }));
  scene.tokens = [...tokens.map(token => token.document), { ...tokens[2].document, id: 'duplicate' }];
  const owner = { id: 'owner', isGM: false, targets: new Set([tokens[1]]) };
  const gm = { id: 'gm', isGM: true, isSelf: true };
  const refines = [{ id: 'restore', type: 'refine', name: 'Restore',
    flags: { 'heroes-of-lite': { sourceId: 'refine.restore' } }, system: { tags: ['statusCure:all'] } }];
  const packs = [{ collection: 'heroes-of-lite.hol-player-refines', documentName: 'Item', getDocuments: async () => refines }];
  packs.get = id => packs.find(pack => pack.collection === id);
  const messages = [];
  try {
    globalThis.game = { ...previous.game, user: owner, combat: null, packs, items: [],
      users: { activeGM: gm, get: id => id === owner.id ? owner : gm } };
    globalThis.canvas = { scene, tokens: { placeables: tokens } };
    globalThis.ui = { notifications: { error() {} } };
    globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
    globalThis.ChatMessage = { create: async data => { messages.push(data); return {}; }, getSpeaker: () => ({}) };
    await buildRefineIndex();
    const [caster, primary, ally, enemy, carried, defeated, distant] = actors;
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'revitalize'), /cannot be used/);
    caster.system.charge = 1;
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light'), /Not enough Charge/);
    assert.equal(primary.system.resources.hp.value, 2);
    caster.system.charge = 6;

    let promptIndex = 0;
    foundry.applications.api.DialogV2 = { prompt: async options => {
      if (promptIndex++ === 0) return 'heal';
      assert.match(options.content, /heavenly-light/);
      assert.match(options.content, /2 Charge/);
      return { technique: 'heavenly-light', strategy: '' };
    } };
    let handler;
    globalThis.Hooks = { on: (name, callback) => { if (name === 'createChatMessage') handler = callback; } };
    registerCombatAuthority();
    await promptStaffEffect(tokens[0], tokens[1]);
    const request = messages.at(-1);
    assert.equal(request.flags['heroes-of-lite'].staffRequest.technique, 'heavenly-light');
    await new Promise((resolve, reject) => handler({
      flags: request.flags, async delete() { resolve(); }, async update(data) { reject(new Error(data.content)); }
    }, {}, owner.id));
    assert.equal(primary.system.resources.hp.value, 7, 'ordinary staff healing respects Injured');
    assert.equal(ally.system.resources.hp.value, 12, 'linked tokens heal only once');
    assert.equal(distant.system.resources.hp.value, 12, 'no additional range limit');
    for (const actor of [caster, enemy, carried]) assert.equal(actor.system.resources.hp.value, 2);
    assert.equal(defeated.system.resources.hp.value, 0);
    assert.equal(caster.system.charge, 5, '6 - discounted 2 + earned 1');
    assert.match(messages.at(-1).content, /Heavenly Light.*2 Charge.*s2: restores 10 HP/);

    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'restore', owner, 'revitalize');
    for (const actor of [primary, ally, distant]) {
      assert.deepEqual(actor.effects.map(effect => effect.flags['heroes-of-lite'].status.key), ['injured']);
    }
    for (const actor of [caster, enemy, carried, defeated]) assert.equal(actor.effects.length, 2);
    assert.equal(caster.system.charge, 4);
    ally.effects.push({ id: 'again', ...statusEffectData('poisoned') });
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'restore', owner, 'revitalize');
    assert.equal(ally.effects.length, 2, 'no mass cure when primary has no curable status');
    primary.system.resources.hp.value = 15;
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light');
    assert.equal(ally.system.resources.hp.value, 12, 'no mass heal from a full-HP target');

    caster.system.skills = caster.system.skills.filter(id => id !== 'quickened-pulse');
    caster.system.charge = 6;
    primary.system.resources.hp.value = 2;
    const combatants = tokens.map((token, index) => ({ id: `c${index}`, actor: token.actor, token: token.document,
      async setFlag() {} }));
    game.combat = { combatants, flags: { 'heroes-of-lite': { phases: {
      types: ['Player', 'Partner', 'Enemy'], index: 0, round: 1,
      assignments: { c0: 'Player', c1: 'Player', c2: 'Partner', c3: 'Enemy', c4: 'Player', c5: 'Player', c6: 'Enemy' }
    } } } };
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light');
    assert.equal(ally.system.resources.hp.value, 15, 'allied Partner healed up to its HP cap');
    assert.equal(distant.system.resources.hp.value, 12, 'phase assignments override friendly disposition');
    assert.equal(caster.system.charge, 4, '6 - undiscounted 3 + earned 1');
    caster.system.skills = caster.system.skills.filter(id => id !== 'heavenly-light');
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light'), /not learned/);
    game.combat = null;

    owner.targets = new Set([tokens[3]]);
    caster.system.charge = 6;
    enemy.system.level = 26;
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[3], 'cease-conflict', owner), /not available/);
    enemy.system.level = 25;
    enemy.system.skills = ['nihil'];
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[3], 'cease-conflict', owner), /not available/);
    enemy.system.skills = [];
    enemy.effects.push({ id: 'refine-buff', flags: { 'heroes-of-lite': { buff: { kind: 'refine', key: 'weapon' } } } });
    foundry.applications.api.DialogV2 = { prompt: async options => {
      assert.match(options.content, /Cease Conflict/);
      return 'cease-conflict';
    } };
    await promptStaffEffect(tokens[0], tokens[3]);
    assert.equal(messages.at(-1).flags['heroes-of-lite'].staffRequest.effect, 'cease-conflict');
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[3], 'cease-conflict', owner);
    assert.equal(enemy.system.inventory.equipped, '');
    assert(!enemy.effects.some(effect => effect.id === 'refine-buff'), 'disarming clears weapon refine effects');
    assert.equal(enemy.system.resources.hp.value, 2);
    assert.equal(caster.system.charge, 5);
    assert.deepEqual(messages.at(-1).rolls, [], 'Cease Conflict does not roll accuracy');

    owner.targets = new Set([tokens[1]]);
    caster.system.skills.push('heavenly-light');
    caster.system.charge = 4;
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light', 'imbue'), /Not enough/);
    caster.system.charge = 5;
    primary.system.resources.hp.value = 2;
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, 'heavenly-light', 'imbue');
    assert.equal(primary.system.resources.hp.value, 12, 'Imbue adds exactly 5 to the normal 5 HP heal');
    assert.equal(caster.system.charge, 1, '2 + 3 are paid together, then 1 Charge earned');
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, undefined, 'imbue'), /Not enough/);
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, undefined, 'multitask'), /Strategy.*cannot be used/);
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'restore', owner, undefined, 'imbue'), /Strategy.*cannot be used/);
    caster.system.charge = 5;
    primary.system.resources.hp.value = 2;
    await resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'restore', owner, 'revitalize', 'multitask');
    assert.equal(primary.system.resources.hp.value, 7, 'non-healing Restore also heals exactly 5');
    assert.equal(primary.effects.length, 1, 'Injured is still not cured');
    assert.equal(caster.system.charge, 1);
    caster.system.charge = 5;
    caster.system.skills.push('nihil');
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[1], 'heal', owner, undefined, 'imbue'), /not learned/);
    caster.system.skills = caster.system.skills.filter(id => id !== 'nihil');
    owner.targets = new Set([tokens[3]]);
    await assert.rejects(resolveAuthoritativeStaffEffect(tokens[0], tokens[3], 'cease-conflict', owner, undefined, 'multitask'), /Strategy.*cannot be used/);
  } finally {
    globalThis.game = previous.game; globalThis.ui = previous.ui; globalThis.canvas = previous.canvas; globalThis.document = previous.document;
    globalThis.ChatMessage = previous.chat; globalThis.Hooks = previous.hooks;
    foundry.applications.api.DialogV2 = previous.dialog;
    await buildRefineIndex();
  }
};

tests['Seeded item summaries distinguish prerequisites from automation tags and show only meaningful bonuses'] = async () => {
  const { itemPresentation, readablePrerequisites, readableBonuses } = await import('../modules/sheets/itemPresentation.ts');
  const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
  const drawBack = seeds.find(skill => skill.id === 'skill.draw-back');
  const summary = itemPresentation('skill', { ...drawBack, prerequisite: drawBack.prereq });
  assert.deepEqual(summary.requirements, []);
  assert(!JSON.stringify(summary).includes('Level 5'));
  assert(!JSON.stringify(summary).includes('movement:self'));
  assert.deepEqual(readablePrerequisites({ typeGroup: 'infantry', prerequisite: ['level:5', 'skill:monstrous|weapon:curse'] }),
    ['Infantry movement', 'Level 5 or higher', 'Monstrous learned OR Curse proficiency']);
  assert.deepEqual(readablePrerequisites({ typeGroup: 'sword, lance, and axe', prerequisite: ['weapon:lance|strike'] }),
    ['Lance proficiency OR Strike proficiency'], 'explicit proficiency alternatives override the group label');
  assert.deepEqual(readablePrerequisites({ typeGroup: 'fiend', prerequisite: [] }, { name: 'Monstrous' }), []);
  assert.deepEqual(readablePrerequisites({ typeGroup: 'personal', prerequisite: [] }), ['GM-approved personal skill']);
  assert.deepEqual(readableBonuses({ hp: null, atk: 0, might: 3, minRange: -1, avoid: undefined }),
    [{ label: 'Weapon Might', value: '+3' }, { label: 'Minimum range', value: '-1' }]);
  const herb = itemPresentation('consumable', { uses: 0, costG: 0, range: 'Self', temporaryStatBonuses: { hp: 0 } });
  assert.deepEqual(herb.bonusRows, []);
  assert(herb.itemFacts.some(fact => fact.value === 'Spent (0)'));
  assert(itemPresentation('weapon', { costG: null }).itemFacts.some(fact => fact.value === 'Not priced in the rules'));
};

tests['Player compendium skill sheets expose readable requirements and the same character eligibility used by drag/drop'] = async () => {
  await withCreationFixture(async ({ actor, catalog }) => {
    const skill = catalog.find(item => item.id === 'skill.luna');
    const sheet = Object.create(HolSkillSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: { ...skill, pack: 'heroes-of-lite.hol-skills',
      system: { ...skill.system, toObject: () => structuredClone(skill.system) } } });
    game.user.character = actor;
    let context = await sheet._prepareContext({});
    assert.equal(context.eligibility.state, 'blocked');
    assert.match(context.eligibility.detail, /level 20/i);
    actor.system.level = 20;
    actor.system.weaponProficiency = 'lance';
    context = await sheet._prepareContext({});
    assert.equal(context.eligibility.state, 'eligible');
    actor.system.skills = [skill.id];
    actor.items.get = id => id === skill.id ? skill : undefined;
    context = await sheet._prepareContext({});
    assert.equal(context.eligibility.state, 'known');
    game.user.character = null;
    context = await sheet._prepareContext({});
    assert.equal(context.eligibility, undefined);
    assert(context.requirements.includes('Level 20 or higher'));
    assert(context.requirements.includes('Lance proficiency OR Strike proficiency'));
  });
};

async function withCreationFixture(run) {
  const previous = { game: globalThis.game, ui: globalThis.ui, dialog: foundry.applications.api.DialogV2,
    actor: globalThis.Actor, chat: globalThis.ChatMessage, hooks: globalThis.Hooks, fromUuid: globalThis.fromUuid,
    expandObject: foundry.utils.expandObject };
  const catalog = [];
  for (const [file, type] of [['skills', 'skill'], ['weapons', 'weapon'], ['consumables', 'consumable']]) {
    const seeds = JSON.parse(await readFile(new URL(`../data/seed/${file}.json`, import.meta.url), 'utf8'));
    catalog.push(...seeds.filter(seed => !seed.prereq?.includes('gmOnly')).map(seed => {
      const data = { name: seed.name, type, system: { ...seed, prerequisite: seed.prereq ?? [] },
        flags: { 'heroes-of-lite': { sourceId: seed.id } } };
      return { ...data, id: seed.id, toObject: () => structuredClone(data) };
    }));
  }
  const settings = new Map([['divineDice', false], ['classicMode', false], ['classicMapOnly', false],
    ['divineRecharge', 3], ['divineState', { session: 1, recharged: 1, used: [] }]]);
  const player = { id: 'player', isGM: false, targets: new Set() };
  const secondPlayer = { ...player, id: 'second-player' };
  const gm = { id: 'gm', isGM: true, get isSelf() { return game.user.id === 'gm'; } };
  globalThis.game = { ...previous.game, user: player, combat: null,
    users: { activeGM: gm, get: id => [gm, player, secondPlayer].find(user => user.id === id) },
    settings: { get: (_scope, key) => settings.get(key), set: async (_scope, key, value) => settings.set(key, value) },
    packs: new Map(['hol-skills', 'hol-weapons', 'hol-consumables'].map(name =>
      [`heroes-of-lite.${name}`, { getDocuments: async () => catalog.filter(item =>
        item.type === (name === 'hol-skills' ? 'skill' : name === 'hol-weapons' ? 'weapon' : 'consumable')) }])) };
  const warnings = [];
  const infos = [];
  globalThis.ui = { notifications: { error: text => warnings.push(text), warn: text => warnings.push(text), info: text => infos.push(text) } };
  const actor = sheetFor({ weaponProficiency: 'sword' }).document;
  globalThis.Actor = previous.actor ?? class {};
  Object.setPrototypeOf(actor, Actor.prototype);
  const items = [];
  const owners = new Set([player.id, secondPlayer.id]);
  const merge = (base, changes) => {
    const result = structuredClone(base);
    for (const [key, value] of Object.entries(changes)) {
      result[key] = value && typeof value === 'object' && !Array.isArray(value)
        ? merge(result[key] ?? {}, value) : structuredClone(value);
    }
    return result;
  };
  foundry.utils.expandObject = flat => {
    const result = {};
    for (const [path, value] of Object.entries(flat)) {
      const keys = path.split('.');
      let current = result;
      for (const key of keys.slice(0, -1)) current = current[key] ??= {};
      current[keys.at(-1)] = structuredClone(value);
    }
    return result;
  };
  Object.assign(actor, { uuid: 'Actor.creation', id: 'creation', isOwner: true, flags: {},
    testUserPermission: user => user.isGM || owners.has(user.id),
    clone(data) {
      const entries = (data.items ?? items).map(item => ({ ...item, id: item._id ?? item.id }));
      return { ...actor, system: merge(actor.system, data.system ?? {}), flags: merge(actor.flags, data.flags ?? {}),
        items: { get: id => entries.find(item => item.id === id) } };
    },
    items: { get: id => items.find(item => item.id === id), map: fn => items.map(fn),
      find: fn => items.find(fn), some: fn => items.some(fn), get size() { return items.length; },
      [Symbol.iterator]: () => items[Symbol.iterator]() },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) {
        if (path === 'items') {
          for (const data of value) {
            const existing = items.find(item => item.id === data._id);
            if (existing) Object.assign(existing, data);
            else items.push({ ...structuredClone(data), id: data._id, toObject() {
              const { toObject, ...data } = this; return structuredClone(data);
            } });
          }
          continue;
        }
        const keys = path.split('.');
        let current = actor;
        for (const key of keys.slice(0, -1)) current = current[key] ??= {};
        current[keys.at(-1)] = structuredClone(value);
      }
      return actor;
    },
    async setFlag(scope, key, value) { await actor.update({ [`flags.${scope}.${key}`]: value }); }
  });
  const handlers = new Map();
  const messages = [];
  globalThis.Hooks = { on: (name, handler) => { handlers.set(name, handler); } };
  globalThis.fromUuid = async uuid => uuid === actor.uuid ? actor : null;
  globalThis.ChatMessage = { async create(data) {
    const message = { ...data, async update(changes) { Object.assign(this, changes); } };
    messages.push(message);
    return message;
  } };
  const dispatch = async (message, userId = player.id) => {
    game.user = gm;
    await handlers.get('createChatMessage')(message, {}, userId);
  };
  const draft = { step: 0, level: 1, movementType: 'infantry', weaponProficiency: 'sword', size: 'medium',
    stats: { hp: 20, atk: 8, spd: 5, dex: 3, def: 3, res: 3, luck: 3 },
    nonCombat: { strength: 3, intellect: 3, perception: 0, charisma: 0 },
    skills: ['skill.shove', 'skill.draw-back'] };
  try { await run({ catalog, actor, draft, items, settings, warnings, infos, gm, player, secondPlayer, owners, messages, dispatch }); }
  finally {
    globalThis.game = previous.game; globalThis.ui = previous.ui; foundry.applications.api.DialogV2 = previous.dialog;
    globalThis.Actor = previous.actor; globalThis.ChatMessage = previous.chat; globalThis.Hooks = previous.hooks;
    globalThis.fromUuid = previous.fromUuid; foundry.utils.expandObject = previous.expandObject;
  }
}

tests['Guided creation enforces exact allocations, movement bonus, slot count and starting-level authorization'] = async () => {
  const { validateCreation } = await import('../modules/creation.ts');
  await withCreationFixture(async ({ actor, draft, catalog }) => {
    assert.doesNotThrow(() => validateCreation(draft, actor, catalog));
    for (const changes of [
      { stats: { ...draft.stats, atk: 9 } }, { stats: { ...draft.stats, atk: 7 } },
      { nonCombat: { ...draft.nonCombat, charisma: 1 } }, { skills: ['skill.shove', 'skill.shove'] },
      { skills: ['skill.sol', 'skill.draw-back'] }, { skills: ['skill.shove', 'skill.sol'] },
      { level: 5 }
    ]) assert.throws(() => validateCreation({ ...draft, ...changes }, actor, catalog));
    actor.flags = { 'heroes-of-lite': { creationPermissions: { higherLevel: true, startingLevel: 1 } } };
    actor.system.level = 25;
    assert.throws(() => validateCreation({ ...draft, level: 5 }, actor, catalog), /authorize/);
    const personal = { ...draft, skills: ['skill.shove', 'personal.custom'], personal: { name: 'Custom', effect: 'GM-adjudicated effect.' } };
    assert.throws(() => validateCreation(personal, actor, catalog), /GM-approved/);
    actor.flags['heroes-of-lite'].creationPermissions.personal = true;
    assert.doesNotThrow(() => validateCreation(personal, actor, catalog));
  });
};

tests['Creation grants the canonical free weapon, Herb and 1000 Gold once without resetting existing characters'] = async () => {
  const { STARTING_WEAPONS, finalizeCreation, sourceId } = await import('../modules/creation.ts');
  for (const [group, weaponId] of Object.entries(STARTING_WEAPONS)) {
    await withCreationFixture(async ({ actor, draft, catalog, items, gm }) => {
      game.user = gm;
      draft.weaponProficiency = group;
      await finalizeCreation(actor, draft, catalog);
      assert.equal(actor.system.money, 1000);
      assert.equal(actor.system.resources.hp.value, 20);
      assert.equal(actor.system.inventory.weapons.length, 1);
      assert.equal(sourceId(actor.items.get(actor.system.inventory.equipped)), weaponId);
      assert.equal(sourceId(actor.items.get(actor.system.inventory.items[0])), 'consumable.herb');
      assert.deepEqual(actor.system.skills.map(id => sourceId(actor.items.get(id))), draft.skills);
      assert.equal(items.length, 4);
      await assert.rejects(() => finalizeCreation(actor, draft, catalog), /already/);
      assert.equal(actor.system.money, 1000);
      assert.equal(items.length, 4);
    });
  }
  await withCreationFixture(async ({ actor, draft, catalog, gm }) => {
    game.user = gm;
    actor.system.money = 5;
    await assert.rejects(() => finalizeCreation(actor, draft, catalog), /empty inventory/);
    assert.equal(actor.system.money, 5);
    assert.equal(actor.flags['heroes-of-lite']?.creationComplete, undefined);
  });
};

tests['Creation workflow saves a resumable draft, follows the five steps and commits only at review'] = async () => {
  const { openCreation, registerCreationAuthority } = await import('../modules/creation.ts');
  await withCreationFixture(async ({ actor, draft, messages, dispatch, infos }) => {
    registerCreationAuthority();
    const shown = [];
    let responses = [
      { level: '1', movementType: 'infantry', weaponProficiency: 'sword', size: 'medium' },
      null
    ];
    foundry.applications.api.DialogV2 = { wait: async options => {
      shown.push({ content: options.content, buttons: options.buttons.map(button => button.action) });
      return responses.shift();
    } };
    assert.equal(await openCreation(actor), 'cancelled', 'closing a step reports the wizard as cancelled');
    assert.deepEqual(shown[0].buttons, ['next'], 'the first step has no Back button');
    assert.equal(actor.flags['heroes-of-lite'].creationDraft.step, 1);
    assert.equal(actor.system.money, 0);
    shown.length = 0;
    responses = [draft.stats, { strength: '2', intellect: '', action: 'back' }, draft.stats, draft.nonCombat,
      { skill0: 'skill.shove', skill1: 'skill.draw-back' }, {}];
    assert.equal(await openCreation(actor), 'requested', 'a player finish is sent to the GM, not cancelled');
    assert.deepEqual(shown[1].buttons, ['back', 'next'], 'Back sits beside Continue');
    assert.match(shown[2].content, /is-current">Combat points/, 'Back returns to the previous step');
    assert.match(shown[3].content, /name="strength"[^>]*value="2"/, 'Back keeps the entries without validating them');
    assert.match(shown[3].content, /name="intellect"[^>]*value="0"/, 'blank entries keep their previous value');
    assert.match(shown[4].content, /Movement bonus[\s\S]*Level 1 skill/, 'the movement and Level 1 skills appear together');
    assert.equal(actor.system.money, 0);
    assert.match(infos.at(-1), /sent to the active GM/);
    assert.equal(messages.length, 1);
    await dispatch(messages[0]);
    assert.match(messages[0].content, /completed/);
    assert.equal(actor.flags['heroes-of-lite'].creationComplete, true);
    assert.equal(actor.flags['heroes-of-lite'].creationDraft, null);
    assert.equal(actor.system.money, 1000);
  });
};

tests['Character creation is offered only for owned, uncreated empty characters'] = async () => {
  const { canStartCreation, registerCreationAutoOpen } = await import('../modules/creation.ts');
  await withCreationFixture(async ({ actor, items, gm, player }) => {
    actor.isOwner = true;
    assert.equal(canStartCreation(actor), true);

    let created;
    let preCreate;
    const listeners = new Map();
    let nextHook = 0;
    globalThis.Hooks = {
      on: (name, handler) => {
        if (name === 'createActor') created = handler;
        if (name === 'preCreateActor') preCreate = handler;
        const id = ++nextHook;
        listeners.set(id, { name, handler });
        return id;
      },
      off: (_name, id) => { listeners.delete(id); }
    };
    let closes = 0;
    const renderSheet = () => {
      for (const { name, handler } of [...listeners.values()]) {
        if (name === 'renderApplicationV2') handler({ document: actor, close() { closes++; } });
      }
    };
    let opened = 0;
    foundry.applications.api.DialogV2 = { wait: async () => { opened++; renderSheet(); return null; } };
    registerCreationAutoOpen();
    const options = { renderSheet: true };
    preCreate(actor, { type: 'unit', system: {} }, options, game.user.id);
    assert.equal(options.renderSheet, false, 'the new sheet waits so it cannot cover the wizard');
    for (const data of [{ type: 'unit', items: [{}] }, { type: 'mapObject' }]) {
      const kept = { renderSheet: true };
      preCreate(actor, data, kept, game.user.id);
      assert.equal(kept.renderSheet, true, 'other actors open their sheets normally');
    }
    let sheetRenders = 0;
    let deletions = 0;
    actor.sheet = { rendered: false, render() { sheetRenders++; } };
    actor.delete = async () => { deletions++; game.actors.delete(actor.id); };
    const settle = () => new Promise(resolve => setTimeout(resolve, 10));
    for (const user of [player, gm]) {
      game.user = user;
      game.actors = new Map([[actor.id, actor]]);
      created(actor, {}, user.id);
      await settle();
    }
    assert.equal(opened, 2, 'the wizard opens for the player or GM who creates a new unit');
    assert.equal(closes, 2, 'a sheet Foundry opens during the wizard is closed again');
    renderSheet();
    assert.equal(closes, 2, 'sheets open normally once the wizard has ended');
    assert.deepEqual([deletions, sheetRenders], [2, 0], 'closing the wizard early discards the unfinished unit');
    created(actor, {}, game.user.id);
    await settle();
    assert.deepEqual([deletions, sheetRenders], [2, 0], 'an already-removed unit is not deleted twice or shown');

    game.actors = new Map([[actor.id, actor]]);
    foundry.applications.api.DialogV2 = { wait: async () => { opened++; throw new Error('dialog failure'); } };
    created(actor, {}, game.user.id);
    await settle();
    assert.deepEqual([deletions, sheetRenders], [2, 1], 'an unexpected failure keeps the unit and shows its sheet');
    opened = 0;
    foundry.applications.api.DialogV2 = { wait: async () => { opened++; return null; } };
    created(actor, {}, 'someone-else');
    created({ ...actor, type: 'mapObject' }, {}, game.user.id);
    created({ ...actor, pack: 'world.units' }, {}, game.user.id);
    actor.system.money = 5;
    created(actor, {}, game.user.id);
    await settle();
    assert.equal(opened, 0, 'other users, non-units, compendium entries and filled characters do not open it');

    actor.system.money = 1;
    assert.equal(canStartCreation(actor), false);
    actor.system.money = 0;
    actor.system.skills = ['skill'];
    assert.equal(canStartCreation(actor), false);
    actor.system.skills = [];
    items.push({ id: 'item' });
    assert.equal(canStartCreation(actor), false);
    items.pop();
    actor.flags = { 'heroes-of-lite': { creationComplete: true } };
    assert.equal(canStartCreation(actor), false);
    actor.flags = {};
    actor.isOwner = false;
    assert.equal(canStartCreation(actor), false);
  });
};

tests['GM settings save character-specific permissions and preserve the authorized level'] = async () => {
  const { default: PermissionsApp, registerCreationPermissionsMenu } = await import('../modules/sheets/creationPermissionsApp.ts');
  await withCreationFixture(async ({ actor, gm, player }) => {
    game.user = gm;
    game.actors = [actor];
    game.actors.get = id => game.actors.find(entry => entry.id === id);
    let menu;
    game.settings.registerMenu = (_scope, _key, options) => { menu = options; };
    registerCreationPermissionsMenu();
    assert.equal(menu.restricted, true);
    assert.equal(menu.type, PermissionsApp);
    const app = new PermissionsApp();
    let context = await app._prepareContext();
    assert.equal(context.actors[0].id, actor.id);
    const fields = {
      personal: { checked: true }, higherLevel: { checked: true }, startingLevel: { value: '7' },
      purchases: { checked: true }, weapons: { checked: false }
    };
    app.element = { querySelector: selector => fields[/name="([^"]+)"/.exec(selector)[1]] };
    app.render = async () => app;
    await PermissionsApp._onSave.call(app);
    assert.deepEqual(actor.flags['heroes-of-lite'].creationPermissions,
      { personal: true, higherLevel: true, startingLevel: 7, purchases: true, weapons: false });
    actor.system.level = 12;
    context = await app._prepareContext();
    assert.equal(context.startingLevel, 7);
    const other = { ...actor, id: 'other', name: 'Other', flags: {}, system: { ...actor.system, level: 3 } };
    game.actors.push(other);
    app.actorId = other.id;
    context = await app._prepareContext();
    assert.equal(context.startingLevel, 3);
    assert.equal(context.permissions.personal, undefined);
    assert.equal(actor.flags['heroes-of-lite'].creationPermissions.startingLevel, 7);
    game.user = player;
    await assert.rejects(() => app._prepareContext(), /Only the GM/);
  });
};

tests['Higher-level creation reproduces legal growth at every cap boundary without granting extra non-combat points'] = async () => {
  const { validateCombatPoints, validateCreationPoints, combatPointBudget } = await import('../modules/creation.ts');
  const { STAT_FLOOR, statCapsForLevel } = await import('../modules/rules.ts');
  await withCreationFixture(async ({ draft }) => {
    const natural = { ...STAT_FLOOR };
    for (let level = 1; level <= 30; level++) {
      const caps = statCapsForLevel(level);
      let points = level === 1 ? 12 : 3;
      for (const key of Object.keys(natural)) {
        const amount = Math.min(points, (key === 'hp' ? caps.hp : caps.stat) - natural[key]);
        natural[key] += amount;
        points -= amount;
      }
      assert.equal(points, 0);
      assert.doesNotThrow(() => validateCreationPoints({ ...draft, level, stats: { ...natural } }));
    }
    for (const level of [2, 11, 16, 21, 26]) {
      const previous = statCapsForLevel(level - 1);
      const stats = { ...STAT_FLOOR, atk: previous.stat + 4 };
      let points = combatPointBudget(level) - (stats.atk - STAT_FLOOR.atk);
      let spare;
      for (const key of Object.keys(stats).filter(key => key !== 'atk')) {
        const cap = key === 'hp' ? previous.hp : previous.stat;
        const amount = Math.min(points, cap - stats[key]);
        stats[key] += amount;
        points -= amount;
        if (stats[key] < cap) spare = key;
      }
      assert.equal(points, 0);
      assert.throws(() => validateCombatPoints({ ...draft, level, stats }), /normal leveling/);
      stats.atk--;
      stats[spare]++;
      assert.doesNotThrow(() => validateCreationPoints({ ...draft, level, stats }));
      assert.throws(() => validateCreationPoints({ ...draft, level, stats,
        nonCombat: { ...draft.nonCombat, perception: 1 } }), /6 non-combat/);
    }
    assert.throws(() => validateCombatPoints({ ...draft, level: Infinity }), /valid starting level/);
  });
};

tests['Wizard, sheet drops, personal button and picker enforce the same single personal replacement slot'] = async () => {
  const { skillSlotError, personalSkillSlot } = await import('../modules/skills.ts');
  const { validateCreation } = await import('../modules/creation.ts');
  const { default: SkillPicker } = await import('../modules/sheets/skillPicker.ts');
  await withCreationFixture(async ({ actor, draft, catalog, items, warnings }) => {
    actor.flags = { 'heroes-of-lite': { creationPermissions: { personal: true, higherLevel: true, startingLevel: 5 } } };
    actor.system.level = 5;
    const perform = catalog.find(item => item.id === 'skill.perform');
    const shove = catalog.find(item => item.id === 'skill.shove');
    const other = catalog.find(item => item.id === 'skill.draw-back');
    const personal = { id: 'personal', name: 'Custom', type: 'skill', system: { typeGroup: 'personal', effect: 'Custom effect.' },
      flags: { 'heroes-of-lite': { personal: true } } };
    items.push(shove, other, perform, personal);
    assert.equal(personalSkillSlot([shove, other, perform]), 1, 'later Perform does not move the personal slot');
    assert.equal(skillSlotError(personal, 2, [shove, other, perform], 10) !== null, true);
    assert.equal(skillSlotError(personal, 2, [shove, perform], 1) !== null, true, 'Level 5 must be unlocked');
    assert.equal(skillSlotError(personal, 2, [shove, perform], 5), null);
    assert.equal(skillSlotError(personal, 1, [shove, other], 1), null);
    assert.match(skillSlotError(personal, 1, [shove, perform, personal], 5), /Only one/);
    assert.match(skillSlotError(other, 1, [shove, perform, personal], 5), /starting free-choice/);

    const higher = { ...draft, level: 5, stats: { ...draft.stats, hp: 30, atk: 10 },
      skills: ['skill.shove', 'skill.perform', 'personal.custom'], performStats: ['atk', 'spd', 'def', 'res'],
      personal: { name: 'Custom', effect: 'Custom effect.' } };
    assert.doesNotThrow(() => validateCreation(higher, actor, catalog));
    assert.throws(() => validateCreation({ ...higher, skills: ['skill.shove', 'skill.draw-back', 'personal.custom'] }, actor, catalog), /starting free-choice/);
    const sheet = Object.create(HolActorSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: actor });
    actor.system.skills = [shove.id, other.id];
    await sheet._addSkillToActor(personal, 2);
    assert.equal(actor.system.skills[2], undefined);
    assert.match(warnings.at(-1), /starting free-choice/);
    await sheet._addSkillToActor(personal, 1);
    assert.equal(actor.system.skills[1], personal.id);
    actor.system.skills = [shove.id, perform.id];
    const picker = new SkillPicker(sheet);
    picker.catalog = [personal];
    sheet.render = async () => sheet;
    picker.render = async () => picker;
    assert.equal((await picker._prepareContext()).skills.length, 1);
    personal.flags['heroes-of-lite'].sourceId = 'skill.custom';
    await SkillPicker.learn.call(picker, {}, { dataset: { skill: 'skill.custom' } });
    assert.equal(actor.system.skills[2], personal.id, 'picker uses the performer replacement slot');
    actor.system.skills = [shove.id, other.id, perform.id];
    actor.system.level = 10;
    assert.equal((await picker._prepareContext()).skills.length, 0, 'later Perform does not open a later personal slot');
    foundry.applications.api.DialogV2 = { prompt: async () => { throw new Error('Must not prompt for an invalid personal slot'); } };
    await HolActorSheet._onPersonalSkill.call(sheet);
    assert.match(warnings.at(-1), /must be empty/);
  });
};

tests['GM creation authority serializes distinct clients, rechecks current ownership and never inherits GM eligibility'] = async () => {
  const { registerCreationAuthority, requestCreation, finalizeCreation } = await import('../modules/creation.ts');
  await withCreationFixture(async ({ actor, draft, catalog, items, gm, player, secondPlayer, messages, dispatch }) => {
    registerCreationAuthority();
    await assert.rejects(() => finalizeCreation(actor, draft, catalog), /active GM/);
    assert.equal(await requestCreation(actor, draft), false);
    game.user = secondPlayer;
    assert.equal(await requestCreation(actor, draft), false);
    assert.equal(actor.system.money, 0);
    assert.deepEqual(messages[0].whisper, [gm.id, player.id]);
    await Promise.all([dispatch(messages[0], player.id), dispatch(messages[1], secondPlayer.id)]);
    assert.equal(actor.system.money, 1000);
    assert.equal(items.length, 4);
    assert.match(messages[0].content, /completed/);
    assert.match(messages[1].content, /already been completed/);
  });
  for (const scenario of ['ownership', 'personal', 'level', 'gm-only', 'malformed', 'spoofed-author']) {
    await withCreationFixture(async ({ actor, draft, catalog, owners, player, messages, dispatch }) => {
      registerCreationAuthority();
      actor.flags = { 'heroes-of-lite': { creationPermissions: { personal: true } } };
      await requestCreation(actor, draft);
      const request = messages[0].flags['heroes-of-lite'].creationRequest;
      if (scenario === 'ownership') owners.delete(player.id);
      if (scenario === 'personal') {
        request.draft.skills[1] = 'personal.custom';
        request.draft.personal = { name: 'Custom', effect: 'Effect' };
        actor.flags['heroes-of-lite'].creationPermissions.personal = false;
      }
      if (scenario === 'level') request.draft.level = 5;
      if (scenario === 'gm-only') {
        const gmSkill = { ...catalog.find(item => item.type === 'skill'), id: 'gm-only', name: 'GM Only',
          system: { prerequisite: ['gmOnly'] }, flags: { 'heroes-of-lite': { sourceId: 'skill.gm-only' } } };
        catalog.push(gmSkill);
        request.draft.skills[1] = 'skill.gm-only';
      }
      if (scenario === 'malformed') request.draft.stats = null;
      if (scenario === 'spoofed-author') request.userId = 'gm';
      await dispatch(messages[0], scenario === 'spoofed-author' ? 'unknown-user' : player.id);
      assert.match(messages[0].content, /failed/);
      assert.equal(actor.system.money, 0, scenario);
      assert.equal(actor.items.size, 0, scenario);
    });
  }
  await withCreationFixture(async ({ actor, draft }) => {
    game.users.activeGM = null;
    await assert.rejects(() => requestCreation(actor, draft), /active GM/);
  });
};

tests['Creation review previews canonical derived values, complete grants and escaped personal text without persisting'] = async () => {
  const { creationSummary, finalizeCreation } = await import('../modules/creation.ts');
  await withCreationFixture(async ({ actor, draft, catalog, gm }) => {
    const custom = { ...draft, movementType: 'armor', skills: ['skill.shove', 'personal.custom'],
      personal: { name: '<img src=x onerror=alert(1)>', effect: '<script>bad()</script>\nSecond line' } };
    const html = creationSummary(actor, custom, catalog);
    for (const text of ['Combat', 'Base', 'Effective', '12 combat points spent', 'Non-combat stats', 'Power', 'Critical avoid',
      'Con', 'Aid', 'Move', 'Traits', 'Skills', '1,000', 'Herb', 'Iron Sword', 'Finish Creation',
      '&lt;img', '&lt;script&gt;']) assert(html.includes(text), text);
    assert(!html.includes('<script>'));
    assert(html.includes('<dt>Con</dt><dd>4</dd>'));
    assert(html.includes('<dt>Move</dt><dd>4</dd>'));
    assert(html.includes('<dt>Power</dt><dd>14</dd>'));
    assert.equal(actor.system.money, 0);
    assert.equal(actor.items.size, 0);
    game.user = gm;
    await finalizeCreation(actor, custom, catalog);
    assert.equal(actor.system.movementType, 'armor');
    assert.equal(actor.system.stats.atk + actor.items.get(actor.system.inventory.equipped).system.might, 14);
  });
};

tests['Skill picker lists only eligible unknown skills and personal approval never unlocks GM-only skills'] = async () => {
  const { default: SkillPicker } = await import('../modules/sheets/skillPicker.ts');
  const { checkSkillEligibility } = await import('../modules/skills.ts');
  await withCreationFixture(async ({ actor, catalog }) => {
    const sheet = Object.create(HolActorSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: actor });
    const picker = new SkillPicker(sheet);
    picker.catalog = catalog.filter(item => item.type === 'skill');
    let context = await picker._prepareContext();
    assert(context.skills.some(item => item.id === 'skill.shove'));
    assert(!context.skills.some(item => item.id === 'skill.sol'));
    actor.system.movementType = 'flier';
    context = await picker._prepareContext();
    assert(!context.skills.some(item => item.id === 'skill.shove'));
    assert(context.skills.some(item => item.id === 'skill.canter'));
    const facts = { ...sheet._skillContext(), allowPersonal: true };
    assert.equal(checkSkillEligibility({ system: { prerequisite: ['gmApproval:personal'] } }, facts).ok, true);
    assert.equal(checkSkillEligibility({ system: { prerequisite: ['gmOnly'] } }, facts).ok, false);
    assert.equal(checkSkillEligibility({ system: { prerequisite: ['gmApproval'] } }, facts).ok, false);
  });
};

tests['Approved embedded personal skills can be assigned, but known or renamed copies cannot duplicate a skill'] = async () => {
  await withCreationFixture(async ({ actor, items, warnings }) => {
    actor.flags = { 'heroes-of-lite': { creationPermissions: { personal: true } } };
    const personal = { id: 'personal', name: 'Personal Skill', type: 'skill',
      system: { prerequisite: ['gmApproval:personal'] }, flags: { 'heroes-of-lite': { sourceId: 'skill.custom-personal' } } };
    items.push(personal);
    const sheet = Object.create(HolActorSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: actor });
    await sheet._addSkillToActor(personal, 1);
    assert.equal(actor.system.skills[1], 'personal');
    await sheet._addSkillToActor({ ...personal, name: 'Renamed copy' }, 0);
    assert.equal(actor.system.skills[0], undefined);
    assert.match(warnings.at(-1), /already known/);
  });
};

tests['Players cannot change optional permissions, reset grant receipts or directly rewrite Classic KO state'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  await withCreationFixture(async ({ actor }) => {
    for (const changes of [
      { 'flags.heroes-of-lite.creationPermissions.personal': true },
      { flags: { 'heroes-of-lite': { creationPermissions: { personal: true } } } },
      { 'flags.heroes-of-lite.knockout': null },
      { 'flags.heroes-of-lite.refineRewards': [] },
      { 'flags.-=heroes-of-lite': null },
      { flags: { 'heroes-of-lite': { commerceReceipts: [] } } }
    ]) assert.equal(await UnitActor.prototype._preUpdate.call(actor, changes, {}, game.user), false);
    actor.flags = { 'heroes-of-lite': { creationComplete: true } };
    assert.equal(await UnitActor.prototype._preUpdate.call(actor, { 'flags.heroes-of-lite.creationComplete': false }, {}, game.user), false);
  });
};

tests['Only GMs can manually change temporary and bonus stat source values'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  await withCreationFixture(async ({ actor, warnings, gm }) => {
    for (const changes of [{ 'system.temp.atk': 2 }, { 'system.bonuses.spd': 3 },
      { system: { temp: { def: 1 } } }, { 'system.-=bonuses': null }]) {
      assert.equal(await UnitActor.prototype._preUpdate.call(actor, changes, {}, game.user), false);
      assert.match(warnings.at(-1), /Only the GM/);
    }
    assert.equal(await UnitActor.prototype._preUpdate.call(actor, { 'system.temp.atk': 2 }, {}, gm), true);
  });
};

tests['Combat stat display separates automated totals from manual GM source values'] = async () => {
  const sheet = sheetFor({ temp: { atk: 3 }, bonuses: { atk: 4 } });
  sheet.document.toObject = () => ({ system: { temp: { atk: 1 }, bonuses: { atk: 2 } } });
  const context = await sheet._prepareContext({});
  const attack = context.combatStatRows.find(row => row.key === 'atk');
  assert.equal(attack.temp, 3);
  assert.equal(attack.bonus, 4);
  assert.equal(attack.manualTemp, 1);
  assert.equal(attack.manualBonus, 2);
};

tests['Temple blessings activate for the next encounter and expire only when that encounter ends'] = async () => {
  const { grantTempleBlessing, clearTempleBlessings } = await import('../modules/temple.ts');
  const { resetMapCharge } = await import('../modules/combat/actions.ts');
  const { registerTurnAutomation } = await import('../modules/automation/register.ts');
  await withCreationFixture(async ({ actor, gm, player }) => {
    game.user = gm;
    game.actors = [actor];
    actor.createEmbeddedDocuments = async (_type, data) => {
      const created = data.map((effect, index) => ({ ...structuredClone(effect), id: `temple-${actor.effects.length + index}` }));
      actor.effects.push(...created);
      return created;
    };
    actor.updateEmbeddedDocuments = async (_type, data) => {
      for (const update of data) {
        const effect = actor.effects.find(entry => entry.id === update._id);
        effect.disabled = update.disabled;
        effect.flags['heroes-of-lite'].buff.encounterId = update['flags.heroes-of-lite.buff.encounterId'];
      }
    };
    actor.deleteEmbeddedDocuments = async (_type, ids) => {
      for (const id of ids) actor.effects.splice(actor.effects.findIndex(effect => effect.id === id), 1);
    };
    await assert.rejects(grantTempleBlessing(actor, { atk: 4 }), /1 to 3/);
    await assert.rejects(grantTempleBlessing(actor, { atk: 1, def: 1, hp: 1 }), /one or two/);
    game.user = player;
    await assert.rejects(grantTempleBlessing(actor, { atk: 1 }), /active GM/);
    game.user = gm;
    await grantTempleBlessing(actor, { atk: 3, spd: 2 });
    assert.equal(actor.effects[0].disabled, true);
    assert.deepEqual(actor.effects[0].changes.map(change => [change.key, change.value]),
      [['system.temp.atk', 3], ['system.temp.spd', 2]]);
    const combat = { id: 'next-map', combatants: [{ actor }], flags: {},
      getFlag(scope, key) { return this.flags[scope]?.[key]; },
      async setFlag(scope, key, value) { (this.flags[scope] ??= {})[key] = value; } };
    await clearTempleBlessings(combat);
    assert.equal(actor.effects.length, 1, 'a pending blessing is not lost when an unstarted encounter ends');
    await resetMapCharge(combat);
    assert.equal(actor.effects[0].disabled, false);
    assert.equal(actor.effects[0].flags['heroes-of-lite'].buff.encounterId, 'next-map');
    await clearTempleBlessings({ ...combat, id: 'different-map' });
    assert.equal(actor.effects.length, 1);
    combat.combatants = [];
    const handlers = new Map();
    Hooks.on = (name, handler) => { handlers.set(name, handler); };
    registerTurnAutomation();
    await handlers.get('deleteCombat')(combat);
    assert.equal(actor.effects.length, 0, 'removing the character from the encounter does not retain the blessing');
  });
};

tests['Expiring a temple HP blessing clamps stored HP to the new maximum'] = async () => {
  const { clearTempleBlessings } = await import('../modules/temple.ts');
  await withCreationFixture(async ({ actor, gm }) => {
    game.user = gm;
    game.actors = [actor];
    actor.system.resources.hp.value = 18;
    actor.effects.push({ id: 'temple', disabled: false, changes: [{ key: 'system.temp.hp', mode: 2, value: 3 }],
      flags: { 'heroes-of-lite': { buff: { kind: 'temple', key: 'temple', encounterId: 'map' } } } });
    actor.deleteEmbeddedDocuments = async (_type, ids) => {
      for (const id of ids) actor.effects.splice(actor.effects.findIndex(effect => effect.id === id), 1);
    };
    const combat = { id: 'map', combatants: [], getFlag: () => undefined };
    await clearTempleBlessings(combat);
    assert.equal(actor.system.resources.hp.value, 15);
  });
};

tests['Actor document updates cannot change support selections or ranks during an encounter'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  await withCreationFixture(async ({ actor, warnings }) => {
    actor.system.activeSupport = 'partner';
    actor.system.supports = { partner: 'B' };
    const previous = game.combat;
    game.combat = { round: 1, combatants: [{ actor }], flags: {} };
    try {
      for (const user of [game.user, { id: 'gm', isGM: true }]) {
        for (const changes of [{ 'system.activeSupport': '' }, { system: { activeSupport: 'someone-else' } },
          { 'system.supports.partner': 'S' }, { system: { supports: { partner: 'A' } } }]) {
          assert.equal(await UnitActor.prototype._preUpdate.call(actor, changes, {}, user), false);
          assert.match(warnings.at(-1), /locked/);
        }
      }
    } finally { game.combat = previous; }
  });
};

tests['Classic Mode captures Injured before KO cleanup and expires unresolved KOs one full round later'] = async () => {
  const { knockoutUpdate, expireKnockouts } = await import('../modules/optionalRules.ts');
  await withCreationFixture(async ({ actor, settings }) => {
    assert.equal(knockoutUpdate(actor, 0), null);
    settings.set('classicMode', true);
    const combat = { id: 'classic', round: 2, combatant: { id: 'enemy' }, combatants: [] };
    game.combat = combat;
    let state = knockoutUpdate(actor, 0);
    assert.deepEqual(state, { encounter: 'classic', round: 2, phase: 'enemy', removed: '' });
    actor.effects.push({ id: 'injured', disabled: false, ...statusEffectData('injured') });
    assert.equal(knockoutUpdate(actor, 0).removed, 'permanent');
    settings.set('classicMapOnly', true);
    assert.equal(knockoutUpdate(actor, 0).removed, 'map');
    actor.effects.length = 0;
    actor.system.resources.hp.value = 0;
    await actor.setFlag('heroes-of-lite', 'knockout', state);
    combat.combatants.push({ actor, hidden: true });
    const previousChat = globalThis.ChatMessage;
    const messages = [];
    globalThis.ChatMessage = { create: async data => messages.push(data) };
    try {
      await expireKnockouts(combat, 'player', 3);
      assert.equal(actor.flags['heroes-of-lite'].knockout.removed, '');
      await expireKnockouts(combat, 'enemy', 2);
      assert.equal(actor.flags['heroes-of-lite'].knockout.removed, '');
      await expireKnockouts(combat, 'enemy', 3);
      assert.equal(actor.flags['heroes-of-lite'].knockout.removed, 'map');
      assert.deepEqual(messages[0].whisper, ['gm']);
      await expireKnockouts(combat, 'enemy', 4);
      assert.equal(messages.length, 1);
    } finally { globalThis.ChatMessage = previousChat; }
  });
};

tests['Divine Dice recomputes combat before applying HP and spends shared dice only once'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  await withTechniqueEncounter(async ({ attacker, defender, owner, hero, foe }) => {
    const previous = { settings: game.settings, dialog: foundry.applications.api.DialogV2 };
    const settings = new Map([['divineDice', true], ['divineState', { session: 1, recharged: 1, used: [] }]]);
    game.settings = { get: (_scope, key) => settings.get(key), set: async (_scope, key, value) => settings.set(key, value) };
    let prompts = 0;
    foundry.applications.api.DialogV2 = { prompt: async () => ++prompts === 1 ? { index: 0, value: 1 } : { value: 0 } };
    try {
      await resolveAuthoritativeCombat(attacker, defender, owner);
      assert.equal(foe.system.resources.hp.value, 94, 'first strike misses after replacement; follow-up still hits');
      assert.deepEqual(settings.get('divineState').used, [1]);
      assert.equal(hero.system.charge, 7);
    } finally { game.settings = previous.settings; foundry.applications.api.DialogV2 = previous.dialog; }
  });
};

tests['Stabilization validates every whole-action helper, doubles staff contribution and restores an unspent KO ally'] = async () => {
  const { stabilizeUnits } = await import('../modules/optionalRules.ts');
  await withCreationFixture(async ({ actor, gm }) => {
    game.user = gm;
    actor.system.resources.hp.value = 0;
    actor.createEmbeddedDocuments = async (type, entries) => {
      assert.equal(type, 'ActiveEffect');
      const created = entries.map((entry, index) => ({ ...entry, id: `effect${index}` }));
      actor.effects.push(...created);
      return created;
    };
    const helperActor = sheetFor({ weaponProficiency: 'staff' }).document;
    Object.assign(helperActor, { uuid: 'Actor.helper', testUserPermission: () => true });
    const scene = { id: 'stabilize', grid: { size: 100 }, tiles: [], tokens: [] };
    const target = { actor, id: 'target', document: { id: 'target', uuid: 'Scene.stabilize.Token.target', actor, parent: scene, x: 100, y: 0, width: 1, height: 1, flags: {} } };
    const helper = { actor: helperActor, id: 'helper', document: { id: 'helper', uuid: 'Scene.stabilize.Token.helper', actor: helperActor, parent: scene, x: 0, y: 0, width: 1, height: 1, flags: {} } };
    scene.tokens.push(target.document, helper.document);
    const helperEntry = { id: 'helper-entry', actor: helperActor, token: helper.document, flags: {},
      async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = value; } };
    const targetEntry = { id: 'target-entry', actor, token: target.document, flags: {} };
    game.combat = { id: 'stabilize', round: 1, flags: { 'heroes-of-lite': {
      phases: { types: ['Player', 'Enemy'], assignments: { 'helper-entry': 'Player', 'target-entry': 'Player' },
        index: 0, round: 1, activationRequired: true }
    } }, combatants: [helperEntry, targetEntry] };
    const previousChat = globalThis.ChatMessage;
    globalThis.ChatMessage = { create: async () => ({}) };
    try {
      helperEntry.flags['heroes-of-lite'] = { halfActions: { round: 1, type: 'Player', count: 1 } };
      await assert.rejects(() => stabilizeUnits([helper], target, gm), /whole action/);
      assert.equal(actor.system.resources.hp.value, 0);
      helperEntry.flags = {};
      await assert.rejects(() => stabilizeUnits([helper, helper], target, gm), /distinct/);
      await stabilizeUnits([helper], target, gm);
      assert.equal(actor.system.resources.hp.value, 1);
      assert.equal(actor.effects[0].flags['heroes-of-lite'].status.remaining, 2);
      assert.equal(helperEntry.flags['heroes-of-lite'].wholeAction.round, 1);
      assert.equal(targetEntry.flags['heroes-of-lite'], undefined, 'stabilized unit retains its unused turn');
    } finally { globalThis.ChatMessage = previousChat; }
  });
};

tests['GM-authorized starting purchases charge Gold atomically and reject disallowed or unaffordable purchases'] = async () => {
  const { buyStartingItem } = await import('../modules/sheets/startingShop.ts');
  await withCreationFixture(async ({ actor, catalog }) => {
    const previousRandom = foundry.utils.randomID;
    foundry.utils.randomID = () => 'purchase00000000';
    const herb = catalog.find(item => item.id === 'consumable.herb');
    actor.system.money = 1000;
    try {
      await assert.rejects(() => buyStartingItem(actor, herb), /authorized/);
      await actor.setFlag('heroes-of-lite', 'creationPermissions', { purchases: true });
      await buyStartingItem(actor, herb);
      assert.equal(actor.system.money, 1000 - herb.system.costG);
      assert.equal(actor.items.get(actor.system.inventory.items[0]).name, 'Herb');
      const weapon = catalog.find(item => item.id === 'weapon.sword.iron');
      await assert.rejects(() => buyStartingItem(actor, weapon), /authorized/);
      actor.system.money = 0;
      await assert.rejects(() => buyStartingItem(actor, herb), /Not enough Gold/);
      assert.equal(actor.items.size, 1);
    } finally { foundry.utils.randomID = previousRandom; }
  });
};

async function withCommerceFixture(run) {
  await withCreationFixture(async f => {
    const previous = { randomID: foundry.utils.randomID, canvas: globalThis.canvas };
    const seeds = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
    for (const seed of seeds) f.catalog.push({ id: seed.id, type: 'refine', name: seed.name,
      flags: { 'heroes-of-lite': { sourceId: seed.id } }, system: structuredClone(seed) });
    for (const item of f.catalog) {
      item.img = 'icons/svg/item-bag.svg';
      item.uuid = `Compendium.rules.Item.${item.id}`;
      if (item.type === 'weapon') item.system.refines = [{ id: '', name: '' }, { id: '', name: '' }];
      item.toObject = function() {
        return structuredClone({ name: this.name, type: this.type, img: this.img, system: this.system, flags: this.flags });
      };
    }
    game.packs.set('heroes-of-lite.hol-player-refines', {
      getDocuments: async () => f.catalog.filter(item => item.type === 'refine' && item.system.category !== 'gmOnly')
    });
    game.packs.set('heroes-of-lite.hol-gm-refines', {
      getDocuments: async () => f.catalog.filter(item => item.type === 'refine' && item.system.category === 'gmOnly')
    });
    game.items = [];
    game.actors = [f.actor];
    f.actor.items.filter = fn => f.items.filter(fn);
    game.users.contents = [f.player, f.secondPlayer, f.gm];
    f.player.active = true; f.secondPlayer.active = false;
    let serial = 0;
    foundry.utils.randomID = () => `commerce${String(++serial).padStart(8, '0')}`;
    globalThis.canvas = null;
    f.settings.set('commerce', { revision: 'stock-1', offers: [], refines: [] });
    game.settings.register = (_scope, key, options) => {
      if (!f.settings.has(key)) f.settings.set(key, structuredClone(options.default));
    };
    const update = f.actor.update;
    f.actor.update = async changes => {
      const { effects, ...rest } = changes;
      await update(rest);
      for (const data of effects ?? []) {
        const existing = f.actor.effects.find(effect => effect.id === data._id);
        if (existing) Object.assign(existing, structuredClone(data));
        else f.actor.effects.push({ ...structuredClone(data), id: data._id,
          toObject() { const { toObject, ...data } = this; return structuredClone(data); } });
      }
      return f.actor;
    };
    f.actor.createEmbeddedDocuments = async (_type, data) => {
      const ids = data.map(() => foundry.utils.randomID());
      await f.actor.update({ items: data.map((item, index) => ({ ...item, _id: ids[index] })) });
      return ids.map(id => f.actor.items.get(id));
    };
    Hooks.off = () => {};
    const { commerceItem } = await import('../modules/refinement.ts');
    const { defaultShopOffers } = await import('../modules/commerce.ts');
    const catalog = f.catalog.map(commerceItem);
    f.settings.get('commerce').offers = defaultShopOffers(catalog);
    const addWeapon = async (source = 'weapon.sword.iron') => {
      const id = foundry.utils.randomID();
      const item = f.catalog.find(item => item.id === source);
      await f.actor.update({ items: [{ ...item.toObject(), _id: id }],
        'system.inventory.weapons': [...f.actor.system.inventory.weapons, id] });
      return f.actor.items.get(id);
    };
    try { await run({ ...f, definitions: catalog, addWeapon }); }
    finally { foundry.utils.randomID = previous.randomID; globalThis.canvas = previous.canvas; }
  });
}

tests['Identical inventory drops create separate copies while re-dropping the same owned document never clones it'] = async () => {
  await withCommerceFixture(async f => {
    const sheet = Object.create(HolActorSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: f.actor });
    const sword = f.catalog.find(item => item.id === 'weapon.sword.iron');
    const herb = f.catalog.find(item => item.id === 'consumable.herb');
    await sheet._addWeaponToInventory(sword, 0);
    await sheet._addWeaponToInventory(sword, 1);
    await sheet._addItemToInventory(herb, 0);
    await sheet._addItemToInventory(herb, 1);
    assert.equal(f.actor.system.inventory.weapons.length, 2);
    assert.equal(f.actor.system.inventory.items.length, 2);
    assert.equal(new Set([...f.actor.system.inventory.weapons, ...f.actor.system.inventory.items]).size, 4);
    await sheet._addWeaponToInventory(f.actor.items.get(f.actor.system.inventory.weapons[0]), 0);
    await sheet._addItemToInventory(f.actor.items.get(f.actor.system.inventory.items[0]), 0);
    assert.equal(f.items.length, 4);
    assert.equal(sword.toObject().system.costG, 500);
  });
};

tests['Shop purchases enforce current stock, price and ownership, support duplicates, and serialize Gold across clients'] = async () => {
  const { resolveCommerce } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const stock = f.settings.get('commerce');
    const offer = stock.offers.find(offer => offer.id === 'weapon.sword.iron');
    const request = id => ({ id, kind: 'buy', actorUuid: f.actor.uuid, revision: stock.revision, offerId: offer.id, price: 500 });
    f.actor.system.money = 1000;
    await assert.rejects(resolveCommerce(request('closed'), f.player), /not for sale/);
    offer.enabled = true;
    await assert.rejects(resolveCommerce({ ...request('stale'), revision: 'old' }, f.player), /shop changed/);
    await assert.rejects(resolveCommerce({ ...request('forged'), price: 0 }, f.player), /price changed/);
    await assert.rejects(resolveCommerce(request('owner'), { id: 'stranger' }), /control/);
    await resolveCommerce(request('first'), f.player);
    await resolveCommerce(request('second'), f.secondPlayer);
    assert.equal(f.actor.system.money, 0);
    assert.equal(f.actor.system.inventory.weapons.length, 2);
    await resolveCommerce(request('first'), f.player);
    assert.equal(f.actor.system.inventory.weapons.length, 2, 'replayed receipt cannot duplicate delivery');
    f.actor.system.money = 500;
    const results = await Promise.allSettled([
      resolveCommerce(request('race1'), f.player), resolveCommerce(request('race2'), f.secondPlayer)
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /Not enough Gold/);
    assert.equal(f.actor.system.money, 0);
    assert.equal(f.actor.system.inventory.weapons.length, 3);
  });
};

tests['Blacksmith replacements price only new Attributes plus one fee, refresh equipped effects, and reject stale weapons'] = async () => {
  const { resolveCommerce, weaponState } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const stock = f.settings.get('commerce');
    for (const id of ['refine.enchantedspd', 'refine.enchantedluck', 'refine.silver', 'refine.steel']) {
      const item = f.definitions.find(item => item.id === id);
      stock.refines.push({ item, price: item.system.costG });
    }
    const sword = await f.addWeapon();
    f.actor.system.inventory.equipped = sword.id;
    f.actor.effects.push({ id: 'existing-status', _id: 'existing-status', disabled: false, changes: [],
      flags: { 'heroes-of-lite': { status: { key: 'injured' } } },
      toObject() { const { toObject, ...data } = this; return structuredClone(data); } });
    f.actor.system.money = 3000;
    const request = (id, refines, price) => ({ id, kind: 'forge', actorUuid: f.actor.uuid, revision: stock.revision,
      weaponId: sword.id, weaponState: weaponState(sword), refines, price });
    await resolveCommerce(request('forge1', ['refine.enchantedspd', 'refine.silver'], 1200), f.player);
    assert.equal(f.actor.system.money, 1800);
    assert.equal(sword.system.might, 10);
    assert.equal(sword.system.costG, 1500);
    assert.deepEqual(f.actor.effects.find(effect => effect.flags?.['heroes-of-lite']?.buff && !effect.disabled).changes,
      [{ key: 'system.bonuses.spd', mode: 2, value: 2 }]);
    const stale = request('stale', ['refine.enchantedluck', 'refine.silver'], 600);
    sword.name = 'Renamed';
    await assert.rejects(resolveCommerce(stale, f.player), /weapon changed/);
    await resolveCommerce(request('forge2', ['refine.enchantedluck', 'refine.silver'], 600), f.player);
    assert.equal(f.actor.system.money, 1200, 'replacement does not refund the old 400g Attribute');
    assert.equal(sword.system.might, 10, 'unchanged Silver is not added twice');
    assert.deepEqual(f.actor.effects.find(effect => effect.flags?.['heroes-of-lite']?.buff && !effect.disabled).changes,
      [{ key: 'system.bonuses.luck', mode: 2, value: 2 }]);
    assert.equal(f.actor.effects.find(effect => effect.id === 'existing-status').disabled, false);
    stock.refines = stock.refines.filter(offer => offer.item.id !== 'refine.steel');
    await assert.rejects(resolveCommerce(request('unlisted', ['refine.steel', 'refine.silver'], 400), f.player), /not offered/);
    f.actor.system.money = 0;
    await assert.rejects(resolveCommerce(request('poor', ['refine.enchantedspd', 'refine.silver'], 600), f.player), /Not enough Gold/);
  });
};

tests['Refinement enforces compatible slots, innate uniqueness, permanent Attributes and independent staff ranges'] = async () => {
  const { refineWeapon } = await import('../modules/refinement.ts');
  await withCommerceFixture(async f => {
    const base = id => f.definitions.find(item => item.id === id);
    const sword = base('weapon.sword.iron');
    assert.throws(() => refineWeapon(sword, ['refine.silver', 'refine.brave'], f.definitions), /one Advanced/);
    assert.throws(() => refineWeapon(sword, ['refine.brave', ''], f.definitions), /Slot 2/);
    assert.throws(() => refineWeapon(sword, ['refine.steel', 'refine.steel'], f.definitions), /twice/);
    assert.throws(() => refineWeapon(sword, ['refine.mend', ''], f.definitions), /weapon type/);
    assert.throws(() => refineWeapon(base('weapon.bow.iron'), ['refine.wingclipping', ''], f.definitions), /twice/);
    const close = refineWeapon(base('weapon.dagger.iron'), ['refine.close', 'refine.long'], f.definitions);
    assert.deepEqual(close.system.range, { min: 1, max: 1 });
    assert.throws(() => refineWeapon({ ...sword, system: close.system }, ['', 'refine.long'], f.definitions), /Permanent/);
    const redesigned = refineWeapon({ ...base('weapon.dagger.iron'), system: close.system },
      ['', 'refine.long'], f.definitions, { preservePermanent: false });
    assert.deepEqual(redesigned.system.range, { min: 1, max: 3 }, 'a new GM-designed variant recovers its base range');
    const staff = refineWeapon(base('weapon.staff.heal'), ['refine.rescue', 'refine.physic'], f.definitions);
    assert.deepEqual(staff.system.range, { min: 1, max: 7 }, 'staff ranges take the maximum, not the sum');
    assert.equal(staff.system.might, 5);
  });
};

tests['Commerce requests await authenticated GM completion and report rejected purchases without spending Gold'] = async () => {
  const { requestCommerce, registerCommerce } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    registerCommerce();
    const stock = f.settings.get('commerce');
    const offer = stock.offers.find(offer => offer.id === 'weapon.sword.iron');
    offer.enabled = true; f.actor.system.money = 500;
    const input = { kind: 'buy', revision: stock.revision, offerId: offer.id, price: 500 };
    const sending = requestCommerce(f.actor, input);
    const message = f.messages[0];
    let completed = false;
    sending.then(() => { completed = true; });
    const handlers = new Map();
    // Keep the registered hooks while capturing the actual Foundry update shape.
    const on = Hooks.on;
    Hooks.on = (name, handler) => { handlers.set(name, handler); on(name, handler); };
    registerCommerce();
    message.flags['heroes-of-lite'].commerceResult = {
      id: message.flags['heroes-of-lite'].commerceRequest.id, ok: true
    };
    handlers.get('updateChatMessage')(message, {}, {}, f.secondPlayer.id);
    await Promise.resolve();
    assert.equal(completed, false, 'a player cannot spoof successful GM completion');
    delete message.flags['heroes-of-lite'].commerceResult;
    const acknowledge = msg => {
      msg.update = async changes => {
        msg.content = changes.content;
        msg.flags['heroes-of-lite'].commerceResult = changes['flags.heroes-of-lite.commerceResult'];
        handlers.get('updateChatMessage')(msg, changes, {}, f.gm.id);
      };
    };
    acknowledge(message);
    assert.equal(f.actor.system.money, 500);
    await f.dispatch(message);
    await sending;
    assert.equal(f.actor.system.money, 0);
    assert.equal(f.actor.system.inventory.weapons.length, 1);
    game.user = f.player;
    const denied = requestCommerce(f.actor, input);
    const rejected = assert.rejects(denied, /Not enough Gold/);
    const second = f.messages.at(-1);
    acknowledge(second);
    await f.dispatch(second);
    await rejected;
    assert.equal(f.actor.system.inventory.weapons.length, 1);
    game.users.activeGM = null;
    await assert.rejects(requestCommerce(f.actor, input), /active GM/);
  });
};

tests['Shop and blacksmith access toggles work independently and are enforced by the GM'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  const { resolveCommerce, commerceOpen } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const stock = f.settings.get('commerce');
    const offer = stock.offers.find(entry => entry.id === 'weapon.sword.iron');
    offer.enabled = true;
    f.actor.system.money = 1000;
    const app = new CommerceApp('stock', f.definitions);
    await CommerceApp._onToggleAccess.call(app);
    const closed = f.settings.get('commerce');
    assert.equal(commerceOpen(closed, 'shop'), false);
    assert.equal(commerceOpen(closed, 'blacksmith'), true);
    const request = { id: 'closed', kind: 'buy', actorUuid: f.actor.uuid, revision: closed.revision,
      offerId: offer.id, price: offer.price };
    await assert.rejects(resolveCommerce(request, f.player), /closed to players/);
    await resolveCommerce({ ...request, id: 'gm-buy' }, f.gm);
    assert.equal(f.actor.system.money, 500);
    const forge = new CommerceApp('forge-stock', f.definitions);
    await CommerceApp._onToggleAccess.call(forge);
    assert.equal(commerceOpen(f.settings.get('commerce'), 'shop'), false);
    assert.equal(commerceOpen(f.settings.get('commerce'), 'blacksmith'), false);
    await CommerceApp._onToggleAccess.call(app);
    assert.equal(commerceOpen(f.settings.get('commerce'), 'shop'), true);
    assert.equal(commerceOpen(f.settings.get('commerce'), 'blacksmith'), false);
  });
};

tests['Owners can buy and refine offline only while the corresponding service is open'] = async () => {
  const { requestCommerce, weaponState } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const stock = f.settings.get('commerce');
    const offer = stock.offers.find(entry => entry.id === 'weapon.sword.iron');
    offer.enabled = true;
    stock.refines.push({ item: f.definitions.find(item => item.id === 'refine.enchantedspd'), price: 200 });
    f.actor.system.money = 1000;
    game.users.activeGM = null;
    const buy = { kind: 'buy', revision: stock.revision, offerId: offer.id, price: 500 };
    stock.shopOpen = false;
    await assert.rejects(requestCommerce(f.actor, buy), /closed to players/);
    stock.shopOpen = true;
    await requestCommerce(f.actor, buy);
    assert.equal(f.actor.system.money, 500);
    const sword = f.actor.items.get(f.actor.system.inventory.weapons[0]);
    f.actor.system.inventory.equipped = sword.id;
    game.packs.get('heroes-of-lite.hol-gm-refines').getDocuments = async () => { throw new Error('GM pack was enumerated'); };
    const forge = { kind: 'forge', revision: stock.revision, weaponId: sword.id, weaponState: weaponState(sword),
      refines: ['refine.enchantedspd', ''], price: 400 };
    stock.blacksmithOpen = false;
    await assert.rejects(requestCommerce(f.actor, forge), /closed to players/);
    stock.blacksmithOpen = true;
    await requestCommerce(f.actor, forge);
    assert.equal(f.actor.system.money, 100);
    assert.equal(sword.system.refines[0].id, 'refine.enchantedspd');
    assert.deepEqual(f.actor.effects[0].changes, [{ key: 'system.bonuses.spd', mode: 2, value: 2 }]);
    await assert.rejects(requestCommerce(f.actor, { ...forge, kind: 'reward', milestone: 7, price: 0 }), /active GM/);
  });
};

tests['Offline commerce receipt writes require the owner and no active GM'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  await withCreationFixture(async ({ actor, player, gm }) => {
    const receipt = { 'flags.heroes-of-lite.commerceReceipts': ['offline'] };
    assert.equal(await UnitActor.prototype._preUpdate.call(actor, receipt, { holOfflineCommerce: true }, player), false);
    game.users.activeGM = null;
    assert.equal(await UnitActor.prototype._preUpdate.call(actor, receipt, {}, player), false);
    assert.equal(await UnitActor.prototype._preUpdate.call(actor, receipt, { holOfflineCommerce: true }, player), true);
    assert.equal(await UnitActor.prototype._preUpdate.call(actor,
      { 'flags.heroes-of-lite.refineRewards': [7] }, { holOfflineCommerce: true }, player), false);
    game.users.activeGM = gm;
  });
};

tests['An offline refinement stops if a GM connects before it is committed'] = async () => {
  const { requestCommerce, weaponState } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    f.actor.system.money = 500;
    const stock = f.settings.get('commerce');
    stock.refines.push({ item: f.definitions.find(item => item.id === 'refine.steel'), price: 200 });
    const pack = game.packs.get('heroes-of-lite.hol-player-refines');
    const getDocuments = pack.getDocuments;
    pack.getDocuments = async () => { const items = await getDocuments(); game.users.activeGM = f.gm; return items; };
    game.users.activeGM = null;
    await assert.rejects(requestCommerce(f.actor, { kind: 'forge', revision: stock.revision,
      weaponId: sword.id, weaponState: weaponState(sword), refines: ['refine.steel', ''], price: 400 }), /GM connected/);
    assert.equal(f.actor.system.money, 500);
    assert.equal(sword.system.refines[0].id, '');
  });
};

tests['Support drops create reciprocal links through the GM without changing existing ranks or active choices'] = async () => {
  const { registerCommerce } = await import('../modules/commerce.ts');
  const { registerSupportTransactions, resolveSupportTransaction, addMutualSupport } = await import('../modules/supportTransactions.ts');
  await withCommerceFixture(async f => {
    const original = { updateDocuments: Actor.updateDocuments, fromUuid: globalThis.fromUuid,
      getDrag: foundry.applications.ux.TextEditor.implementation.getDragEventData };
    const partner = Object.create(Actor.prototype);
    Object.assign(partner, {
      id: 'partner', uuid: 'Actor.partner', name: 'Partner', type: 'unit', isOwner: false,
      system: { supports: {}, activeSupport: '' },
      testUserPermission: (user, level) => user.isGM || level === 'LIMITED'
    });
    f.actor.system.supports = {};
    f.actor.system.activeSupport = '';
    game.actors.push(partner);
    game.actors.get = id => game.actors.find(actor => actor.id === id);
    globalThis.fromUuid = async uuid => game.actors.find(actor => actor.uuid === uuid) ?? null;
    Actor.updateDocuments = async updates => {
      for (const update of updates) {
        const actor = game.actors.get(update._id);
        for (const [path, value] of Object.entries(update)) {
          if (path.startsWith('system.supports.')) actor.system.supports[path.slice('system.supports.'.length)] = value;
        }
      }
      return updates.map(update => game.actors.get(update._id));
    };
    foundry.applications.ux.TextEditor.implementation.getDragEventData = () => ({ type: 'Actor', uuid: partner.uuid });
    const handlers = new Map(), oldOn = Hooks.on;
    Hooks.on = (name, handler) => { handlers.set(name, handler); oldOn(name, handler); };
    try {
      registerCommerce();
      registerSupportTransactions();
      const sheet = Object.create(HolActorSheet.prototype);
      Object.defineProperty(sheet, 'document', { value: f.actor });
      const drop = sheet._onDrop({ currentTarget: { dataset: {}, classList: { contains: name => name === 'support-drop-zone' } } });
      await Promise.resolve();
      const message = f.messages.at(-1);
      assert.equal(message.flags['heroes-of-lite'].supportRequest.partnerUuid, partner.uuid);
      message.update = async changes => {
        message.flags['heroes-of-lite'].commerceResult = changes['flags.heroes-of-lite.commerceResult'];
        handlers.get('updateChatMessage')(message, changes, {}, f.gm.id);
      };
      await f.dispatch(message);
      await drop;
      assert.equal(f.actor.system.supports.partner, 'C');
      assert.equal(partner.system.supports.creation, 'C');
      assert.equal(f.actor.system.activeSupport, '');
      assert.equal(partner.system.activeSupport, '');

      f.actor.system.supports.partner = 'B';
      delete partner.system.supports.creation;
      await resolveSupportTransaction({ id: 'repair', kind: 'support', actorUuid: f.actor.uuid, partnerUuid: partner.uuid }, f.player);
      assert.equal(partner.system.supports.creation, 'B');
      partner.system.supports.creation = 'A';
      await assert.rejects(resolveSupportTransaction({ id: 'conflict', kind: 'support',
        actorUuid: f.actor.uuid, partnerUuid: partner.uuid }, f.player), /different support ranks/);
      assert.equal(f.actor.system.supports.partner, 'B');
      assert.equal(partner.system.supports.creation, 'A');

      delete partner.system.supports.creation;
      game.combat = { round: 1, combatants: [{ actor: partner }], flags: {} };
      await assert.rejects(resolveSupportTransaction({ id: 'locked', kind: 'support',
        actorUuid: f.actor.uuid, partnerUuid: partner.uuid }, f.player), /locked/);
      assert.equal(partner.system.supports.creation, undefined);
      game.combat = null;
      await assert.rejects(resolveSupportTransaction({ id: 'self', kind: 'support',
        actorUuid: f.actor.uuid, partnerUuid: f.actor.uuid }, f.player), /cannot support itself/);
      const stranger = { id: 'stranger', isGM: false };
      await assert.rejects(resolveSupportTransaction({ id: 'forged', kind: 'support',
        actorUuid: f.actor.uuid, partnerUuid: partner.uuid }, stranger), /you control/);
      game.user = f.player;
      game.users.activeGM = null;
      await assert.rejects(addMutualSupport(f.actor, partner), /active GM/);
      partner.isOwner = true;
      await addMutualSupport(f.actor, partner);
      assert.equal(partner.system.supports.creation, 'B');
    } finally {
      Actor.updateDocuments = original.updateDocuments;
      globalThis.fromUuid = original.fromUuid;
      foundry.applications.ux.TextEditor.implementation.getDragEventData = original.getDrag;
    }
  });
};

tests['Player catalogs never enumerate GM packs and reward prompts target one active owner at earned levels'] = async () => {
  const { playerCommerceCatalog } = await import('../modules/commerce.ts');
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  const { default: RefineRewardApp, registerRefineRewardPrompts } = await import('../modules/sheets/refineRewardApp.ts');
  const { registerSceneControls } = await import('../modules/automation/register.ts');
  await withCommerceFixture(async f => {
    game.packs.get('heroes-of-lite.hol-gm-refines').getDocuments = async () => { throw new Error('GM pack was enumerated'); };
    const catalog = await playerCommerceCatalog(f.actor);
    assert(!catalog.some(item => item.system.category === 'gmOnly'));
    const handlers = new Map(), calls = [];
    Hooks.on = (name, handler) => { handlers.set(name, handler); return handlers.size; };
    const open = CommerceApp.open, rewardOpen = RefineRewardApp.open, previousDocument = globalThis.document;
    CommerceApp.open = async (...args) => { calls.push(args); };
    RefineRewardApp.open = async (...args) => { calls.push(args); };
    try {
      registerSceneControls();
      const controls = { tokens: { tools: {} } };
      handlers.get('getSceneControlButtons')(controls);
      assert.equal(controls.tokens.tools.holShop, undefined);
      assert.equal(controls.tokens.tools.holBlacksmith, undefined);
      const elements = [];
      globalThis.document = { createElement: tag => {
        const node = { tag, children: [], append(child) { this.children.push(child); },
          setAttribute() {}, addEventListener(_name, listener) { this.click = listener; }, remove() {} };
        if (tag === 'select') Object.defineProperty(node, 'value', {
          get: () => node.children.find(option => option.selected)?.value ?? node.children[0]?.value ?? ''
        });
        elements.push(node);
        return node;
      } };
      game.actors.get = id => game.actors.find(actor => actor.id === id);
      let services;
      handlers.get('renderItemDirectory')({}, { querySelector: () => null, append: node => { services = node; } });
      assert(services);
      const shopButton = elements.find(node => node.innerHTML?.includes('fa-store'));
      const forgeButton = elements.find(node => node.innerHTML?.includes('fa-hammer'));
      assert(shopButton && forgeButton);
      shopButton.click();
      await Promise.resolve();
      assert.equal(calls.pop()[0], 'shop');
      forgeButton.click();
      await Promise.resolve();
      assert.equal(calls.pop()[0], 'blacksmith');
      registerRefineRewardPrompts();
      f.actor.system.level = 6;
      handlers.get('updateActor')(f.actor, { 'system.level': 6 });
      assert.equal(calls.length, 0);
      f.actor.system.level = 7;
      handlers.get('updateActor')(f.actor, { system: { level: 7 } });
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], f.actor);
      f.actor.flags['heroes-of-lite'] = { refineRewards: [7] };
      handlers.get('updateActor')(f.actor, { 'system.level': 7 });
      assert.equal(calls.length, 1, 'a claimed reward must not pop up again');
    } finally { CommerceApp.open = open; RefineRewardApp.open = rewardOpen; globalThis.document = previousDocument; }
  });
};

tests['Shop categories filter Siege by selected emplacement and All includes only visible stock'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  await withCommerceFixture(async f => {
    const swordSource = f.catalog.find(item => item.type === 'weapon' && item.system.weaponGroup === 'sword');
    const sword = { id: swordSource.id, type: swordSource.type, name: swordSource.name,
      system: structuredClone(swordSource.system) };
    const siege = { ...sword, id: 'siege-test', name: 'Ballista',
      system: { ...sword.system, weaponGroup: 'siege' } };
    const settings = f.settings.get('commerce');
    settings.offers = [sword, siege].map(item => ({ id: item.id, item, enabled: true, price: 100 }));
    const app = new CommerceApp('stock', f.catalog, f.actor);
    app.tab = 'all';
    game.user = f.gm;
    let context = await app._prepareContext();
    assert.equal(context.tabs.at(-1).id, 'all');
    assert(!context.tabs.some(tab => tab.id === 'siege'));
    assert.deepEqual(context.offers.map(offer => offer.id), [sword.id]);
    globalThis.canvas = { tokens: { controlled: [{ actor: { type: 'mapObject', system: { kind: 'siege' } } }] } };
    context = await app._prepareContext();
    assert(context.tabs.some(tab => tab.id === 'siege'));
    assert.equal(context.offers.length, 2);
    app.tab = 'siege';
    context = await app._prepareContext();
    assert.deepEqual(context.offers.map(offer => offer.id), [siege.id]);
    app.mode = 'forge-stock';
    context = await app._prepareContext();
    assert(context.tabs.some(tab => tab.id === 'siege'));
    app.mode = 'shop';
    context = await app._prepareContext();
    assert(!context.tabs.some(tab => tab.id === 'siege'));
    assert.deepEqual(context.offers.map(offer => offer.id), [sword.id]);
    app.render = async () => app;
    CommerceApp._onCategory.call(app, {}, { dataset: { category: 'all' } });
    assert.equal(app.tab, 'all');
  });
};

tests['GM shop designer edits in place, creates separate variants and keeps deleted defaults deleted'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const stock = f.settings.get('commerce');
    const original = stock.offers.find(offer => offer.id === 'example.weapon.sword.iron.3');
    assert(original);
    original.enabled = true;
    const app = new CommerceApp('customize', f.definitions);
    app.customOffer = structuredClone(original);
    app.customBase = structuredClone(original.item);
    app.customName = 'Updated sword';
    app.customPrice = 650;
    app.draft = ['refine.steel', ''];
    app.close = async () => {};
    const count = stock.offers.length;
    await CommerceApp._onSaveEdit.call(app);
    let settings = f.settings.get('commerce');
    assert.equal(settings.offers.length, count);
    let updated = settings.offers.find(offer => offer.id === original.id);
    assert.equal(updated.item.name, 'Updated sword');
    assert.equal(updated.item.system.refines[0].id, 'refine.steel');
    assert.equal(updated.price, 650);
    assert.equal(updated.enabled, true);

    app.customOffer = structuredClone(updated);
    app.customBase = structuredClone(updated.item);
    app.customName = 'Another sword';
    app.draft = ['refine.furflaying', ''];
    await CommerceApp._onForge.call(app);
    settings = f.settings.get('commerce');
    assert.equal(settings.offers.length, count + 1);
    assert.equal(settings.offers.find(offer => offer.id === original.id).item.name, 'Updated sword');
    assert(settings.offers.some(offer => offer.item.name === 'Another sword' && !offer.enabled));

    const previousDialog = foundry.applications.api.DialogV2;
    foundry.applications.api.DialogV2 = { confirm: async () => true };
    try {
      const manager = new CommerceApp('stock', f.definitions);
      await CommerceApp._onDeleteOffer.call(manager, {}, { dataset: { offer: original.id } });
      settings = f.settings.get('commerce');
      assert(!settings.offers.some(offer => offer.id === original.id));
      assert(settings.deletedOfferIds.includes(original.id));
      await CommerceApp.open('shop');
      assert(!f.settings.get('commerce').offers.some(offer => offer.id === original.id));
    } finally { foundry.applications.api.DialogV2 = previousDialog; }
  });
};

tests['Base shop weapons cannot be edited or deleted but remain available as variant sources'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const base = f.settings.get('commerce').offers.find(offer => offer.id === 'weapon.sword.iron');
    const original = structuredClone(base);
    const manager = new CommerceApp('stock', f.definitions);
    const designer = new CommerceApp('customize', f.definitions);
    designer.customBase = structuredClone(base.item);
    designer.customOffer = structuredClone(base);
    designer.customName = 'Changed base';
    const oldUI = globalThis.ui, oldError = console.error;
    const errors = [];
    globalThis.ui = { notifications: { error: message => errors.push(message) } };
    console.error = () => {};
    try {
      await CommerceApp.DEFAULT_OPTIONS.actions.edit.call(manager, {}, { dataset: { offer: base.id, action: 'edit' } });
      await CommerceApp.DEFAULT_OPTIONS.actions.deleteOffer.call(manager, {}, { dataset: { offer: base.id } });
      await CommerceApp.DEFAULT_OPTIONS.actions.saveEdit.call(designer);
      assert.deepEqual(f.settings.get('commerce').offers.find(offer => offer.id === base.id), original);
      assert.deepEqual(errors, ['Base weapon listings cannot be edited.', 'Base weapon listings cannot be deleted.',
        'Base weapon listings cannot be edited.']);
      designer.close = async () => {};
      await CommerceApp.DEFAULT_OPTIONS.actions.forge.call(designer);
      assert.deepEqual(f.settings.get('commerce').offers.find(offer => offer.id === base.id), original);
      assert(f.settings.get('commerce').offers.some(offer => offer.item.name === 'Changed base' && offer.id !== base.id));
    } finally { globalThis.ui = oldUI; console.error = oldError; }
  });
};

tests['Level-up refinements enforce 7/17/27 awards and the limited 500g new-weapon option, without replaying rewards'] = async () => {
  const { resolveCommerce, weaponState, pendingRefineRewards } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const sword = await f.addWeapon();
    f.actor.system.level = 7; f.actor.system.money = 500;
    const request = (id, milestone, refines, extra = {}) => ({ id, kind: 'reward', actorUuid: f.actor.uuid, revision: '',
      weaponId: sword.id, weaponState: weaponState(sword), refines, milestone, price: 0, ...extra });
    await assert.rejects(resolveCommerce(request('early', 17, ['refine.steel', '']), f.player), /unavailable/);
    await assert.rejects(resolveCommerce(request('advanced7', 7, ['', 'refine.brave']), f.player), /Basic|Slot 1/);
    await assert.rejects(resolveCommerce(request('second7', 7, ['', 'refine.steel']), f.player), /Slot 1/);
    await resolveCommerce(request('reward7', 7, ['refine.steel', '']), f.player);
    assert.equal(f.actor.system.money, 500);
    assert.equal(sword.system.might, 9);
    assert.equal(sword.name, 'Steel Sword');
    assert.deepEqual(f.actor.flags['heroes-of-lite'].refineRewards, [7]);
    await assert.rejects(resolveCommerce(request('reclaim7', 7, ['refine.steel', 'refine.silver']), f.player), /already claimed/);
    f.actor.system.level = 17;
    await resolveCommerce(request('reward17', 17, ['refine.steel', 'refine.brave']), f.player);
    assert.equal(sword.name, 'Steel Brave Sword');
    assert.equal(f.actor.system.money, 500);
    assert.deepEqual(pendingRefineRewards(f.actor), []);
    f.actor.system.level = 27;
    const buyNew = { ...request('reward27', 27, ['refine.furflaying', '']), weaponId: undefined, weaponState: undefined,
      baseId: 'weapon.bow.iron', price: 500 };
    await assert.rejects(resolveCommerce({ ...buyNew, id: 'new-slot-2', refines: ['', 'refine.furflaying'] }, f.player), /second weapon/);
    await resolveCommerce(buyNew, f.player);
    assert.equal(f.actor.system.inventory.weapons.length, 2);
    assert.equal(f.actor.system.money, 0);
    const bow = f.actor.items.get(f.actor.system.inventory.weapons[1]);
    assert.deepEqual(bow.system.innateAttributes, ['refine.wingclipping']);
    assert.equal(bow.system.refines[0].name, 'Furflaying');
    assert.equal(bow.name, 'Furflaying Bow');
    await assert.rejects(resolveCommerce({ ...buyNew, id: 'again' }, f.player), /already claimed/);
    f.actor.flags['heroes-of-lite'].refineRewards = [];
    await assert.rejects(resolveCommerce({ ...buyNew, id: 'two-weapons' }, f.player), /second weapon/);
    const blank = await f.addWeapon();
    await assert.rejects(resolveCommerce({ ...request('advanced17', 17, ['', 'refine.brave']),
      weaponId: blank.id, weaponState: weaponState(blank) }, f.player), /Basic/);
  });
};

tests['Blacksmith purchases wait for completion and honor the refine-another-weapon Yes/No decision'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const sword = await f.addWeapon();
    f.actor.system.money = 2000;
    const stock = f.settings.get('commerce');
    for (const id of ['refine.steel', 'refine.furflaying']) {
      const item = f.definitions.find(item => item.id === id);
      stock.refines.push({ item, price: item.system.costG });
    }
    const app = new CommerceApp('forge', f.definitions, f.actor);
    app.draft = ['refine.steel', ''];
    let closed = 0, prompts = 0, again = true;
    app.close = async () => { closed++; };
    foundry.applications.api.DialogV2 = { confirm: async options => {
      assert.equal(sword.system.refines[0].id, prompts === 0 ? 'refine.steel' : 'refine.furflaying');
      assert.match(options.content, /Do you need to refine another weapon/);
      prompts++; return again;
    } };
    await app._prepareContext();
    await CommerceApp._onForge.call(app);
    assert.equal(f.actor.system.money, 1600);
    assert.equal(sword.name, 'Steel Sword');
    assert.equal(closed, 0);
    assert.deepEqual(app.draft, ['refine.steel', ''], 'successful purchase resets to the saved weapon');
    app.draft = ['refine.furflaying', '']; again = false;
    await app._prepareContext();
    await CommerceApp._onForge.call(app);
    assert.equal(f.actor.system.money, 1000);
    assert.equal(sword.system.might, 6);
    assert.equal(closed, 1);
    assert.equal(prompts, 2);
  });
};

tests['Blacksmith resets draft refinements on weapon changes and exposes only viable offers'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon(), bow = await f.addWeapon('weapon.bow.iron');
    const stock = f.settings.get('commerce');
    for (const id of ['refine.steel', 'refine.brave', 'refine.furflaying']) {
      const item = f.definitions.find(item => item.id === id);
      stock.refines.push({ item, price: item.system.costG });
    }
    const app = new CommerceApp('forge', f.definitions, f.actor);
    app.draft = ['refine.steel', 'refine.brave'];
    app.selectWeapon(bow.id);
    assert.deepEqual(app.draft, ['', ''], 'weapon changes clear pending purchases');
    let context = await app._prepareContext();
    assert.equal(context.slots[0].options.some(option => option.id === 'refine.brave'), false);
    assert.equal(context.slots[0].options.some(option => option.id === 'refine.furflaying'), true);
    assert.equal(context.slots[0].options.some(option => option.id === 'refine.cheap'), false);
  });
};

tests['Separate level-up rewards offer compatible rules Attributes for free regardless of blacksmith stock'] = async () => {
  const { default: RefineRewardApp } = await import('../modules/sheets/refineRewardApp.ts');
  const { rewardCatalog } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const sword = await f.addWeapon();
    f.actor.system.level = 7;
    f.actor.system.money = 0;
    f.settings.get('commerce').refines = [];
    const { catalog, eligible } = await rewardCatalog(f.actor);
    const app = new RefineRewardApp(f.actor, catalog, eligible);
    let context = await app._prepareContext();
    assert.equal(context.milestones[0].level, 7);
    assert.equal(context.weapons[0].id, sword.id);
    assert.equal(context.weapons.some(option => option.id.startsWith('weapon.')), false);
    const swordBasics = eligible.filter(item => item.type === 'refine' && item.system.category === 'basic'
      && (!item.system.appliesToWeaponGroups?.length || item.system.appliesToWeaponGroups.includes('sword')))
      .map(item => item.id).sort();
    assert.deepEqual(context.slots[0].options.map(option => option.id).sort(), swordBasics, 'every compatible Basic must be offered');
    assert.equal(context.slots[1].options.length, 0);
    for (const id of ['refine.steel', 'refine.furflaying']) {
      assert.ok(context.slots[0].options.some(option => option.id === id), `${id} must not require blacksmith stock`);
    }
    assert.equal(context.slots[0].options.some(option => option.id === 'refine.brave'), false);
    f.settings.get('commerce').refines = [{ item: f.definitions.find(item => item.id === 'refine.brave'), price: 9999 }];
    context = await app._prepareContext();
    assert.ok(context.slots[0].options.some(option => option.id === 'refine.steel'));
    app.selectRefine(0, 'refine.steel');
    context = await app._prepareContext();
    assert.equal(context.price, 0);
    assert.equal(context.canClaim, true);
    let closed = false;
    app.close = async () => { closed = true; };
    const previousUI = globalThis.ui;
    globalThis.ui = { notifications: { info() {}, error: message => { throw new Error(message); } } };
    try { await RefineRewardApp._onClaim.call(app); }
    finally { globalThis.ui = previousUI; }
    assert.equal(f.actor.system.money, 0);
    assert.equal(sword.system.refines[0].id, 'refine.steel');
    assert.deepEqual(f.actor.flags['heroes-of-lite'].refineRewards, [7]);
    assert.equal(closed, true);
  });
};

tests['Level-up reward choices respect milestone rules and the level 27 weapon exception'] = async () => {
  const { default: RefineRewardApp } = await import('../modules/sheets/refineRewardApp.ts');
  const { rewardCatalog } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    f.actor.system.level = 17;
    const { catalog, eligible } = await rewardCatalog(f.actor);
    const app = new RefineRewardApp(f.actor, catalog, eligible);
    app.milestone = 17;
    let context = await app._prepareContext();
    assert.equal(context.slots[1].options.some(option => option.id === 'refine.brave'), false);
    assert.ok(context.slots[0].options.some(option => option.id === 'refine.steel'));
    assert.ok(context.slots[1].options.some(option => option.id === 'refine.steel'));
    app.selectRefine(1, 'refine.steel');
    assert.equal((await app._prepareContext()).slots[1].options.find(option => option.id === 'refine.steel').selected, true);
    sword.system.refines[0] = { id: 'refine.steel', name: 'Steel' };
    app.milestone = 7;
    context = await app._prepareContext();
    assert.ok(context.slots[1].options.some(option => option.id === 'refine.furflaying'));
    assert.equal(context.slots[1].options.some(option => option.id === 'refine.brave'), false);
    app.milestone = 17;
    context = await app._prepareContext();
    assert.equal(context.slots[0].existing.id, 'refine.steel');
    assert.ok(context.slots[1].options.some(option => option.id === 'refine.brave'));
    sword.system.refines[0] = { id: 'refine.hexed', name: 'Hexed' };
    sword.flags['heroes-of-lite'].refineDefinitions = [f.definitions.find(item => item.id === 'refine.hexed')];
    const withGMRefine = await rewardCatalog(f.actor);
    app.catalog = withGMRefine.catalog;
    context = await app._prepareContext();
    assert.equal(context.slots[1].options.some(option => option.id === 'refine.brave'), false);
    f.actor.system.level = 27;
    app.milestone = 27;
    sword.system.refines[0] = { id: '', name: '' };
    context = await app._prepareContext();
    assert.ok(context.slots[1].options.some(option => option.id === 'refine.brave'), 'level 27 permits Advanced on a blank owned weapon');
    app.weaponId = 'weapon.bow.iron';
    context = await app._prepareContext();
    assert.ok(context.weapons.some(option => option.id === 'weapon.bow.iron'));
    assert.equal(context.slots[1].options.length, 0);
    assert.equal(context.slots[0].options.some(option => option.id === 'refine.brave'), false);
    app.selectRefine(0, 'refine.furflaying');
    f.actor.system.money = 500;
    context = await app._prepareContext();
    assert.equal(context.price, 500);
    assert.equal(context.canClaim, true);
    await f.addWeapon('weapon.bow.iron');
    context = await app._prepareContext();
    assert.equal(context.weapons.some(option => option.id === 'weapon.bow.iron'), false);
    assert.equal(context.canClaim, false);
  });
};

tests['Blacksmith excludes GM-only Attributes even in legacy stock, without removing existing ones'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  const { resolveCommerce, weaponState, playerCommerceCatalog } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    const stock = f.settings.get('commerce');
    const cheap = f.definitions.find(item => item.id === 'refine.cheap');
    const steel = f.definitions.find(item => item.id === 'refine.steel');
    stock.refines.push({ item: cheap, price: -200 }, { item: steel, price: 200 });
    const manager = new CommerceApp('forge-stock', f.definitions);
    manager.tab = 'all';
    assert.equal((await manager._prepareContext()).refines.some(item => item.id === cheap.id), false);
    assert.equal((await playerCommerceCatalog(f.actor)).some(item => item.id === cheap.id), false);
    const app = new CommerceApp('forge', f.definitions, f.actor);
    let context = await app._prepareContext();
    assert.equal(context.slots.some(slot => slot.options.some(option => option.id === cheap.id)), false);
    app.draft = [cheap.id, ''];
    assert.throws(() => app.quote(stock), /GM-only/);
    game.user = f.gm;
    await assert.rejects(resolveCommerce({ id: 'legacy-gm-refine', kind: 'forge', actorUuid: f.actor.uuid,
      revision: stock.revision, weaponId: sword.id, weaponState: weaponState(sword),
      refines: [cheap.id, ''], price: 0 }, f.player), /GM-only/);
    sword.system.refines[0] = { id: cheap.id, name: cheap.name };
    app.selectWeapon(sword.id);
    context = await app._prepareContext();
    assert.equal(context.slots[0].options.find(option => option.id === cheap.id).disabled, true);
    assert.equal(context.slots[1].options.some(option => option.id === cheap.id), false);
    app.draft[1] = steel.id;
    assert.equal(app.quote(stock).price, 400);
  });
};

tests['Reward drops use the public catalog and only allow one eligible slot'] = async () => {
  const { default: RefineRewardApp } = await import('../modules/sheets/refineRewardApp.ts');
  const { rewardCatalog } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    f.actor.system.level = 17;
    const { catalog, eligible } = await rewardCatalog(f.actor);
    const app = new RefineRewardApp(f.actor, catalog, eligible);
    app.milestone = 17;
    app.render = async () => app;
    const previousItem = globalThis.Item;
    const previousDrag = foundry.applications.ux.TextEditor.implementation.getDragEventData;
    let dropped = f.catalog.find(item => item.id === 'refine.steel');
    foundry.applications.ux.TextEditor.implementation.getDragEventData = () => ({ type: 'Item' });
    globalThis.Item = { implementation: { fromDropData: async () => dropped } };
    const event = index => ({ preventDefault() {}, stopPropagation() {},
      currentTarget: { dataset: { rewardSlot: String(index) }, classList: { remove() {} } } });
    try {
      await app.dropRefine(event(1));
      assert.equal(app.selectedSlot, 1);
      await app.dropRefine(event(0));
      const context = await app._prepareContext();
      assert.equal(context.slots[0].options.find(option => option.id === 'refine.steel').selected, true);
      assert.equal(context.slots[1].options.find(option => option.id === 'refine.steel').selected, false);
      dropped = f.catalog.find(item => item.id === 'refine.cheap');
      await assert.rejects(app.dropRefine(event(1)), /not available/);
      sword.system.refines[0] = { id: 'refine.steel', name: 'Steel' };
      dropped = f.catalog.find(item => item.id === 'refine.brave');
      await assert.rejects(app.dropRefine(event(0)), /not eligible/);
      await app.dropRefine(event(1));
      assert.equal(app.refineId, 'refine.brave');
    } finally {
      globalThis.Item = previousItem;
      foundry.applications.ux.TextEditor.implementation.getDragEventData = previousDrag;
    }
  });
};

tests['Reward and blacksmith choices serialize owned weapon models before planning'] = async () => {
  const { default: CommerceApp } = await import('../modules/sheets/commerceApp.ts');
  const { default: RefineRewardApp } = await import('../modules/sheets/refineRewardApp.ts');
  const { rewardCatalog } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    f.actor.system.level = 7;
    const { catalog, eligible } = await rewardCatalog(f.actor);
    const previousClone = foundry.utils.deepClone;
    foundry.utils.deepClone = value => {
      if (value === sword.system) throw new Error('Cannot clone a live data model');
      return previousClone(value);
    };
    try {
      const reward = new RefineRewardApp(f.actor, catalog, eligible);
      assert.ok((await reward._prepareContext()).slots[0].options.some(option => option.id === 'refine.steel'));
      const stock = f.settings.get('commerce');
      stock.refines.push({ item: catalog.find(item => item.id === 'refine.steel'), price: 200 });
      const forge = new CommerceApp('forge', catalog, f.actor);
      forge.draft[0] = 'refine.steel';
      assert.equal(forge.quote(stock).price, 400);
    } finally { foundry.utils.deepClone = previousClone; }
  });
};

tests['Only GMs can directly add or remove weapon-sheet Attributes'] = async () => {
  await withCommerceFixture(async f => {
    const sword = await f.addWeapon();
    const sheet = Object.create(HolWeaponSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: sword });
    const event = { preventDefault() {}, stopPropagation() {},
      currentTarget: { dataset: { slot: '0' }, classList: { remove() {} } } };
    await sheet._onDropRefine(event);
    await sheet._onRemoveRefine(event);
    assert.equal(sword.system.refines[0].id, '');
    assert.equal(f.warnings.filter(message => message.includes('Only the GM')).length, 2);
  });
};

tests['Refined weapon naming retains the sheet conventions for staves and dark magic'] = async () => {
  const { refinedWeaponName } = await import('../modules/refinement.ts');
  assert.equal(refinedWeaponName({ name: 'Heal', system: { weaponGroup: 'staff' } }, [{ id: 'mend', name: 'Mend' }]), 'Mend');
  assert.equal(refinedWeaponName({ name: 'Dark', system: { weaponGroup: 'dark' } }, []), 'Flux');
};

tests['The active GM rejects reward Attributes available only through blacksmith stock'] = async () => {
  const { resolveCommerce, weaponState } = await import('../modules/commerce.ts');
  await withCommerceFixture(async f => {
    game.user = f.gm;
    const sword = await f.addWeapon();
    f.actor.system.level = 7;
    const steel = f.catalog.find(item => item.id === 'refine.steel');
    const privateRefine = { ...steel, id: 'refine.private', name: 'Private Basic',
      uuid: 'Compendium.rules.Item.refine.private', flags: { 'heroes-of-lite': { sourceId: 'refine.private' } } };
    const gmPack = game.packs.get('heroes-of-lite.hol-gm-refines');
    const getDocuments = gmPack.getDocuments;
    gmPack.getDocuments = async () => [...await getDocuments(), privateRefine];
    f.settings.get('commerce').refines.push({ item: privateRefine, price: 0 });
    await assert.rejects(resolveCommerce({ id: 'private-reward', kind: 'reward', actorUuid: f.actor.uuid,
      revision: '', weaponId: sword.id, weaponState: weaponState(sword),
      refines: ['refine.private', ''], milestone: 7, price: 0 }, f.player), /not available as a level-up reward/);
    assert.equal(sword.system.refines[0].id, '');
  });
};

tests['Native map-object creation assigns distinct Actor and prototype Token art without replacing custom art'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  const base = Object.getPrototypeOf(UnitActor.prototype);
  const previous = base._preCreate, previousUI = globalThis.ui;
  const errors = [];
  globalThis.ui = { notifications: { error: message => errors.push(message) } };
  base._preCreate = async () => {};
  try {
    const images = new Set();
    for (const kind of ['wall', 'chest', 'siege', 'terrain']) {
      let updates;
      const actor = { updateSource: changes => { updates = changes; } };
      await UnitActor.prototype._preCreate.call(actor,
        { type: 'mapObject', img: 'icons/svg/mystery-man.svg', system: { kind } }, {}, { isGM: true });
      assert.equal(updates['prototypeToken.actorLink'], false);
      assert.equal(updates['prototypeToken.sight.enabled'], false);
      assert.equal(updates.img, updates['prototypeToken.texture.src']);
      images.add(updates.img);
    }
    assert.equal(images.size, 4);
    let updates;
    await UnitActor.prototype._preCreate.call({ updateSource: changes => { updates = changes; } },
      { type: 'mapObject', img: 'custom.webp', prototypeToken: { texture: { src: 'custom-token.webp' } },
        system: { kind: 'siege' } }, {}, { isGM: true });
    assert.equal(updates.img, undefined);
    assert.equal(updates['prototypeToken.texture.src'], undefined);
    assert.equal(await UnitActor.prototype._preCreate.call({},
      { type: 'mapObject', system: { kind: 'siege' } }, {}, { isGM: false }), false);
    assert.match(errors[0], /Only the GM/);
  } finally { base._preCreate = previous; globalThis.ui = previousUI; }
};

tests['The Actions tab exposes Interact and usable skills without listing combat-only skills or commerce'] = async () => {
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'draw-back');
    f.grant(f.hero, 'steal');
    f.grant(f.hero, 'vantage');
    f.grant(f.hero, 'sol');
    canvas.tokens.controlled = [f.attacker];
    let actions;
    const source = await readFile(new URL('../templates/apps/action-menu.html', import.meta.url), 'utf8');
    foundry.applications.handlebars.renderTemplate = async (_path, data) => {
      actions = data;
      return Handlebars.compile(source)(data);
    };
    const sheet = Object.create(HolActorSheet.prototype);
    Object.defineProperty(sheet, 'document', { value: f.hero });
    const context = await sheet._prepareContext({});
    assert.equal(actions.canInteract, true);
    assert(actions.skills.some(skill => skill.id === 'draw-back' && skill.action));
    assert(!actions.skills.some(skill => ['vantage', 'sol'].includes(skill.id)));
    assert.match(context.sheetActions, /data-action="interact"/);
    assert.match(context.sheetActions, /data-action="actionSkill"/);
    assert.doesNotMatch(context.sheetActions, /data-action="(?:folder|placeSiege|sellGems|terrain)"/);
    const slotUses = id => context.skillSlots.find(slot => slot.item?.id === id)?.uses;
    assert.deepEqual(slotUses('draw-back')?.map(use => [use.action, use.skillId, use.disabled]),
      [['actionSkill', 'draw-back', !(actions.configured && actions.canAct)]], 'action skills get a validated sheet Use button');
    assert.equal(slotUses('vantage'), undefined, 'passive and combat-only skills have no Use button');
    canvas.tokens.controlled = [];
    const offScene = await sheet._prepareContext({});
    const unavailable = offScene.skillSlots.find(slot => slot.item?.id === 'draw-back').uses[0];
    assert.equal(unavailable.disabled, true);
    assert.match(unavailable.title, /Select exactly one/, 'without a selected token the Use button explains why it is unavailable');
  });
};

tests['Variable Strategy controls share Technique reservations and transmit validated prepaid strikes to the GM'] = async () => {
  const { default: Forecast } = await import('../modules/combat/forecast.ts');
  const { default: ActionMenu } = await import('../modules/combat/actionMenu.ts');
  const { registerCombatAuthority } = await import('../modules/combat/authority.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'curved-shot'); f.grant(f.hero, 'sol'); f.grant(f.hero, 'quickened-pulse');
    f.hero.system.weaponProficiency = 'bow';
    Object.assign(f.hero.items.get('w').system, { weaponGroup: 'bow', range: { min: 2, max: 2 } });
    f.hero.system.charge = 10;
    f.defender.document.x = 500;
    const menu = new ActionMenu(f.attacker);
    const menuContext = await menu._prepareContext();
    assert.equal(menuContext.canAttack, true, 'the menu must allow opening an affordable extended-range forecast');
    assert.match(menuContext.attackHint, /Curved Shot will be selected automatically/);
    const app = new Forecast(f.attacker, f.defender);
    let context = await app._prepareContext();
    assert.equal(context.strategies.find(skill => skill.key === 'curved-shot').selected, true);
    assert.deepEqual(app._strategyParameters, { curvedShot: { boost: 3, attacks: 1 } });
    assert.equal(context.charge, 6, 'automatically reserve only the minimum range bonus and one strike');
    assert.equal(context.outOfRange, false);
    const boost = new EventTarget(), count = new EventTarget();
    boost.dataset = { strategyValue: 'curved-shot' }; boost.value = '3';
    count.dataset = { strategyValue: 'curved-attacks' }; count.value = '2';
    app.element = { querySelector: () => null, querySelectorAll: selector => selector === 'select[data-strategy-value]' ? [boost, count] : [] };
    app.render = async () => app; app.close = async () => {};
    app._onRender({}, {});
    boost.dispatchEvent(new Event('change'));
    count.dispatchEvent(new Event('change'));
    context = await app._prepareContext();
    assert.equal(context.charge, 2, 'two strikes reserve 8, not a discounted variable price');
    assert.equal(context.attacker.attackCount, 2);
    assert.equal(context.defender.canAct, false);
    assert.equal(context.strategies[0].values[4].disabled, true, 'unaffordable X=5 is disabled');
    app._techniques = [{ side: 'attacker', strike: 0, skills: ['sol'] }];
    context = await app._prepareContext();
    assert.equal(context.charge, 0);
    assert.equal(f.hero.system.charge, 10, 'reservations remain local');
    await Forecast._onFight.call(app);
    const request = f.messages.at(-1);
    assert.deepEqual(request.flags['heroes-of-lite'].combatRequest.strategyParameters, { curvedShot: { boost: 3, attacks: 2 } });
    registerCombatAuthority();
    await f.handlers.get('createChatMessage')(request, {}, f.owner.id);
    assert.equal(await request.completed, 'deleted');
    assert.equal(f.hero.system.charge, 1, 'prepaid 8 + Sol 2, then earned 1');
    assert.equal(f.foe.system.charge, 7, 'unable to counter still participates');
    f.hero.system.charge = 0;
    context = await app._prepareContext();
    assert.match(context.selectionError, /Not enough/);
  });
};

tests['Curved Shot auto-selection respects normal range, eligibility, funds, living units and manual removal'] = async () => {
  const { default: Forecast } = await import('../modules/combat/forecast.ts');
  const { registerCombatAuthority } = await import('../modules/combat/authority.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'curved-shot');
    f.grant(f.foe, 'parity');
    const cases = [
      { name: 'normal range', distance: 2 },
      { name: 'below minimum range', distance: 1 },
      { name: 'maximum extension', distance: 7, charge: 6, boost: 5 },
      { name: 'beyond maximum extension', distance: 8, charge: 20 },
      { name: 'insufficient Charge', distance: 5, charge: 3 },
      { name: 'exact Charge', distance: 5, charge: 4, boost: 3 },
      { name: 'uses actual maximum range', distance: 5, maxRange: 3, boost: 2 },
      { name: 'not learned', distance: 5, unlearned: true },
      { name: 'wrong weapon', distance: 5, group: 'dagger' },
      { name: 'Parity', distance: 5, parity: true },
      { name: 'defeated attacker', distance: 5, attackerHP: 0 },
      { name: 'defeated target', distance: 5, defenderHP: 0 }
    ];
    for (const test of cases) {
      f.hero.system.skills = test.unlearned ? [] : ['curved-shot'];
      f.foe.system.skills = test.parity ? ['parity'] : [];
      f.hero.system.weaponProficiency = test.group ?? 'bow';
      Object.assign(f.hero.items.get('w').system, {
        weaponGroup: test.group ?? 'bow', range: { min: 2, max: test.maxRange ?? 2 }
      });
      f.hero.system.charge = test.charge ?? 6;
      f.hero.system.resources.hp.value = test.attackerHP ?? 90;
      f.foe.system.resources.hp.value = test.defenderHP ?? 90;
      f.defender.document.x = test.distance * 100;
      const app = new Forecast(f.attacker, f.defender);
      const context = await app._prepareContext();
      assert.equal(context.strategies.some(skill => skill.key === 'curved-shot' && skill.selected),
        !!test.boost, test.name);
      if (test.boost) {
        assert.deepEqual(app._strategyParameters, { curvedShot: { boost: test.boost, attacks: 1 } }, test.name);
        assert.equal(context.charge, f.hero.system.charge - (1 + test.boost), test.name);
        assert.equal(context.outOfRange, false, test.name);
      }
      assert.equal(f.hero.system.charge, test.charge ?? 6, 'opening a forecast must not spend Charge');
    }
    f.hero.system.resources.hp.value = f.foe.system.resources.hp.value = 90;
    const app = new Forecast(f.attacker, f.defender);
    const choice = new EventTarget();
    choice.dataset = { strategy: 'curved-shot' };
    choice.checked = false;
    app.element = { querySelector: () => null,
      querySelectorAll: selector => selector === 'input[data-strategy]' ? [choice] : [] };
    app.render = async () => app;
    app.close = async () => {};
    app._onRender({}, {});
    choice.dispatchEvent(new Event('change'));
    let context = await app._prepareContext();
    assert.equal(context.strategies[0].selected, false, 'manual unchecking must survive rendering');
    assert.equal(context.charge, 6);
    assert.equal(context.outOfRange, true);
    const reopened = new Forecast(f.attacker, f.defender);
    reopened.render = async () => reopened;
    Forecast._onResetArts.call(reopened);
    context = await reopened._prepareContext();
    assert.equal(context.strategies[0].selected, false, 'resetting must not reselect the Art');
    await Forecast._onCancel.call(app);
    assert.equal(f.hero.system.charge, 6, 'cancelling must not spend Charge');
    f.hero.system.charge = 4;
    const confirmed = new Forecast(f.attacker, f.defender);
    confirmed.close = async () => {};
    await Forecast._onFight.call(confirmed);
    const request = f.messages.at(-1);
    assert.deepEqual(request.flags['heroes-of-lite'].combatRequest.strategyParameters,
      { curvedShot: { boost: 3, attacks: 1 } });
    registerCombatAuthority();
    await f.handlers.get('createChatMessage')(request, {}, f.owner.id);
    assert.equal(await request.completed, 'deleted');
    assert.equal(f.hero.system.charge, 1, 'automatically selected art spends 4 Charge, then combat earns 1');
  });
};

tests['Triangle Attack requires a fresh GM approval and denies or stale decisions spend nothing'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'triangle-attack');
    let prompts = 0;
    foundry.applications.api.DialogV2.confirm = async options => {
      prompts++;
      assert.match(options.content, /two other allies.*Triangle Attack/);
      return false;
    };
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['triangle-attack']), /did not approve/);
    assert.equal(f.entries[0].flags['heroes-of-lite'], undefined);
    assert.equal(f.hero.system.charge, 6);
    foundry.applications.api.DialogV2.confirm = async () => { f.defender.document.x = 200; return true; };
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['triangle-attack']), /battlefield changed/);
    assert.equal(f.hero.system.charge, 6);
    f.defender.document.x = 100;
    foundry.applications.api.DialogV2.confirm = async () => { prompts++; return true; };
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['triangle-attack']);
    assert.equal(f.foe.system.resources.hp.value, 78, 'one automatically critical strike, not a follow-up');
    assert.equal(f.hero.system.charge, 7, 'zero-cost art still earns combat Charge');
    assert.equal(prompts, 2);
  });
};

tests['Galeforce refreshes movement and every action budget once per phase, even after another refresh'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const { availableWholeAction, halfActionsUsed, refreshUnit } = await import('../modules/combat/actionState.ts');
  const { movementState } = await import('../modules/combat/movement.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'galeforce'); f.grant(f.hero, 'quickened-pulse');
    f.hero.system.charge = 10;
    await f.attacker.document.setFlag('heroes-of-lite', 'movement', {
      encounterId: f.combat.id, round: 1, type: 'Player', used: 4, canterUsed: 2
    });
    await f.entries[0].setFlag('heroes-of-lite', 'halfActions', { round: 1, type: 'Player', count: 1 });
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['galeforce']);
    assert.equal(f.hero.system.charge, 8, 'discounted 3, then earned 1');
    assert.equal(availableWholeAction(f.attacker).id, 'c-hero');
    assert.equal(halfActionsUsed(f.attacker), 0);
    assert.equal(movementState(f.attacker).used, 0);
    assert.equal(f.attacker.document.flags['heroes-of-lite'].movement.canterUsed, 0);
    await refreshUnit(f.attacker.document, true);
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['galeforce']), /already been used/);
    assert.equal(f.hero.system.charge, 8);
    f.phases.round = 2;
    await f.combat.setFlag('heroes-of-lite', 'activeUnit', { id: 'c-hero', round: 2, type: 'Player' });
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['galeforce']);
    assert.equal(f.hero.system.charge, 6);
  });
};

tests['Perform refreshes only eligible adjacent non-performers and its passives expire or consume at their specified times'] = async () => {
  const { resolveAuthoritativeActionSkill, resolveAuthoritativeActivation } = await import('../modules/combat/authority.ts');
  const { endedTurn, finishUnitTurn } = await import('../modules/combat/actionState.ts');
  const { performanceContext, consumePerformance } = await import('../modules/combat/performance.ts');
  const { clearPhaseSkillBuffs } = await import('../modules/effects/buffs.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'perform');
    for (const key of ['performance-of-the-focused', 'performance-of-the-fortunate', 'performance-of-the-stalwart', 'inspiring-performance']) f.grant(f.hero, key);
    await f.hero.setFlag('heroes-of-lite', 'performStats', ['atk', 'spd', 'dex', 'luck']);
    f.phases.assignments['c-foe'] = 'Player';
    await f.entries[1].setFlag('heroes-of-lite', 'endedTurn', { round: 1, type: 'Player' });
    await f.entries[1].setFlag('heroes-of-lite', 'wholeAction', { round: 1, type: 'Player' });
    f.defender.document.x = 200;
    await assert.rejects(resolveAuthoritativeActionSkill(f.attacker, f.defender, ['perform'], f.owner), /adjacent/);
    f.defender.document.x = 100;
    f.grant(f.foe, 'perform');
    await assert.rejects(resolveAuthoritativeActionSkill(f.attacker, f.defender, ['perform'], f.owner), /another performer/);
    f.foe.system.skills = [];
    await f.defender.document.setFlag('heroes-of-lite', 'rescueRecovery', { encounterId: f.combat.id, round: 1 });
    await assert.rejects(resolveAuthoritativeActionSkill(f.attacker, f.defender, ['perform'], f.owner), /dropped unit/);
    f.defender.document.flags['heroes-of-lite'].rescueRecovery = null;
    await resolveAuthoritativeActionSkill(f.attacker, f.defender, ['perform'], f.owner);
    assert.equal(endedTurn(f.entries[1], 1, 'Player'), false);
    assert.equal(f.entries[1].flags['heroes-of-lite'].halfActions.count, 0);
    assert.equal(f.defender.document.flags['heroes-of-lite'].movement.used, 0);
    assert.equal(f.hero.system.charge, 6, 'Perform neither spends nor generates Charge');
    assert.equal(f.foe.effects.length, 4);
    assert.deepEqual(performanceContext(f.foe, f.hero).attackerPerformance, { focused: true, fortunate: true, stalwart: true });
    await finishUnitTurn(f.attacker);
    await resolveAuthoritativeActivation(f.defender, f.gm);
    assert.equal(f.combat.flags['heroes-of-lite'].activeUnit.id, 'c-foe');
    await consumePerformance(f.foe, f.hero, { log: [{ side: 'defender' }] });
    assert.deepEqual(performanceContext(f.foe, f.hero).attackerPerformance, { focused: true }, 'no strike preserves next-attack Advantage');
    assert.equal(f.foe.effects.length, 2, 'next-combat effects consumed, Inspiring stats retained');
    await clearPhaseSkillBuffs(f.foe, f.combat.id, 'phaseStart', 'Enemy');
    assert.equal(f.foe.effects.length, 2);
    await clearPhaseSkillBuffs(f.foe, f.combat.id, 'phaseStart', 'Player');
    assert.equal(f.foe.effects.length, 0);
  });
};

tests['Live forecasts and GM combat share positional bonuses, persist rematches only after combat, and reset history for the next map'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const { default: Forecast } = await import('../modules/combat/forecast.ts');
  const { resetMapCharge } = await import('../modules/combat/actions.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'blood-tide');
    const banner = { ...f.hero, id: 'banner', uuid: 'Actor.banner', system: structuredClone(f.hero.system) };
    const source = { ...f.attacker.document, id: 'banner', uuid: 'Token.banner', actor: banner, x: 0, y: -100 };
    f.attacker.scene.tokens.push(source);
    f.combat.combatants.push({ id: 'c-banner', actor: banner, token: source });
    f.phases.assignments['c-banner'] = 'Player';
    f.combat.scene = f.attacker.scene;
    f.hero.system.skills = [];
    f.grant(f.hero, 'vengeful-cry'); f.grant(f.foe, 'vengeful-cry');
    const app = new Forecast(f.attacker, f.defender);
    const first = app.computeForecast().forecast;
    assert.equal(first.attacker.mods.stats.atk, 3);
    assert.equal(first.attacker.mods.hit, 1);
    assert.equal(first.defender.mods.stats.atk, 0);
    assert.equal(f.attacker.scene.flags?.['heroes-of-lite']?.combatHistory, undefined);
    const hp = f.foe.system.resources.hp.value;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner);
    assert.equal(f.foe.system.resources.hp.value, hp - first.attacker.damage * first.attacker.attackCount);
    assert.deepEqual(f.attacker.scene.flags['heroes-of-lite'].combatHistory, { hero: ['foe'], foe: ['hero'] });
    const repeat = app.computeForecast().forecast;
    assert.equal(repeat.attacker.mods.stats.atk, 5);
    assert.equal(repeat.attacker.mods.hit, 3);
    assert.equal(repeat.defender.mods.stats.atk, 2);
    source.x = 1000;
    assert.equal(app.computeForecast().forecast.attacker.mods.stats.atk, 2);
    await resetMapCharge(f.combat);
    assert.equal(app.computeForecast().forecast.attacker.mods.stats.atk, 0);
    assert.equal(app.computeForecast().forecast.defender.mods.stats.atk, 0);
  });
};

tests['The active GM enforces Magic Seal before spending combat resources even if a player submits an attack directly'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const { default: Forecast } = await import('../modules/combat/forecast.ts');
  await withStrategyEncounter(async f => {
    f.hero.items.get('w').system.weaponGroup = 'anima';
    f.hero.system.weaponProficiency = 'anima';
    f.grant(f.foe, 'gm.magic-seal');
    const hp = [f.hero.system.resources.hp.value, f.foe.system.resources.hp.value];
    const charge = f.hero.system.charge;
    assert.equal(new Forecast(f.attacker, f.defender).computeForecast().forecast.attacker.canAct, false);
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner), /Magic Seal/);
    assert.deepEqual([f.hero.system.resources.hp.value, f.foe.system.resources.hp.value], hp);
    assert.equal(f.hero.system.charge, charge);
    assert.deepEqual(f.entries[0].flags, {});
    assert.equal(f.attacker.scene.flags?.['heroes-of-lite']?.combatHistory, undefined);
  });
};

tests['A moving aura provider invalidates a paused Reflex exchange before HP or reaction Charge is applied'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'solidarity'); f.grant(f.foe, 'pavise');
    const banner = { ...f.hero, id: 'banner', uuid: 'Actor.banner', system: structuredClone(f.hero.system) };
    const source = { ...f.attacker.document, id: 'banner', uuid: 'Token.banner', actor: banner, x: 0, y: -100 };
    f.attacker.scene.tokens.push(source);
    f.combat.combatants.push({ id: 'c-banner', actor: banner, token: source });
    f.phases.assignments['c-banner'] = 'Player';
    const previous = foundry.utils.randomID;
    foundry.utils.randomID = () => 'board-reflex';
    foundry.applications.api.DialogV2.prompt = async () => { source.x = 1000; return 'pavise'; };
    const hp = [f.hero.system.resources.hp.value, f.foe.system.resources.hp.value], charge = f.foe.system.charge;
    try {
      await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner), /participant changed/);
      assert.deepEqual([f.hero.system.resources.hp.value, f.foe.system.resources.hp.value], hp);
      assert.equal(f.foe.system.charge, charge);
      assert.equal(f.attacker.scene.flags?.['heroes-of-lite']?.combatHistory, undefined);
    } finally { foundry.utils.randomID = previous; }
  });
};

tests['Galeforce cannot refresh a unit defeated by Vantage before its attack'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'galeforce'); f.grant(f.foe, 'vantage');
    f.hero.system.resources.hp.value = 1;
    f.foe.system.resources.hp.value = 40;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['galeforce']);
    assert.equal(f.hero.system.resources.hp.value, 0);
    assert.equal(f.hero.flags['heroes-of-lite']?.galeforce, undefined);
    assert.equal(f.entries[0].flags['heroes-of-lite'].wholeAction.round, 1, 'spent action is not refreshed');
    assert.equal(f.hero.system.charge, 3, 'Strategy prepaid 4, participant earned 1 even without a strike');
  });
};

tests['Fire Emblem buffs Player and Partner allies once, excludes enemies and expires on the caster phase'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const { clearPhaseSkillBuffs } = await import('../modules/effects/buffs.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'fire-emblem');
    const ally = { ...f.foe, id: 'partner', uuid: 'Actor.partner', effects: [] };
    ally.createEmbeddedDocuments = async (_type, data) => {
      const entries = data.map((effect, index) => ({ ...effect, id: `partner-${index}` }));
      ally.effects.push(...entries); return entries;
    };
    ally.deleteEmbeddedDocuments = async (_type, ids) => { ally.effects = ally.effects.filter(effect => !ids.includes(effect.id)); };
    const document = { ...f.defender.document, id: 'partner', uuid: 'Token.partner', actor: ally, x: 900 };
    f.attacker.scene.tokens.push(document, { ...document, id: 'linked-partner', uuid: 'Token.linked' });
    f.combat.combatants.push({ id: 'c-partner', actor: ally, token: document });
    f.phases.assignments['c-partner'] = 'Partner';
    const duplicate = f.attacker.scene.tokens.at(-1);
    f.combat.combatants.push({ id: 'c-linked', actor: ally, token: duplicate });
    f.phases.assignments['c-linked'] = 'Partner';
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['fire-emblem']);
    assert.equal(f.hero.system.charge, 3, '4 Charge paid before earning 1');
    assert.equal(f.hero.effects.length, 1);
    assert.equal(ally.effects.length, 1, 'linked allied tokens receive one effect');
    assert.equal(f.foe.effects.length, 0);
    assert.deepEqual(ally.effects[0].changes.map(change => [change.key, change.value]), [
      ['system.bonuses.atk', 2], ['system.bonuses.spd', 2], ['system.bonuses.dex', 2],
      ['system.bonuses.def', 2], ['system.bonuses.res', 2], ['system.bonuses.luck', 2]
    ]);
    await clearPhaseSkillBuffs(ally, f.combat.id, 'phaseStart', 'Partner');
    assert.equal(ally.effects.length, 1);
    await clearPhaseSkillBuffs(ally, f.combat.id, 'phaseStart', 'Player');
    assert.equal(ally.effects.length, 0);
  });
};

tests['Pickpocket validates adjacency, transfers only unequipped inventory and awards priced Gold after combat'] = async () => {
  const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
  const { refreshUnit } = await import('../modules/combat/actionState.ts');
  await withStrategyEncounter(async f => {
    f.grant(f.hero, 'pickpocket'); f.grant(f.hero, 'quickened-pulse');
    f.hero.system.charge = 10;
    f.foe.items.get('w').system.costG = 501;
    const loot = { id: 'loot', type: 'consumable', name: 'Herb', system: { quantity: 1 },
      toObject() { return { name: this.name, type: this.type, system: this.system }; } };
    f.collections.get(f.foe).set('loot', loot);
    f.foe.system.inventory.items = ['loot'];
    foundry.applications.api.DialogV2.prompt = async options => {
      assert.match(options.content, /250 Gold/);
      assert.doesNotMatch(options.content, /value="item:w"/);
      return 'item:loot';
    };
    f.defender.document.x = 200;
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['pickpocket']), /adjacent/);
    f.defender.document.x = 100;
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['pickpocket']);
    assert.equal(f.hero.system.charge, 9);
    assert.equal(f.foe.system.inventory.items.length, 0);
    assert.equal(f.foe.items.get('loot'), undefined);
    assert.equal(f.hero.items.get(f.hero.system.inventory.items[0]).name, 'Herb');
    assert.equal(f.foe.system.inventory.equipped, 'w');
    await refreshUnit(f.attacker.document, true);
    foundry.applications.api.DialogV2.prompt = async () => 'gold';
    await resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['pickpocket']);
    assert.equal(f.hero.system.money, 250);
    assert.equal(f.foe.system.inventory.equipped, 'w');
    await refreshUnit(f.attacker.document, true);
    f.foe.items.get('w').system.costG = null;
    await assert.rejects(resolveAuthoritativeCombat(f.attacker, f.defender, f.owner, ['pickpocket']), /no unequipped inventory/);
  });
};

tests['Perform requires four distinct drawbacks in creation and removes them without rewriting base allocations'] = async () => {
  const { validateCreation, finalizeCreation, creationSummary } = await import('../modules/creation.ts');
  const { buildUnitProfile } = await import('../modules/rules.ts');
  await withCreationFixture(async ({ actor, draft, catalog, gm }) => {
    draft.skills[1] = 'skill.perform';
    assert.throws(() => validateCreation(draft, actor, catalog), /four different/);
    draft.performStats = ['atk', 'spd', 'dex', 'atk'];
    assert.throws(() => validateCreation(draft, actor, catalog), /four different/);
    draft.performStats = ['atk', 'spd', 'dex', 'luck'];
    const base = structuredClone(draft.stats);
    assert.match(creationSummary(actor, draft, catalog), /Perform drawbacks: maximum HP -3/);
    game.user = gm;
    await finalizeCreation(actor, draft, catalog);
    let p = buildUnitProfile(actor);
    assert.equal(p.totals.hp, base.hp - 3);
    for (const key of draft.performStats) assert.equal(p.totals[key], base[key] - 2);
    assert.equal(actor.system.resources.hp.value, base.hp - 3);
    assert.deepEqual(actor.system.stats, base, 'penalties never refund allocation points');
    actor.system.skills = actor.system.skills.filter(id => actor.items.get(id).flags['heroes-of-lite'].sourceId !== 'skill.perform');
    p = buildUnitProfile(actor);
    assert.equal(p.totals.hp, base.hp);
    assert.equal(p.currentHP, base.hp - 3, 'removing Perform increases max HP, not current HP');
    assert.equal(p.totals.atk, base.atk);
  });
};

tests['Assigning Perform prompts for drawbacks, clamps current HP, and clears the choices when unassigned'] = async () => {
  const { default: UnitActor } = await import('../modules/documents/holActor.ts');
  await withCreationFixture(async ({ actor, items, catalog }) => {
    items.push(catalog.find(item => item.id === 'skill.perform'));
    const base = Object.getPrototypeOf(UnitActor.prototype);
    const previous = { preUpdate: base._preUpdate, setProperty: foundry.utils.setProperty };
    base._preUpdate = async () => {};
    foundry.utils.setProperty = (object, path, value) => {
      const keys = path.split('.');
      let parent = object;
      for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
      parent[keys.at(-1)] = value;
    };
    let prompts = 0;
    foundry.applications.api.DialogV2 = { prompt: async () => { prompts++; return ['atk', 'spd', 'dex', 'luck']; } };
    try {
      const changes = { 'system.skills': ['skill.perform'] };
      await UnitActor.prototype._preUpdate.call(actor, changes, {}, game.user);
      assert.equal(prompts, 1);
      assert.deepEqual(changes.flags['heroes-of-lite'].performStats, ['atk', 'spd', 'dex', 'luck']);
      assert.equal(changes.system.resources.hp.value, 12);
      actor.system.skills = ['skill.perform'];
      actor.flags = changes.flags;
      const removed = { 'system.skills': [] };
      await UnitActor.prototype._preUpdate.call(actor, removed, {}, game.user);
      assert.equal(removed.flags['heroes-of-lite'].performStats, null);
      actor.system.skills = [];
      actor.flags = removed.flags;
      foundry.applications.api.DialogV2.prompt = async () => null;
      assert.equal(await UnitActor.prototype._preUpdate.call(actor, { 'system.skills': ['skill.perform'] }, {}, game.user), false);
    } finally { base._preUpdate = previous.preUpdate; foundry.utils.setProperty = previous.setProperty; }
  });
};

tests['Charge resets at map start, not each phase, and native starts cannot reset an already-running custom map'] = async () => {
  const { advanceUnitPhase } = await import('../modules/combat/phases.ts');
  const { registerTurnAutomation } = await import('../modules/automation/register.ts');
  await withStrategyEncounter(async f => {
    f.phases.index = -1;
    f.phases.round = 0;
    await advanceUnitPhase(f.combat);
    assert.equal(f.hero.system.charge, 0);
    assert.equal(f.foe.system.charge, 0);
    f.hero.system.charge = 5;
    await advanceUnitPhase(f.combat);
    assert.equal(f.hero.system.charge, 5);
    registerTurnAutomation();
    await f.handlers.get('combatStart')(f.combat);
    assert.equal(f.hero.system.charge, 5, 'native Start after custom phases must not erase earned Charge');
    await f.handlers.get('combatStart')({ ...f.combat, flags: {} });
    assert.equal(f.hero.system.charge, 0);
  });
};

tests['Divine Dice recharge uses sessions, preserves partial pools and is GM-only'] = async () => {
  const { manageDivineDice, reviewDivineDice } = await import('../modules/optionalRules.ts');
  await withCreationFixture(async ({ settings, gm }) => {
    settings.set('divineDice', true);
    settings.set('divineState', { session: 1, recharged: 1, used: [20] });
    foundry.applications.api.DialogV2 = { prompt: async () => ({ session: true, recharge: false }) };
    await manageDivineDice();
    assert.equal(settings.get('divineState').session, 1, 'players cannot advance sessions');
    game.user = gm;
    await manageDivineDice();
    await manageDivineDice();
    assert.deepEqual(settings.get('divineState').used, [20]);
    await manageDivineDice();
    assert.deepEqual(settings.get('divineState'), { session: 4, recharged: 4, used: [] });
    settings.set('divineState', { session: 4, recharged: 4, used: [20] });
    foundry.applications.api.DialogV2.prompt = async () => ({ index: 0, value: 20 });
    await assert.rejects(() => reviewDivineDice([5], ['accuracy'], 'Test'), /Invalid/);
  });
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}\n       ${error.stack}`);
  }
}

console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} rules checks passed.`);
process.exit(failed ? 1 : 0);
