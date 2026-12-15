import assert from 'node:assert/strict';
import { movementCost, movementState, registerMovementAutomation, resolveAuthoritativeMovement } from '../modules/combat/movement.ts';
import { createTerrainTile, registerTerrainAutomation, syncSceneTerrain, syncTokenTerrain, terrainForToken } from '../modules/automation/terrain.ts';
import { registerCombatAuthority } from '../modules/combat/authority.ts';
import { statusEffectData } from '../modules/effects/statuses.ts';

const SYSTEM = 'heroes-of-lite';

function assignPaths(target, changes) {
  for (const [path, value] of Object.entries(changes)) {
    const keys = path.split('.');
    let node = target;
    for (const key of keys.slice(0, -1)) node = node[key] ??= {};
    node[keys.at(-1)] = structuredClone(value);
  }
}

function fixture() {
  const callbacks = new Map();
  const call = (name, ...args) => {
    for (const callback of callbacks.get(name) ?? []) if (callback(...args) === false) return false;
    return true;
  };
  globalThis.Hooks = { on(name, fn) { const list = callbacks.get(name) ?? []; list.push(fn); callbacks.set(name, list); return list.length; } };
  const warnings = [];
  globalThis.ui = { notifications: { warn: text => warnings.push(text), error: text => warnings.push(text), info() {} } };
  const gm = { id: 'gm', isGM: true, isSelf: true, targets: new Set() };
  const player = { id: 'player', isGM: false, targets: new Set() };
  const scene = { id: 'map', grid: { size: 100, distance: 5, type: 1 }, tiles: [], regions: [], tokens: [],
    async createEmbeddedDocuments(type, entries) {
      assert.equal(type, 'Tile');
      const tiles = entries.map(data => ({ ...structuredClone(data), id: `tile${this.tiles.length}` }));
      this.tiles.push(...tiles);
      return tiles;
    } };
  const actor = {
    id: 'hero', uuid: 'Actor.hero', name: 'Hero', type: 'unit', isOwner: true, flags: {}, items: new Map(), effects: [],
    system: { level: 1, stats: { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 },
      resources: { hp: { value: 15 } }, terrain: 'plain', movementType: 'infantry', skills: [],
      inventory: { equipped: '', weapons: [], items: [] }, modifiers: {} },
    testUserPermission: user => user.isGM || user.id === 'player',
    async update(changes) { assignPaths(this, changes); },
    async createEmbeddedDocuments(_type, entries) {
      const effects = entries.map((data, i) => ({ ...data, id: `effect${this.effects.length + i}`, disabled: false }));
      this.effects.push(...effects);
      return effects;
    }
  };
  let rejectMove = false;
  let rewritePath = null;
  const doc = { id: 'hero', uuid: 'Scene.map.Token.hero', name: 'Hero', actor, parent: scene, flags: {},
    x: 0, y: 0, width: 1, height: 1, elevation: 0, disposition: 1,
    async move(path) {
      if (rejectMove) return false;
      const actual = rewritePath ?? path;
      const movement = { origin: { x: this.x, y: this.y }, passed: { waypoints: actual }, destination: actual.at(-1) };
      if (!call('preMoveToken', this, movement, {})) return false;
      const changes = { x: actual.at(-1).x, y: actual.at(-1).y };
      if (!call('preUpdateToken', this, changes, {})) return false;
      assignPaths(this, changes);
      call('updateToken', this, changes);
      return true;
    }
  };
  const token = { id: doc.id, name: doc.name, actor, document: doc };
  const entry = { id: 'hero-entry', actor, token: doc, flags: {} };
  const phases = { types: ['Player', 'Enemy'], assignments: { [entry.id]: 'Player' }, index: 0, round: 1, activationRequired: true };
  const combat = { id: 'encounter', scene, round: 99, combatants: [entry], combatant: entry,
    flags: { [SYSTEM]: { phases, activeUnit: { id: entry.id, round: 1, type: 'Player' } } } };
  scene.tokens.push(doc);
  globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: [token], controlled: [token] }, tiles: { activate() {} } };
  globalThis.game = { combat, user: gm, users: { activeGM: gm, get: id => id === gm.id ? gm : player } };
  const messages = [];
  globalThis.ChatMessage = { async create(data) {
    let finish;
    const message = { ...data, completed: new Promise(resolve => { finish = resolve; }),
      async delete() { finish('deleted'); }, async update(changes) { Object.assign(this, changes); finish('failed'); } };
    messages.push(message);
    call('createChatMessage', message, {}, game.user.id);
    return message;
  } };
  globalThis.document = { createElement: () => ({ set textContent(value) { this.innerHTML = value; }, innerHTML: '' }) };
  registerMovementAutomation();
  registerTerrainAutomation();
  registerCombatAuthority();
  const tile = (key, x, y = 0, extra = {}) => {
    const tile = { id: `tile${scene.tiles.length}`, x, y, width: 100, height: 100,
      sort: scene.tiles.length, rotation: 0, hidden: false, flags: { [SYSTEM]: { terrain: key } }, ...extra };
    scene.tiles.push(tile);
    return tile;
  };
  const path = (...points) => points.map(([x, y = 0]) => ({ x, y }));
  const move = points => resolveAuthoritativeMovement(token, points, movementState(token).turnKey, game.user);
  return { scene, actor, doc, token, entry, phases, combat, gm, player, warnings, messages, tile, path, move, call,
    reject: value => { rejectMove = value; }, rewrite: value => { rewritePath = value; } };
}

