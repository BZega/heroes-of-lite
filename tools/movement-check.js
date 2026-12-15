import assert from 'node:assert/strict';
import { movementCost, movementState, registerMovementAutomation, resolveAuthoritativeMovement } from '../modules/combat/movement.ts';
import { createTerrainTile, registerTerrainAutomation, syncSceneTerrain, syncTokenTerrain, terrainForToken } from '../modules/automation/terrain.ts';
import { registerCombatAuthority } from '../modules/combat/authority.ts';
import { statusEffectData } from '../modules/effects/statuses.ts';
import { autoDropRescuedUnit, registerRescueAutomation, rescueCombatContext, rescueDropSpaces, resolveAuthoritativeRescue } from '../modules/combat/rescue.ts';
import { assertRescueAvailable, carriedUnit, isCarried, rescueRecovery } from '../modules/combat/rescueState.ts';
import { availableWholeAction, finishUnitTurn } from '../modules/combat/actionState.ts';
import { buildUnitProfile } from '../modules/rules.ts';
import { buildForecast } from '../modules/combat/engine.ts';
import { advanceUnitPhase } from '../modules/combat/phases.ts';
import { requestEquipment, requestRescue, requestMovementSkill, resolveAuthoritativeActionSkill, resolveAuthoritativeActivation, resolveAuthoritativeCombat, resolveAuthoritativeWait } from '../modules/combat/authority.ts';
import { validateTransform } from '../modules/combat/actions.ts';
import { guidanceAvailable, offerPostCombatMovement, pendingMovement, resolveMovementSkill, teleportDestinations } from '../modules/combat/skillMovement.ts';
import { rescueTurnKey } from '../modules/combat/rescue.ts';
import { availableCombatStrategies, validateCombatStrategies } from '../modules/combat/strategies.ts';
import { promptPostCombatMovement, registerPostCombatMovementPrompts } from '../modules/combat/movementPrompt.ts';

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
    async updateEmbeddedDocuments(type, entries, operation = {}) {
      assert.equal(type, 'Token');
      const updates = entries.map(({ _id, ...changes }) => ({ doc: this.tokens.find(token => token.id === _id), changes }));
      for (const { doc, changes } of updates) {
        assert.ok(doc);
        if (!call('preUpdateToken', doc, changes, operation)) throw new Error('Token update rejected.');
      }
      for (const { doc, changes } of updates) assignPaths(doc, changes);
      for (const { doc, changes } of updates) call('updateToken', doc, changes);
      return updates.map(entry => entry.doc);
    },
    async createEmbeddedDocuments(type, entries) {
      assert.equal(type, 'Tile');
      const tiles = entries.map(data => ({ ...structuredClone(data), id: `tile${this.tiles.length}` }));
      this.tiles.push(...tiles);
      return tiles;
    } };
  const actor = {
    id: 'hero', uuid: 'Actor.hero', name: 'Hero', type: 'unit', isOwner: true, flags: {}, items: new Map(), effects: [],
    system: { level: 1, stats: { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 },
      resources: { hp: { value: 15 } }, nonCombat: { strength: 1 }, terrain: 'plain', movementType: 'infantry', skills: [],
      inventory: { equipped: '', weapons: [], items: [] }, modifiers: {} },
    testUserPermission: user => user.isGM || user.id === 'player',
    async update(changes) { assignPaths(this, changes); call('updateActor', this, changes); },
    async createEmbeddedDocuments(_type, entries) {
      const effects = entries.map((data, i) => ({ ...data, id: `effect${this.effects.length + i}`, disabled: false }));
      this.effects.push(...effects);
      return effects;
    }
  };
  let rejectMove = false;
  let rewritePath = null;
  const doc = { id: 'hero', uuid: 'Scene.map.Token.hero', name: 'Hero', actor, parent: scene, flags: {},
    x: 0, y: 0, width: 1, height: 1, elevation: 0, disposition: 1, hidden: false,
    object: { checkCollision: () => false },
    async update(changes, operation = {}) {
      return (await this.parent.updateEmbeddedDocuments('Token', [{ _id: this.id, ...changes }], operation))[0];
    },
    async setFlag(scope, key, value) { await this.update({ [`flags.${scope}.${key}`]: value }); },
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
  const entry = { id: 'hero-entry', actor, token: doc, flags: {},
    async update(changes) { assignPaths(this, changes); },
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); } };
  const phases = { types: ['Player', 'Enemy'], assignments: { [entry.id]: 'Player' }, index: 0, round: 1, activationRequired: true };
  const combat = { id: 'encounter', scene, round: 99, combatants: [entry], combatant: entry,
    flags: { [SYSTEM]: { phases, activeUnit: { id: entry.id, round: 1, type: 'Player' } } },
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); } };
  scene.tokens.push(doc);
  globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: [token], controlled: [token] }, tiles: { activate() {} } };
  globalThis.game = { combat, user: gm, scenes: [scene], userId: gm.id, users: { activeGM: gm, get: id => id === gm.id ? gm : player },
    settings: { get: () => false } };
  const messages = [];
  globalThis.ChatMessage = { getSpeaker: () => ({}), async create(data) {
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
  registerRescueAutomation();
  const addUnit = (id, x, y = 0, phase = 'Player') => {
    const unitActor = { ...actor, id, uuid: `Actor.${id}`, name: id, flags: {}, items: new Map(), effects: [],
      system: structuredClone(actor.system) };
    const unitDoc = { ...doc, id, uuid: `Scene.map.Token.${id}`, name: id, actor: unitActor, flags: {}, x, y };
    const unit = { id, name: id, actor: unitActor, document: unitDoc };
    const member = { ...entry, id: `${id}-entry`, actor: unitActor, token: unitDoc, flags: {}, initiative: 7 };
    scene.tokens.push(unitDoc);
    canvas.tokens.placeables.push(unit);
    combat.combatants.push(member);
    phases.assignments[member.id] = phase;
    return { token: unit, actor: unitActor, doc: unitDoc, entry: member };
  };
  const activate = unit => {
    combat.flags[SYSTEM].activeUnit = { id: `${unit.id}-entry`, round: phases.round, type: phases.types[phases.index] };
  };
  const tile = (key, x, y = 0, extra = {}) => {
    const tile = { id: `tile${scene.tiles.length}`, x, y, width: 100, height: 100,
      sort: scene.tiles.length, rotation: 0, hidden: false, flags: { [SYSTEM]: { terrain: key } }, ...extra };
    scene.tiles.push(tile);
    return tile;
  };
  const path = (...points) => points.map(([x, y = 0]) => ({ x, y }));
  const move = points => resolveAuthoritativeMovement(token, points, movementState(token).turnKey, game.user);
  return { scene, actor, doc, token, entry, phases, combat, gm, player, warnings, messages, tile, path, move, call, addUnit, activate,
    reject: value => { rejectMove = value; }, rewrite: value => { rewritePath = value; } };
}

function equipSkill(actor, key, type = 'passive', tags = []) {
  const skill = { id: key, name: key.replace(/-/g, ' '), type: 'skill',
    flags: { [SYSTEM]: { sourceId: `skill.${key}` } }, system: { type, tags } };
  actor.items.set(skill.id, skill);
  actor.system.skills.push(skill.id);
  return skill;
}

function postRequest(doc, key, option = 0) {
  return { kind: 'postCombat', key, targetId: null, pendingId: pendingMovement(doc)?.id,
    turnKey: rescueTurnKey(doc), option };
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
  },
  'Rescue picks up one adjacent unit, preserves its encounter record, and blocks its actions and movement': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    const originalEntry = ally.entry;
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    assert.equal(carriedUnit(f.doc), ally.doc);
    assert.equal(ally.doc.hidden, true);
    assert.equal(f.combat.combatants.find(entry => entry.id === ally.entry.id), originalEntry);
    assert.equal(f.phases.assignments[ally.entry.id], 'Player');
    assert.equal(ally.entry.initiative, 7);
    assert.throws(() => availableWholeAction(ally.token), /being carried/);
    assert.throws(() => assertRescueAvailable(ally.doc), /being carried/);
    game.combat = null;
    assert.throws(() => validateTransform(ally.token), /being carried/);
    await assert.rejects(requestEquipment(ally.token, ''), /being carried/);
    game.combat = f.combat;
    assert.equal(await ally.doc.move(f.path([100], [200])), false);
    assert.equal(ally.doc.x, 100);
    assert.throws(() => availableWholeAction(f.token), /whole action/);
    assert.ok(availableWholeAction(f.token, true, true, true));
    const other = f.addUnit('other', 0, 100);
    await assert.rejects(resolveAuthoritativeRescue(f.token, other.token, 'rescue', f.gm), /whole action/);
  },
  'Rescue rejects equal Aid/Con, distant targets and nested carriers before spending actions': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    ally.actor.system.size = 'large';
    await assert.rejects(resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm), /must be greater/);
    assert.equal(f.entry.flags[SYSTEM], undefined);
    ally.actor.system.size = 'medium'; ally.doc.x = 200;
    await assert.rejects(resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm), /adjacent/);
    ally.doc.x = 100;
    const third = f.addUnit('third', 200);
    ally.doc.flags[SYSTEM] = { rescue: { carrying: third.doc.id } };
    third.doc.flags[SYSTEM] = { rescue: { carriedBy: ally.doc.id, previousHidden: false } };
    await assert.rejects(resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm), /carrying someone/);
    assert.equal(f.entry.flags[SYSTEM], undefined);
  },
  'Drop places the passenger without movement spending and keeps it inactive until the following round': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    f.phases.round = 2; f.activate(f.token);
    f.doc.x = 500; f.doc.y = 500;
    const before = ally.doc.flags[SYSTEM].movement;
    await assert.rejects(resolveAuthoritativeRescue(f.token, null, 'drop', f.gm, { x: 700, y: 500 }), /adjacent square/);
    assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
    await resolveAuthoritativeRescue(f.token, null, 'drop', f.gm, { x: 500, y: 600 });
    assert.deepEqual([ally.doc.x, ally.doc.y, ally.doc.hidden, isCarried(ally.doc)], [500, 600, false, false]);
    assert.equal(carriedUnit(f.doc), null);
    assert.equal(ally.doc.flags[SYSTEM].movement, before);
    assert.ok(rescueRecovery(ally.doc));
    assert.throws(() => assertRescueAvailable(ally.doc), /next turn/);
    await finishUnitTurn(f.token);
    await assert.rejects(resolveAuthoritativeActivation(ally.token, f.gm), /next turn/);
    assert.equal(ally.entry.flags[SYSTEM].endedTurn.round, 2);
    f.phases.round = 3;
    assert.equal(rescueRecovery(ally.doc), false);
    await resolveAuthoritativeActivation(ally.token, f.gm);
    assert.equal(f.combat.flags[SYSTEM].activeUnit.id, ally.entry.id);
  },
  'Take transfers the passenger from an adjacent ally and spends only the recipient half action': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    const recipient = f.addUnit('recipient', 0, 100);
    ally.doc.hidden = true;
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    await finishUnitTurn(f.token);
    f.activate(recipient.token);
    await resolveAuthoritativeRescue(recipient.token, f.token, 'take', f.gm);
    assert.equal(carriedUnit(recipient.doc), ally.doc);
    assert.equal(carriedUnit(f.doc), null);
    assert.equal(ally.doc.hidden, true);
    assert.equal(recipient.entry.flags[SYSTEM].halfActions.count, 1);
    assert.equal(recipient.entry.flags[SYSTEM].wholeAction, undefined);
    assert.equal(f.entry.flags[SYSTEM].endedTurn.round, 1);
    assert.deepEqual(f.messages.at(-1).whisper, ['gm']);
    await resolveAuthoritativeRescue(recipient.token, null, 'drop', f.gm, { x: 100, y: 100 });
    assert.equal(isCarried(ally.doc), false);
    assert.equal(ally.doc.hidden, true);
    assert.equal(recipient.entry.flags[SYSTEM].wholeAction.round, 1);
  },
  'Drop excludes occupied squares, impassable terrain, walls and out-of-scene spaces': async () => {
    const f = fixture();
    f.doc.x = 100; f.doc.y = 100;
    const ally = f.addUnit('ally', 200, 100);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    f.scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 300, sceneHeight: 300 };
    f.addUnit('blocker', 0, 100);
    f.tile('wall', 100, 0);
    f.doc.object = { checkCollision: point => point.x > 200 };
    assert.deepEqual(rescueDropSpaces(f.doc), [{ x: 100, y: 200 }]);
    f.scene.dimensions.sceneHeight = 200;
    assert.deepEqual(rescueDropSpaces(f.doc), []);
  },
  'Zero HP automatically drops a passenger, with an explicit same-square fallback when surrounded': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    await f.actor.update({ 'system.resources.hp.value': 0 });
    await new Promise(setImmediate);
    assert.equal(carriedUnit(f.doc), null);
    assert.equal(isCarried(ally.doc), false);
    assert.equal(Math.abs(ally.doc.x) + Math.abs(ally.doc.y), 100);
    assert.ok(f.messages.some(message => /automatically dropped/.test(message.content)));
    f.actor.system.resources.hp.value = 15; f.phases.round = 2; f.activate(f.token);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    for (const [index, [x, y]] of [[-100, 0], [100, 0], [0, -100], [0, 100]].entries()) f.addUnit(`block${index}`, x, y);
    f.actor.system.resources.hp.value = 0;
    await autoDropRescuedUnit(f.doc);
    assert.deepEqual([ally.doc.x, ally.doc.y, ally.doc.hidden], [0, 0, false]);
    assert.ok(f.warnings.some(text => /fallen rescuer's space/.test(text)));
  },
  'Carrying affects both combat directions, Savior and Shining Armor waive penalties, and Defender is conditional': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    const foe = f.addUnit('foe', 300, 0, 'Enemy');
    const skill = (key, name, tags = []) => {
      f.actor.items.set(key, { name, system: { type: 'passive', tags } });
      f.actor.system.skills.push(key);
    };
    skill('defender', 'Defender', ['condition:rescuing', 'grant:def:+2', 'grant:res:+2']);
    const forecast = () => {
      const attacker = buildUnitProfile(f.actor);
      const defender = buildUnitProfile(foe.actor);
      attacker.derived.hit = defender.derived.avoid;
      defender.derived.hit = attacker.derived.avoid;
      return buildForecast({ attacker, defender, context: rescueCombatContext(f.doc, foe.doc) });
    };
    assert.equal(forecast().attacker.mods.stats.def, 0);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    assert.deepEqual([forecast().attacker.mode, forecast().defender.mode], ['disadvantage', 'advantage']);
    assert.equal(forecast().attacker.mods.stats.def, 2);
    assert.equal(forecast().attacker.mods.stats.res, 2);
    skill('savior', 'Savior');
    assert.deepEqual([forecast().attacker.mode, forecast().defender.mode], ['normal', 'normal']);
    f.actor.system.skills = f.actor.system.skills.filter(key => key !== 'savior');
    skill('shining-armor', 'Shining Armor');
    ally.actor.system.resources.hp.value = 3;
    assert.equal(forecast().attacker.mode, 'normal');
    ally.actor.system.resources.hp.value = 4;
    assert.equal(forecast().attacker.mode, 'disadvantage');
    const both = rescueCombatContext(f.doc, foe.doc);
    both.defenderRescuePenalty = true;
    const a = buildUnitProfile(f.actor), b = buildUnitProfile(foe.actor);
    a.derived.hit = b.derived.avoid; b.derived.hit = a.derived.avoid;
    assert.equal(buildForecast({ attacker: a, defender: b, context: both }).attacker.mode, 'normal');
  },
  'Rescue allows Canter after the action, while Deliverer movement applies only when carrying': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    f.actor.system.skills = ['canter', 'deliverer'];
    f.actor.items.set('canter', { name: 'Canter', system: { type: 'passive' } });
    f.actor.items.set('deliverer', { name: 'Deliverer', system: { type: 'passive' } });
    assert.equal(movementState(f.token).total, 5);
    await resolveAuthoritativeRescue(f.token, ally.token, 'rescue', f.gm);
    assert.equal(movementState(f.token).canter, true);
    await f.move(f.path([0], [200]));
    assert.equal(movementState(f.token).remaining, 0);
    f.phases.round = 2; f.activate(f.token);
    assert.equal(movementState(f.token).total, 7);
    await resolveAuthoritativeRescue(f.token, null, 'drop', f.gm, { x: 200, y: 100 });
    f.phases.round = 3; f.activate(f.token);
    assert.equal(movementState(f.token).total, 5);
  },
  'A phase containing only carried units is skipped without losing their assignments': async () => {
    const f = fixture();
    const foe = f.addUnit('foe', 100, 0, 'Enemy');
    await resolveAuthoritativeRescue(f.token, foe.token, 'rescue', f.gm);
    await advanceUnitPhase(f.combat);
    assert.deepEqual([f.phases.assignments[foe.entry.id], f.combat.flags[SYSTEM].phases.index,
      f.combat.flags[SYSTEM].phases.round], ['Enemy', 0, 2]);
  },
  'Action movement skills move the right tokens, spend one action, and preserve both movement budgets': async () => {
    const cases = { shove: [500, 700], smite: [500, 800], 'draw-back': [400, 500],
      pivot: [700, 600], reposition: [500, 400] };
    for (const [key, expected] of Object.entries(cases)) {
      const f = fixture();
      f.doc.x = 500; f.doc.y = 500;
      const ally = f.addUnit('ally', 600, 500);
      equipSkill(f.actor, key, 'action');
      const budget = { encounterId: f.combat.id, round: 1, type: 'Player', used: 3, canterUsed: 0 };
      f.doc.flags[SYSTEM] = { movement: { ...budget } };
      ally.doc.flags[SYSTEM] = { movement: { ...budget, used: 5 } };
      ally.entry.flags[SYSTEM] = { endedTurn: { round: 1, type: 'Player' } };
      await resolveAuthoritativeActionSkill(f.token, ally.token, [key], f.gm);
      assert.deepEqual([f.doc.x, ally.doc.x], expected, key);
      assert.deepEqual([f.doc.y, ally.doc.y], [500, 500], key);
      assert.deepEqual([movementState(f.token).used, movementState(ally.token).used], [3, 5], key);
      assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1, key);
      assert.equal(f.messages.length, 1, key);
    }
  },
  'Smite falls back to one space for a blocked second square and never spends an action for a blocked first square': async () => {
    for (const blockFirst of [false, true]) {
      const f = fixture();
      f.doc.x = 500;
      const ally = f.addUnit('ally', 600);
      equipSkill(f.actor, 'smite', 'action');
      f.tile('wall', blockFirst ? 700 : 800);
      if (blockFirst) {
        await assert.rejects(resolveAuthoritativeActionSkill(f.token, ally.token, ['smite'], f.gm), /terrain/);
        assert.equal(ally.doc.x, 600);
        assert.equal(f.entry.flags[SYSTEM], undefined);
      } else {
        await resolveAuthoritativeActionSkill(f.token, ally.token, ['smite'], f.gm);
        assert.equal(ally.doc.x, 700);
      }
    }
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    equipSkill(f.actor, 'smite', 'action');
    ally.doc.object = { checkCollision: point => point.x > 300 };
    await resolveAuthoritativeActionSkill(f.token, ally.token, ['smite'], f.gm);
    assert.equal(ally.doc.x, 200);
  },
  'Displacement checks intermediate terrain, native walls, occupancy, bounds and the moved unit movement type': async () => {
    const f = fixture();
    f.doc.x = 500;
    const ally = f.addUnit('ally', 600);
    equipSkill(f.actor, 'reposition', 'action');
    f.doc.object = { checkCollision: () => false };
    ally.doc.object = { checkCollision: (_point, options) => options.origin.x === 650 };
    await assert.rejects(resolveAuthoritativeActionSkill(f.token, ally.token, ['reposition'], f.gm), /wall/);
    assert.equal(f.entry.flags[SYSTEM], undefined);
    ally.doc.object = { checkCollision: () => false };
    f.tile('water', 500);
    await assert.rejects(resolveAuthoritativeActionSkill(f.token, ally.token, ['reposition'], f.gm), /terrain/);
    ally.actor.system.movementType = 'flier';
    const blocker = f.addUnit('blocker', 400);
    await assert.rejects(resolveAuthoritativeActionSkill(f.token, ally.token, ['reposition'], f.gm), /occupied/);
    blocker.doc.x = 900;
    f.scene.dimensions = { sceneX: 500, sceneY: 0, sceneWidth: 1000, sceneHeight: 1000 };
    await assert.rejects(resolveAuthoritativeActionSkill(f.token, ally.token, ['reposition'], f.gm), /outside/);
    delete f.scene.dimensions;
    await resolveAuthoritativeActionSkill(f.token, ally.token, ['reposition'], f.gm);
    assert.equal(ally.doc.x, 400);
    assert.equal(ally.actor.system.terrain, 'plain');
  },
  'Large-token Lunge validates every crossed square before swapping either unit': async () => {
    const f = fixture();
    f.doc.x = 500; f.doc.y = 500; f.doc.width = 2;
    const foe = f.addUnit('foe', 700, 500, 'Enemy');
    foe.doc.width = 1;
    equipSkill(f.actor, 'lunge', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['lunge']);
    f.tile('water', 600, 500);
    await assert.rejects(resolveMovementSkill(f.token, postRequest(f.doc, 'lunge'), f.gm), /terrain/);
    assert.deepEqual([f.doc.x, foe.doc.x], [500, 700]);
    foe.actor.system.movementType = 'flier';
    await resolveMovementSkill(f.token, postRequest(f.doc, 'lunge'), f.gm);
    assert.deepEqual([f.doc.x, foe.doc.x], [600, 500]);
  },
  'Legacy post-combat movement remains usable only on the active native turn': async () => {
    const f = fixture();
    f.combat.flags = {}; f.combat.round = 1;
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600);
    equipSkill(f.actor, 'hit-and-run', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    const request = postRequest(f.doc, 'hit-and-run');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const menu = Object.assign(Object.create(HolActionMenu.prototype), { token: f.token });
    assert.equal((await menu._prepareContext()).canResolvePostMovement, true);
    f.combat.combatant = foe.entry;
    assert.equal((await menu._prepareContext()).canResolvePostMovement, false);
    await assert.rejects(resolveMovementSkill(f.token, request, f.gm), /during this unit/);
    f.combat.combatant = f.entry;
    await resolveMovementSkill(f.token, request, f.gm);
    assert.equal(f.doc.x, 400);
  },
  'Declared movement Strategies cost no Charge, work after actions are spent, and resolve once in any order': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    const keys = ['hit-and-run', 'lunge', 'knock-back', 'drag-back'];
    for (const key of keys) equipSkill(f.actor, key, 'strategy');
    f.actor.system.charge = 0;
    assert.equal(availableCombatStrategies(buildUnitProfile(f.actor)).length, 4);
    assert.deepEqual(validateCombatStrategies(buildUnitProfile(f.actor), keys), { strategies: keys, cost: 0 });
    f.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
    await offerPostCombatMovement(f.doc, foe.doc, keys);
    await assert.rejects(resolveMovementSkill(f.token, { ...postRequest(f.doc, 'lunge'), pendingId: 'stale' }, f.gm), /window has ended/);
    for (const key of ['knock-back', 'hit-and-run', 'drag-back', 'lunge']) {
      const request = postRequest(f.doc, key);
      await resolveMovementSkill(f.token, request, f.gm);
      await assert.rejects(resolveMovementSkill(f.token, request, f.gm), /once|window has ended/);
    }
    assert.deepEqual([f.doc.x, foe.doc.x], [400, 600]);
    assert.equal(pendingMovement(f.doc), null);
    assert.equal(movementState(f.token).used, 0);
    assert.equal(movementState(foe.token).used, 0);
    assert.equal(f.actor.system.charge, 0);
  },
  'The forecast and actual combat resolution open usable declared movement choices after spending the attack action': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    const keys = ['hit-and-run', 'lunge', 'knock-back', 'drag-back'];
    for (const key of keys) equipSkill(f.actor, key, 'strategy');
    f.actor.system.weaponProficiency = 'sword';
    f.actor.system.inventory = { equipped: 'sword', weapons: ['sword'], items: [] };
    f.actor.items.set('sword', { id: 'sword', name: 'Iron Sword', type: 'weapon',
      system: { weaponGroup: 'sword', might: 1 } });
    const previous = { roll: globalThis.Roll, config: globalThis.CONFIG, handlebars: foundry.applications.handlebars };
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 1 })) }]; return this; }
    };
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    foundry.applications.handlebars = { renderTemplate: async () => 'combat result' };
    try {
      const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
      const forecast = Object.assign(Object.create(HolCombatForecast.prototype),
        { attackerToken: f.token, defenderToken: foe.token, _strategies: [] });
      assert.deepEqual((await forecast._prepareContext()).strategies.map(skill => skill.key).sort(), [...keys].sort());
      await resolveAuthoritativeCombat(f.token, foe.token, f.gm, keys);
      assert.deepEqual(pendingMovement(f.doc).skills, keys);
      assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
      await resolveMovementSkill(f.token, postRequest(f.doc, 'hit-and-run'), f.gm);
      assert.equal(f.doc.x, 400);
      assert.deepEqual(pendingMovement(f.doc).skills, keys.filter(key => key !== 'hit-and-run'));
    } finally {
      globalThis.Roll = previous.roll; globalThis.CONFIG = previous.config;
      foundry.applications.handlebars = previous.handlebars;
    }
  },
  'Selecting Lunge in the attack forecast automatically offers and completes the swap after hits or misses': async () => {
    for (const result of [1, 20]) {
      const f = fixture();
      f.doc.x = 500;
      const foe = f.addUnit('foe', 600, 0, 'Enemy');
      equipSkill(f.actor, 'lunge', 'strategy');
      f.actor.system.weaponProficiency = 'sword';
      f.actor.system.inventory = { equipped: 'sword', weapons: ['sword'], items: [] };
      f.actor.items.set('sword', { id: 'sword', name: 'Iron Sword', type: 'weapon',
        system: { weaponGroup: 'sword', might: 1 } });
      const previous = { roll: globalThis.Roll, config: globalThis.CONFIG,
        handlebars: foundry.applications.handlebars, dialog: foundry.applications.api.DialogV2 };
      globalThis.Roll = class {
        constructor(formula) { this.count = Number.parseInt(formula, 10); }
        async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result })) }]; return this; }
      };
      globalThis.CONFIG = { sounds: { dice: 'dice' } };
      foundry.applications.handlebars = { renderTemplate: async () => 'combat result' };
      let prompts = 0;
      foundry.applications.api.DialogV2 = { wait: async options => {
        prompts++;
        assert.match(options.window.title, /Post-Combat Movement/);
        assert.match(options.content, /lunge.*Hero to \(6, 0\); foe to \(5, 0\)/);
        assert(options.buttons.some(button => button.action === 'move'));
        return 'lunge:0';
      } };
      const moved = new Promise(resolve => Hooks.on('createChatMessage', message => {
        if (message.content?.includes('used lunge')) resolve();
      }));
      registerPostCombatMovementPrompts();
      try {
        const { default: HolCombatForecast } = await import('../modules/combat/forecast.ts');
        const forecast = Object.assign(Object.create(HolCombatForecast.prototype),
          { attackerToken: f.token, defenderToken: foe.token, _strategies: ['lunge'], _techniques: [],
            async close() { this.closed = true; } });
        assert.equal((await forecast._prepareContext()).strategies.find(skill => skill.key === 'lunge').selected, true);
        await HolCombatForecast._onFight.call(forecast);
        const combatRequest = f.messages.find(message => message.flags?.[SYSTEM]?.combatRequest);
        assert.equal(await combatRequest.completed, 'deleted');
        await moved;
        assert.equal(prompts, 1);
        assert.deepEqual([f.doc.x, foe.doc.x], [600, 500]);
        assert.equal(pendingMovement(f.doc), null);
        assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
        assert.equal(movementState(f.token).used, 0);
        assert.equal(movementState(foe.token).used, 0);
        assert.equal(foe.actor.system.resources.hp.value < 15, result === 20);
      } finally {
        globalThis.Roll = previous.roll; globalThis.CONFIG = previous.config;
        foundry.applications.handlebars = previous.handlebars;
        foundry.applications.api.DialogV2 = previous.dialog;
      }
    }
  },
  'The movement prompt opens only on the requesting player client and sends enemy swaps through authenticated GM authority': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    equipSkill(f.actor, 'lunge', 'strategy');
    f.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
    const previous = foundry.applications.api.DialogV2;
    let prompts = 0;
    foundry.applications.api.DialogV2 = { wait: async () => { prompts++; return 'lunge:0'; } };
    registerPostCombatMovementPrompts();
    try {
      await offerPostCombatMovement(f.doc, foe.doc, ['lunge'], f.player.id);
      assert.equal(prompts, 0, 'GM must not receive the player follow-up');
      assert.equal(pendingMovement(f.doc).userId, f.player.id);
      game.user = f.player; f.gm.isSelf = false;
      const sent = new Promise(resolve => Hooks.on('createChatMessage', message => {
        if (message.flags?.[SYSTEM]?.movementSkillRequest) resolve(message);
      }));
      const changes = { flags: { [SYSTEM]: { postCombatMovement: f.doc.flags[SYSTEM].postCombatMovement } } };
      f.call('updateToken', f.doc, changes);
      f.call('updateToken', f.doc, changes);
      const message = await sent;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(prompts, 1, 'repeated hooks must not duplicate an open prompt');
      assert.deepEqual([f.doc.x, foe.doc.x], [500, 600], 'player must not directly move the enemy');
      assert.deepEqual(message.whisper, [f.gm.id, f.player.id]);
      game.user = f.gm; f.gm.isSelf = true;
      f.call('createChatMessage', message, {}, f.player.id);
      assert.equal(await message.completed, 'deleted');
      assert.deepEqual([f.doc.x, foe.doc.x], [600, 500]);
      assert.equal(pendingMovement(f.doc), null);
    } finally { foundry.applications.api.DialogV2 = previous; }
  },
  'Post-combat prompts explain blocked swaps, preserve Later choices and skip safely from shared sheet actions': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    equipSkill(f.actor, 'lunge', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['lunge']);
    const previous = foundry.applications.api.DialogV2;
    try {
      f.doc.object = { checkCollision: () => true };
      foundry.applications.api.DialogV2 = { wait: async options => {
        assert.match(options.content, /wall blocks/);
        assert(!options.buttons.some(button => button.action === 'move'));
        return 'later';
      } };
      await promptPostCombatMovement(f.token);
      assert.ok(pendingMovement(f.doc));
      f.doc.object = { checkCollision: () => false };
      equipSkill(foe.actor, 'gm.stalwart-guard', 'passive', ['immune:forcedMovement']);
      foundry.applications.api.DialogV2 = { wait: async options => {
        assert.match(options.content, /Stalwart Guard/);
        assert(!options.buttons.some(button => button.action === 'move'));
        return 'skip';
      } };
      await promptPostCombatMovement(f.token);
      assert.equal(pendingMovement(f.doc), null);
      assert.deepEqual([f.doc.x, foe.doc.x], [500, 600]);
      foe.actor.system.skills = [];
      await offerPostCombatMovement(f.doc, foe.doc, ['lunge']);
      foundry.applications.api.DialogV2 = { wait: async () => 'lunge:0' };
      const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
      const panel = Object.assign(Object.create(HolActionMenu.prototype), { token: f.token });
      await HolActionMenu._onMovementSkill.call(panel, {}, { dataset: { skillKey: 'lunge' } });
      assert.deepEqual([f.doc.x, foe.doc.x], [600, 500]);
      assert.equal(pendingMovement(f.doc), null);
    } finally { foundry.applications.api.DialogV2 = previous; }
  },
  'Multiple post-combat declarations reopen with current destinations and resolve in the chosen order': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    for (const skill of ['lunge', 'knock-back']) equipSkill(f.actor, skill, 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['lunge', 'knock-back']);
    const previous = foundry.applications.api.DialogV2;
    let prompts = 0;
    foundry.applications.api.DialogV2 = { wait: async options => {
      prompts++;
      if (prompts === 1) return 'knock-back:0';
      assert.equal(prompts, 2);
      assert(!options.content.includes('value="knock-back:0"'));
      assert.match(options.content, /Hero to \(6, 0\)/);
      return 'lunge:0';
    } };
    try {
      await promptPostCombatMovement(f.token);
      assert.equal(prompts, 2);
      assert.deepEqual([f.doc.x, foe.doc.x], [600, 700]);
      assert.equal(pendingMovement(f.doc), null);
    } finally { foundry.applications.api.DialogV2 = previous; }
  },
  'Post-combat movement also works without a tracker and ordinary free movement forfeits remaining choices': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600);
    game.combat = null;
    equipSkill(f.actor, 'hit-and-run', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const menu = Object.assign(Object.create(HolActionMenu.prototype), { token: f.token });
    assert.equal((await menu._prepareContext()).canResolvePostMovement, true);
    await resolveMovementSkill(f.token, postRequest(f.doc, 'hit-and-run'), f.gm);
    assert.equal(f.doc.x, 400);
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    assert.ok(pendingMovement(f.doc));
    assert.equal(await f.doc.move(f.path([400], [300])), true);
    assert.equal(pendingMovement(f.doc), null);
    assert.equal(f.doc.flags[SYSTEM].postCombatMovement, null);
  },
  'Lunge swaps adjacent enemies, ranged diagonal movement offers directions, and Stalwart Guard blocks enemy displacement only': async () => {
    for (const key of ['lunge', 'knock-back', 'drag-back']) {
      const f = fixture();
      f.doc.x = 500; f.doc.y = 500;
      const foe = f.addUnit('foe', 600, 500, 'Enemy');
      equipSkill(f.actor, key, 'strategy');
      equipSkill(foe.actor, 'gm.stalwart-guard', 'passive', ['immune:forcedMovement']);
      await offerPostCombatMovement(f.doc, foe.doc, [key]);
      await assert.rejects(resolveMovementSkill(f.token, postRequest(f.doc, key), f.gm), /Stalwart Guard/);
      assert.deepEqual([f.doc.x, foe.doc.x], [500, 600]);
      assert.deepEqual(pendingMovement(f.doc).skills, [key]);
      foe.actor.system.skills = [];
      await resolveMovementSkill(f.token, postRequest(f.doc, key), f.gm);
      if (key === 'lunge') assert.deepEqual([f.doc.x, foe.doc.x], [600, 500]);
    }
    const f = fixture();
    f.doc.x = 500; f.doc.y = 500;
    const foe = f.addUnit('foe', 700, 700, 'Enemy');
    equipSkill(foe.actor, 'gm.stalwart-guard', 'passive', ['immune:forcedMovement']);
    equipSkill(f.actor, 'hit-and-run', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    await resolveMovementSkill(f.token, postRequest(f.doc, 'hit-and-run', 1), f.gm);
    assert.deepEqual([f.doc.x, f.doc.y, foe.doc.x, foe.doc.y], [500, 400, 700, 700]);
    f.phases.assignments[foe.entry.id] = 'Player';
    f.actor.system.skills = [];
    equipSkill(f.actor, 'shove', 'action');
    foe.doc.x = 600; foe.doc.y = 400;
    await resolveAuthoritativeActionSkill(f.token, foe.token, ['shove'], f.gm);
    assert.equal(foe.doc.x, 700);
  },
  'Nihil prevents Strategy declarations and resolution; undeclared moves cannot be requested': async () => {
    const f = fixture();
    f.doc.x = 500;
    const foe = f.addUnit('foe', 600, 0, 'Enemy');
    equipSkill(f.actor, 'lunge', 'strategy');
    await offerPostCombatMovement(f.doc, foe.doc, ['lunge']);
    await assert.rejects(resolveMovementSkill(f.token, postRequest(f.doc, 'drag-back'), f.gm), /Declare this Strategy/);
    equipSkill(foe.actor, 'nihil');
    assert.deepEqual(availableCombatStrategies(buildUnitProfile(f.actor), buildUnitProfile(foe.actor)), []);
    assert.throws(() => validateCombatStrategies(buildUnitProfile(f.actor), ['lunge'], buildUnitProfile(foe.actor)), /unavailable/);
    await assert.rejects(resolveMovementSkill(f.token, postRequest(f.doc, 'lunge'), f.gm), /Nihil/);
    assert.equal(f.doc.x, 500);
  },
  'Escape Route and Wings of Mercy check half-HP thresholds, consume all Movement and leave actions unspent': async () => {
    for (const key of ['escape-route', 'wings-of-mercy']) {
      const f = fixture();
      const ally = f.addUnit('ally', 2000, 500);
      equipSkill(f.actor, key);
      f.actor.system.stats.hp = 16; ally.actor.system.stats.hp = 16;
      const subject = key === 'escape-route' ? f.actor : ally.actor;
      subject.system.resources.hp.value = 9;
      assert.throws(() => teleportDestinations(f.doc, ally.doc, key), /half HP/);
      subject.system.resources.hp.value = 8;
      f.tile('wall', 500);
      f.doc.object = { checkCollision: () => true };
      const point = teleportDestinations(f.doc, ally.doc, key)[0];
      await resolveMovementSkill(f.token, { kind: 'teleport', key, targetId: ally.doc.id, destination: point,
        turnKey: rescueTurnKey(f.doc) }, f.gm);
      assert.deepEqual([f.doc.x, f.doc.y], [point.x, point.y]);
      assert.deepEqual([movementState(f.token).used, movementState(f.token).remaining], [5, 0]);
      assert.equal(f.entry.flags[SYSTEM], undefined);
      assert.equal(availableWholeAction(f.token, true), f.entry);
      assert.throws(() => teleportDestinations(f.doc, ally.doc, key), /all movement/);
    }
  },
  'Guidance is borrowed from a nearby provider, uses provider Movement for range, and only moves Infantry or Armor': async () => {
    const f = fixture();
    f.doc.x = 500;
    const provider = f.addUnit('provider', 1000);
    provider.actor.system.movementType = 'flier';
    equipSkill(provider.actor, 'guidance');
    const reach = buildUnitProfile(provider.actor).derived.move;
    f.doc.x = provider.doc.x + reach * 100;
    assert.equal(guidanceAvailable(f.doc), true);
    f.doc.x += 100;
    assert.equal(guidanceAvailable(f.doc), false);
    assert.throws(() => teleportDestinations(f.doc, provider.doc, 'guidance'), /range/);
    f.doc.x = 500;
    for (const movementType of ['flier', 'cavalry']) {
      f.actor.system.movementType = movementType;
      assert.equal(guidanceAvailable(f.doc), false);
      assert.throws(() => teleportDestinations(f.doc, provider.doc, 'guidance'), /Infantry\/Armor/);
    }
    f.actor.system.movementType = 'armor';
    f.tile('wall', 900);
    const point = teleportDestinations(f.doc, provider.doc, 'guidance')[0];
    assert.notEqual(point.x, 900);
    await resolveMovementSkill(f.token, { kind: 'teleport', key: 'guidance', targetId: provider.doc.id, destination: point,
      turnKey: rescueTurnKey(f.doc) }, f.gm);
    assert.equal(movementState(f.token).remaining, 0);
    assert.equal(movementState(provider.token).used, 0);
    assert.equal(provider.entry.flags[SYSTEM], undefined);
  },
  'Post-combat windows expire on normal movement, Canter, Wait and phase changes, with an explicit Skip option': async () => {
    for (const ending of ['movement', 'canter', 'wait', 'phase', 'skip']) {
      const f = fixture();
      f.doc.x = 500;
      const foe = f.addUnit('foe', 600, 0, 'Enemy');
      equipSkill(f.actor, 'hit-and-run', 'strategy');
      await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
      const request = postRequest(f.doc, 'hit-and-run');
      if (ending === 'movement' || ending === 'canter') {
        if (ending === 'canter') {
          equipSkill(f.actor, 'canter');
          f.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
        }
        await f.move(f.path([500], [400]));
      } else if (ending === 'wait') await resolveAuthoritativeWait(f.token, f.gm);
      else if (ending === 'phase') f.phases.round++;
      else await resolveMovementSkill(f.token, postRequest(f.doc, 'skip'), f.gm);
      assert.equal(pendingMovement(f.doc), null, ending);
      await assert.rejects(resolveMovementSkill(f.token, request, f.gm), /turn changed|window has ended|ended its turn/);
    }
  },
  'The action panel exposes usable allied movement, equipped warps, borrowed Guidance and post-combat controls': async () => {
    const f = fixture();
    const provider = f.addUnit('provider', 100);
    equipSkill(provider.actor, 'guidance');
    equipSkill(f.actor, 'shove', 'action');
    equipSkill(f.actor, 'wings-of-mercy');
    equipSkill(f.actor, 'hit-and-run', 'strategy');
    const { default: HolActionMenu } = await import('../modules/combat/actionMenu.ts');
    const menu = Object.assign(Object.create(HolActionMenu.prototype), { token: f.token });
    let context = await menu._prepareContext();
    assert.equal(context.skills.find(skill => skill.id === 'shove').action.target, true);
    assert.equal(context.skills.find(skill => skill.id === 'wings-of-mercy').teleport, 'wings-of-mercy');
    assert.equal(context.skills.find(skill => skill.id === 'guidance').teleport, 'guidance');
    assert.equal(context.canTeleport, true);
    const foe = f.addUnit('foe', 300, 0, 'Enemy');
    f.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    context = await menu._prepareContext();
    assert.deepEqual([context.canAct, context.canTeleport, context.canWait, context.hasPostMovement], [false, false, true, true]);
    assert.equal(context.skills.find(skill => skill.id === 'hit-and-run').postCombat, 'hit-and-run');
  },
  'Player teleport and post-combat requests use authenticated GM authority and reject stale windows and non-owners': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 2000);
    equipSkill(f.actor, 'wings-of-mercy');
    ally.actor.system.resources.hp.value = 1;
    const request = { kind: 'teleport', key: 'wings-of-mercy', targetId: ally.doc.id,
      destination: teleportDestinations(f.doc, ally.doc, 'wings-of-mercy')[0], turnKey: rescueTurnKey(f.doc) };
    game.user = f.player; f.gm.isSelf = false; f.player.targets.add(ally.token);
    await requestMovementSkill(f.token, request);
    const message = f.messages[0];
    assert.equal(f.doc.x, 0);
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', message, {}, f.player.id);
    assert.equal(await message.completed, 'deleted');
    assert.equal(f.doc.x, request.destination.x);
    const foe = f.addUnit('foe', f.doc.x + 100, f.doc.y, 'Enemy');
    equipSkill(f.actor, 'hit-and-run', 'strategy');
    f.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
    await offerPostCombatMovement(f.doc, foe.doc, ['hit-and-run']);
    await assert.rejects(resolveMovementSkill(f.token, postRequest(f.doc, 'hit-and-run'), { id: 'stranger' }), /do not control/);
    game.user = f.player; f.gm.isSelf = false;
    await requestMovementSkill(f.token, postRequest(f.doc, 'hit-and-run'));
    const post = f.messages.at(-1);
    const before = f.doc.x;
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', post, {}, f.player.id);
    assert.equal(await post.completed, 'deleted');
    assert.equal(f.doc.x, before - 100);
  },
  'Player Rescue requests are authenticated and resolved by the active GM': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 100);
    game.user = f.player; f.gm.isSelf = false; f.player.targets.add(ally.token);
    await requestRescue(f.token, ally.token, 'rescue');
    assert.equal(isCarried(ally.doc), false);
    const message = f.messages[0];
    assert.equal(message.flags[SYSTEM].rescueRequest.action, 'rescue');
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', message, {}, f.player.id);
    assert.equal(await message.completed, 'deleted');
    assert.equal(carriedUnit(f.doc), ally.doc);
    assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
    f.phases.round = 2; f.activate(f.token);
    await assert.rejects(resolveAuthoritativeRescue(f.token, null, 'drop', { id: 'stranger' }, { x: 0, y: 100 }), /do not control/);
    game.user = f.player; f.gm.isSelf = false;
    await requestRescue(f.token, null, 'drop', { x: 0, y: 100 });
    const stale = f.messages.at(-1);
    f.phases.round = 3; f.activate(f.token);
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', stale, {}, f.player.id);
    assert.equal(await stale.completed, 'failed');
    assert.match(stale.content, /turn changed/);
    assert.equal(carriedUnit(f.doc), ally.doc);
  }
};

let passed = 0;
for (const [name, run] of Object.entries(tests)) {
  try { await run(); console.log(`  ok  ${name}`); passed++; }
  catch (error) { console.error(`  FAIL ${name}\n${error.stack}`); process.exitCode = 1; }
}
console.log(`\n${passed}/${Object.keys(tests).length} movement, terrain, rescue and movement-skill checks passed.`);