const tests = {
  'Tiles override Regions in sort order, support rotation, and restore Plain instead of manual terrain': async () => {
    const f = fixture();
    f.scene.regions.push({ sort: 0, flags: { [SYSTEM]: { terrain: 'water' } }, object: { testPoint: () => true } });
    const forest = f.tile('forest', 0);
    f.actor.flags[SYSTEM] = { manualTerrain: 'mountain' };
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.system.terrain, 'forest');
    const top = f.tile('fort', 0, 0, { sort: 10 });
    assert.equal(terrainForToken(f.doc), 'fort');
    top.hidden = true;
    assert.equal(terrainForToken(f.doc), 'forest');
    forest.rotation = 90;
    forest.width = 200;
    forest.height = 100;
    f.doc.x = 50; f.doc.y = 50;
    assert.equal(terrainForToken(f.doc), 'forest');
    f.scene.tiles = [];
    assert.equal(terrainForToken(f.doc), 'water');
    f.scene.regions = [];
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.system.terrain, 'plain');
  },
  'Creating terrain tiles persists image, dimensions and tag; only GMs can create them': async () => {
    const f = fixture();
    const tile = await createTerrainTile('forest', { x: 35, y: 45 }, 2, 3);
    assert.equal(tile.flags[SYSTEM].terrain, 'forest');
    assert.deepEqual([tile.x, tile.y, tile.width, tile.height], [0, 0, 200, 300]);
    assert.match(tile.texture.src, /tree-oak\.webp$/);
    assert.equal(f.actor.system.terrain, 'forest');
    const custom = await createTerrainTile('water', { x: 300, y: 0 }, 1, 1, 'worlds/test/river.webp');
    assert.equal(custom.texture.src, 'worlds/test/river.webp');
    await assert.rejects(createTerrainTile('forest', { x: 0, y: 0 }, 0), /size/);
    game.user = f.player;
    await assert.rejects(createTerrainTile('forest', { x: 0, y: 0 }), /Only the GM/);
  },
  'Long drags charge every crossed terrain square, not just the destination': () => {
    const f = fixture();
    f.tile('forest', 100);
    const line = f.path([0], [300]);
    assert.equal(movementCost(f.doc, line), 4);
    f.actor.system.movementType = 'cavalry';
    assert.equal(movementCost(f.doc, line), 5);
    f.actor.system.movementType = 'flier';
    assert.equal(movementCost(f.doc, line), 3);
    f.actor.system.movementType = 'infantry';
    f.actor.items.set('acrobat', { name: 'Acrobat', system: { type: 'passive' } });
    f.actor.system.skills = ['acrobat'];
    assert.equal(movementCost(f.doc, line), 3);
    f.tile('wall', 200);
    assert.throws(() => movementCost(f.doc, line), /cannot cross Wall/);
    f.actor.system.movementType = 'flier';
    assert.throws(() => movementCost(f.doc, line), /cannot cross Wall/);
  },
  'Ruler waypoints, backtracking and diagonals count; impassable corners cannot be cut': () => {
    const f = fixture();
    f.tile('wall', 100);
    const around = f.path([0], [0, 100], [200, 100], [200, 0]);
    assert.equal(movementCost(f.doc, around), 4);
    assert.throws(() => movementCost(f.doc, f.path([0], [100, 100])), /cannot cross Wall/);
    f.scene.tiles = [];
    assert.equal(movementCost(f.doc, f.path([0], [100, 100])), 2);
    f.tile('forest', 100, 100);
    assert.equal(movementCost(f.doc, f.path([0], [100, 100])), 3);
    assert.equal(movementCost(f.doc, f.path([0], [100], [0])), 2);
    assert.throws(() => movementCost(f.doc, f.path([0], [50])), /grid-snapped/);
  },
  'Budget commits atomically with position, survives reselection, and rejects overspending for GMs too': async () => {
    const f = fixture();
    assert.deepEqual([movementState(f.token).used, movementState(f.token).total], [0, 5]);
    await f.move(f.path([0], [300]));
    assert.equal(f.doc.flags[SYSTEM].movement.used, 3);
    assert.equal(movementState({ ...f.token }).remaining, 2);
    await assert.rejects(f.move(f.path([300], [600])), /Not enough movement/);
    assert.equal(f.doc.x, 300);
    assert.equal(f.doc.flags[SYSTEM].movement.used, 3);
    await f.move(f.path([300], [500]));
    assert.equal(movementState(f.token).remaining, 0);
    await assert.rejects(f.move(f.path([500], [600])), /Not enough movement/);
    assert.equal(f.doc.x, 500);
  },
  'New phase rounds reset movement; inactive, ended and stale-turn requests are rejected': async () => {
    const f = fixture();
    await f.move(f.path([0], [300]));
    const oldKey = movementState(f.token).turnKey;
    f.phases.round = 2;
    f.combat.flags[SYSTEM].activeUnit.round = 2;
    assert.equal(movementState(f.token).used, 0);
    await assert.rejects(resolveAuthoritativeMovement(f.token, f.path([300], [400]), oldKey, f.gm), /turn changed/);
    f.phases.index = 1;
    await assert.rejects(f.move(f.path([300], [400])), /outside its unit type phase/);
    f.phases.index = 0;
    f.combat.flags[SYSTEM].activeUnit = null;
    await assert.rejects(f.move(f.path([300], [400])), /Activate/);
    f.combat.flags[SYSTEM].activeUnit = { id: f.entry.id, round: 2, type: 'Player' };
    f.entry.flags[SYSTEM] = { endedTurn: { round: 2, type: 'Player' } };
    await assert.rejects(f.move(f.path([300], [400])), /already ended/);
  },
  'Concurrent requests cannot double-spend a stale origin, and rejected core moves spend nothing': async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.move(f.path([0], [300])), f.move(f.path([0], [300]))]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(movementState(f.token).used, 3);
    f.reject(true);
    await assert.rejects(f.move(f.path([300], [400])), /Foundry rejected/);
    assert.equal(movementState(f.token).used, 3);
    f.reject(false);
    f.rewrite(f.path([300], [500]));
    await assert.rejects(f.move(f.path([300], [400])), /Foundry rejected/);
    assert.equal(f.doc.x, 300);
    assert.equal(movementState(f.token).used, 3);
  },
  'Actions end normal movement; Canter has its own two-point pool and Shocked blocks it': async () => {
    const f = fixture();
    await f.move(f.path([0], [300]));
    f.entry.flags[SYSTEM] = { halfActions: { round: 1, type: 'Player', count: 1 } };
    await assert.rejects(f.move(f.path([300], [400])), /Finish moving/);
    f.entry.flags[SYSTEM].wholeAction = { round: 1, type: 'Player' };
    await assert.rejects(f.move(f.path([300], [400])), /spends its actions/);
    f.actor.system.skills = ['canter'];
    f.actor.items.set('canter', { name: 'Canter', system: { type: 'passive' } });
    assert.equal(movementState(f.token).total, 2);
    await f.move(f.path([300], [500]));
    assert.equal(f.doc.flags[SYSTEM].movement.used, 3);
    assert.equal(f.doc.flags[SYSTEM].movement.canterUsed, 2);
    await assert.rejects(f.move(f.path([500], [600])), /Not enough movement/);
    f.actor.effects.push({ id: 'shock', ...statusEffectData('shocked') });
    await assert.rejects(f.move(f.path([500], [600])), /Shocked/);
  },
  'Player native movement goes through authenticated GM requests and keeps all waypoints': async () => {
    const f = fixture();
    game.user = f.player; f.gm.isSelf = false;
    const path = f.path([0], [0, 100], [200, 100]);
    assert.equal(await f.doc.move(path), false);
    const message = f.messages[0];
    assert.deepEqual(message.flags[SYSTEM].movementRequest.path, path);
    assert.deepEqual(message.whisper, ['gm', 'player']);
    assert.equal(f.doc.x, 0);
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', message, {}, f.player.id);
    assert.equal(await message.completed, 'deleted');
    assert.deepEqual([f.doc.x, f.doc.y, movementState(f.token).used], [200, 100, 3]);
    await assert.rejects(resolveAuthoritativeMovement(f.token, f.path([200, 100], [300, 100]),
      movementState(f.token).turnKey, { id: 'stranger', isGM: false }), /do not control/);
  },
  'Direct position updates cannot bypass approval, even with native movement disabled': async () => {
    const f = fixture();
    assert.equal(f.call('preUpdateToken', f.doc, { x: 300 }, {}), false);
    await new Promise(setImmediate);
    assert.deepEqual([f.doc.x, movementState(f.token).used], [300, 3]);
    assert.equal(f.call('preUpdateToken', f.doc, { x: 500 }, { movement: false }), false);
    await new Promise(setImmediate);
    assert.deepEqual([f.doc.x, movementState(f.token).used], [500, 5]);
    assert.equal(f.call('preUpdateToken', f.doc, { x: 600 }, { movement: false }), false);
    await new Promise(setImmediate);
    assert.deepEqual([f.doc.x, movementState(f.token).used], [500, 5]);
    assert.match(f.warnings.at(-1), /Not enough movement/);
  },
  'Uncovered ground is Plain, moving tiles resyncs standing units, and pitfalls apply statuses': async () => {
    const f = fixture();
    const forest = f.tile('forest', 0);
    await syncSceneTerrain();
    assert.equal(f.actor.system.terrain, 'forest');
    forest.x = 100;
    f.call('updateTile', { ...forest, parent: f.scene });
    await syncSceneTerrain();
    assert.equal(f.actor.system.terrain, 'plain');
    f.tile('pitfall', 0);
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.effects[0].flags[SYSTEM].status.key, 'shocked');
    assert.equal(f.actor.effects[0].flags[SYSTEM].status.phaseOwner, 'phase:Player');
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.effects.length, 1);
    f.scene.tiles = [];
    f.call('deleteTile', { parent: f.scene });
    await syncSceneTerrain();
    assert.equal(f.actor.system.terrain, 'plain');
  },
  'Outside combat movement is free but crossing impassable terrain is still rejected': async () => {
    const f = fixture();
    game.combat = null;
    assert.equal(await f.doc.move(f.path([0], [1000])), true);
    assert.equal(movementState(f.token).tracked, false);
    assert.equal(f.doc.flags[SYSTEM], undefined);
    f.tile('wall', 1100);
    assert.equal(await f.doc.move(f.path([1000], [1200])), false);
    assert.equal(f.doc.x, 1000);
  },
  'Legacy initiative combat enforces the active unit and resets on the next round': async () => {
    const f = fixture();
    f.combat.flags = {}; f.combat.round = 1;
    await f.move(f.path([0], [500]));
    assert.equal(movementState(f.token).used, 5);
    f.combat.combatant = { id: 'other' };
    await assert.rejects(f.move(f.path([500], [600])), /outside its turn/);
    f.combat.combatant = f.entry; f.combat.round = 2;
    assert.equal(movementState(f.token).used, 0);
    await f.move(f.path([500], [600]));
    assert.equal(movementState(f.token).used, 1);
  },
  'The action menu displays live used/total and exhaustion, not a placeholder': async () => {
    const f = fixture();
    globalThis.foundry = { applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } } };
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const menu = Object.assign(Object.create(HolActionMenu.prototype), { token: f.token });
    let context = await menu._prepareContext();
    assert.deepEqual([context.movementUsed, context.movementTotal, context.movementRemaining], [0, 5, 5]);
    await f.move(f.path([0], [500]));
    context = await menu._prepareContext();
    assert.deepEqual([context.movementUsed, context.movementRemaining, context.movementExhausted], [5, 0, true]);
    f.phases.round = 2;
    context = await menu._prepareContext();
    assert.deepEqual([context.movementUsed, context.movementRemaining, context.movementExhausted], [0, 5, false]);
  }
};

let passed = 0;
for (const [name, run] of Object.entries(tests)) {
  try { await run(); console.log(`  ok  ${name}`); passed++; }
  catch (error) { console.error(`  FAIL ${name}\n${error.stack}`); process.exitCode = 1; }
}
console.log(`\n${passed}/${Object.keys(tests).length} movement and terrain checks passed.`);
