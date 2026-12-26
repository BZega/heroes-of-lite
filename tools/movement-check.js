import assert from 'node:assert/strict';
import { gmMovementOverride, movementCost, movementResetReason, movementState, reachableMovement, registerMovementAutomation,
  resolveAuthoritativeMovement, resolveMovementReset, toggleMovementOverride } from '../modules/combat/movement.ts';
import { registerRangeOverlay, tacticalRange } from '../modules/combat/rangeOverlay.ts';
import { registerThreatOverlay, toggleThreatPhase } from '../modules/combat/threatOverlay.ts';
import { createTerrainTile, promptTerrainTile, promptRegionTerrain, TERRAIN_IMAGES, profileAtTargetCell, registerTerrainAutomation, syncSceneTerrain, syncTokenTerrain, terrainAtCell, terrainForToken } from '../modules/automation/terrain.ts';
import { registerCombatAuthority } from '../modules/combat/authority.ts';
import { statusEffectData } from '../modules/effects/statuses.ts';
import { autoDropRescuedUnit, registerRescueAutomation, rescueCombatContext, rescueDropSpaces, resolveAuthoritativeRescue } from '../modules/combat/rescue.ts';
import { assertRescueAvailable, carriedUnit, isCarried, rescueRecovery } from '../modules/combat/rescueState.ts';
import { availableWholeAction, finishUnitTurn, refreshUnit } from '../modules/combat/actionState.ts';
import { buildUnitProfile, terrainEffectsFor, terrainMoveCost } from '../modules/rules.ts';
import { buildForecast } from '../modules/combat/engine.ts';
import { evaluateSkills } from '../modules/combat/skillEffects.ts';
import { advanceUnitPhase } from '../modules/combat/phases.ts';
import { requestEquipment, requestRescue, requestMovementSkill, requestMovementReset, resolveAuthoritativeActionSkill, resolveAuthoritativeActivation, resolveAuthoritativeCombat, resolveAuthoritativeWait } from '../modules/combat/authority.ts';
import { validateTransform } from '../modules/combat/actions.ts';
import { guidanceAvailable, offerPostCombatMovement, pendingMovement, resolveMovementSkill, teleportDestinations } from '../modules/combat/skillMovement.ts';
import { rescueTurnKey } from '../modules/combat/rescue.ts';
import { availableCombatStrategies, validateCombatStrategies } from '../modules/combat/strategies.ts';
import { promptPostCombatMovement, registerPostCombatMovementPrompts } from '../modules/combat/movementPrompt.ts';
import { readFile } from 'node:fs/promises';
import { buildRefineIndex } from '../modules/refineIndex.ts';
import { promptStaffEffect, staffDestinations, staffEffects } from '../modules/combat/staff.ts';
import { requestStaffEffect, resolveAuthoritativeStaffEffect } from '../modules/combat/authority.ts';
import { boardCombatContext, boardSkillBenefits, recordCombatHistory } from '../modules/combat/boardSkills.ts';
import { resetMapCharge } from '../modules/combat/actions.ts';
import { keyKind, registerObjectInteractions, resolveObjectInteraction } from '../modules/mapObjects/interactions.ts';
import { createMapObject, linkedObjectWalls, syncObjectWalls } from '../modules/mapObjects/objects.ts';
import { landingError } from '../modules/combat/placement.ts';

const SYSTEM = 'heroes-of-lite';
const skillSeeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));

function seedSkill(actor, key) {
  const seed = skillSeeds.find(skill => skill.id === `skill.${key}`);
  assert.ok(seed, key);
  const item = equipSkill(actor, key, seed.type, seed.tags);
  item.name = seed.name;
  return item;
}

function arm(actor, group = 'sword', might = 6) {
  const item = { id: 'weapon', type: 'weapon', name: group, system: {
    weaponGroup: group, damageType: ['anima', 'light', 'dark', 'curse'].includes(group) ? 'magical' : 'physical',
    might, range: { min: 1, max: 7 }
  } };
  actor.items.set(item.id, item);
  actor.system.weaponProficiency = group;
  actor.system.inventory = { equipped: item.id, weapons: [item.id], items: [] };
  return item;
}

function liveForecast(a, b) {
  return buildForecast({ attacker: buildUnitProfile(a.actor), defender: buildUnitProfile(b.actor),
    distance: Math.abs(a.document.x - b.document.x) / 100 + Math.abs(a.document.y - b.document.y) / 100,
    context: boardCombatContext(a.document, b.document) });
}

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
  globalThis.Hooks = { on(name, fn) { const list = callbacks.get(name) ?? []; list.push(fn); callbacks.set(name, list); return list.length; },
    callAll: (name, ...args) => { call(name, ...args); } };
  const warnings = [];
  globalThis.ui = { notifications: { warn: text => warnings.push(text), error: text => warnings.push(text), info() {} } };
  const gm = { id: 'gm', isGM: true, isSelf: true, targets: new Set() };
  const player = { id: 'player', isGM: false, targets: new Set() };
  const scene = { id: 'map', flags: {}, grid: { size: 100, distance: 5, type: 1 }, tiles: [], regions: [], tokens: [],
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); },
    async updateEmbeddedDocuments(type, entries, operation = {}) {
      assert.equal(type, 'Token');
      const updates = entries.map(({ _id, ...changes }) => ({ doc: this.tokens.find(token => token.id === _id), changes }));
      for (const { doc, changes } of updates) {
        assert.ok(doc);
        if (!call('preUpdateToken', doc, changes, operation)) throw new Error('Token update rejected.');
      }
      for (const { doc, changes } of updates) assignPaths(doc, changes);
      for (const { doc, changes } of updates) call('updateToken', doc, changes, operation);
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
      // Foundry v13 runs position updates through the movement pipeline (preMoveToken) first.
      const destination = { x: changes.x ?? this.x, y: changes.y ?? this.y };
      if (('x' in changes || 'y' in changes) && (destination.x !== this.x || destination.y !== this.y)) {
        const movement = { origin: { x: this.x, y: this.y }, passed: { waypoints: [] }, destination };
        if (!call('preMoveToken', this, movement, operation)) return undefined;
      }
      return (await this.parent.updateEmbeddedDocuments('Token', [{ _id: this.id, ...changes }], operation))[0];
    },
    async setFlag(scope, key, value) { await this.update({ [`flags.${scope}.${key}`]: value }); },
    async move(path, operation = {}) {
      if (rejectMove) return false;
      const actual = rewritePath ?? path;
      if (!operation.constrainOptions?.ignoreWalls && this.object.checkCollision(actual.at(-1), {
        type: 'move', mode: 'any', origin: actual[0]
      })) return false;
      const movement = { origin: { x: this.x, y: this.y }, passed: { waypoints: actual }, destination: actual.at(-1) };
      if (!call('preMoveToken', this, movement, operation)) return false;
      const changes = { x: actual.at(-1).x, y: actual.at(-1).y,
        ...(actual.at(-1).elevation === undefined ? {} : { elevation: actual.at(-1).elevation }) };
      if (!call('preUpdateToken', this, changes, operation)) return false;
      assignPaths(this, changes);
      call('updateToken', this, changes, operation);
      call('moveToken', this, movement, operation);
      return true;
    }
  };
  const token = { id: doc.id, name: doc.name, actor, document: doc,
    get x() { return doc.x; }, get y() { return doc.y; },
    getSnappedPosition: point => ({ x: Math.round(point.x / 100) * 100, y: Math.round(point.y / 100) * 100 }) };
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
    const unit = { id, name: id, actor: unitActor, document: unitDoc,
      get x() { return unitDoc.x; }, get y() { return unitDoc.y; }, getSnappedPosition: token.getSnappedPosition };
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

async function staffFixture(refines) {
  const f = fixture();
  const seeds = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
  game.packs = []; game.packs.get = () => undefined;
  game.items = seeds.map(system => ({ id: system.id, name: system.name, type: 'refine', system }));
  await buildRefineIndex();
  const staff = { id: 'staff', name: 'Staff', type: 'weapon',
    system: { weaponGroup: 'staff', might: 5, range: { min: 1, max: 7 }, refines: refines.map(id => ({ id: `refine.${id}` })) } };
  f.actor.items.set(staff.id, staff);
  f.actor.system.weaponProficiency = 'staff';
  f.actor.system.inventory = { equipped: staff.id, weapons: [staff.id], items: [] };
  f.actor.system.charge = 5;
  return { ...f, staff };
}

function postRequest(doc, key, option = 0) {
  return { kind: 'postCombat', key, targetId: null, pendingId: pendingMovement(doc)?.id,
    turnKey: rescueTurnKey(doc), option };
}

async function withMapObjects(run) {
  const previous = { Actor: globalThis.Actor, Item: globalThis.Item, fromUuid: globalThis.fromUuid, foundry: globalThis.foundry,
    CONST: globalThis.CONST, Roll: globalThis.Roll, CONFIG: globalThis.CONFIG };
  class MapItem {
    constructor(source) { Object.assign(this, source); }
    toObject() { return structuredClone({ _id: this.id, name: this.name, type: this.type, img: '', system: this.system, flags: this.flags ?? {} }); }
  }
  let nextId = 0;
  globalThis.Item = MapItem;
  globalThis.CONST = { WALL_DOOR_TYPES: { DOOR: 1, SECRET: 2 }, WALL_DOOR_STATES: { CLOSED: 0, OPEN: 1, LOCKED: 2 } };
  globalThis.foundry = { utils: { randomID: () => `new${++nextId}` },
    applications: { handlebars: { renderTemplate: async () => 'combat result' } } };
  globalThis.CONFIG = { sounds: { dice: '' } };
  globalThis.Roll = class {
    constructor(formula) { this.count = Number(formula.match(/^\d+/)[0]); }
    async evaluate() { this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 10 })) }]; return this; }
  };
  const f = fixture();
  const itemCollection = items => {
    const collection = new Map(items);
    collection.map = fn => Array.from(collection.values(), item => fn(item.toObject ? item : new MapItem(item)));
    return collection;
  };
  f.actor.items = itemCollection([]);
  f.scene.tokens.get = id => f.scene.tokens.find(token => token.id === id);
  f.scene.walls = new Map();
  const updateActor = f.actor.update;
  f.actor.update = async function({ items, ...changes }) {
    if (items) this.items = itemCollection(items.map(item => [item._id, new MapItem({ ...item, id: item._id })]));
    await updateActor.call(this, changes);
  };
  const key = (kind = 'chest', uses = 2) => {
    const item = new MapItem({ id: `${kind}-key`, type: 'consumable', name: `Renamed ${kind} key`,
      system: { uses, range: '1' }, flags: { [SYSTEM]: { sourceId: `consumable.${kind}key` } } });
    f.actor.items.set(item.id, item); f.actor.system.inventory.items.push(item.id);
    return item;
  };
  const object = (kind = 'chest', x = 100, y = 0) => {
    const id = `object${f.scene.tokens.length}`;
    const actor = { ...f.actor, id, uuid: `Actor.${id}`, name: kind, type: 'mapObject', flags: {}, items: new Map(), effects: [],
      system: { kind, maxHP: 30, resources: { hp: { value: 30 } }, openState: 'closed', lootUuid: 'Item.reward', wallIds: '',
        terrainKey: 'forest', terrainPriority: 0, weaponUuid: '', ammo: 8 },
      update: updateActor };
    const doc = { ...f.doc, id, uuid: `Scene.map.Token.${id}`, name: kind, actor, x, y, flags: {}, disposition: 0, actorLink: false };
    const token = { id, name: kind, actor, document: doc };
    actor.token = doc;
    f.scene.tokens.push(doc); canvas.tokens.placeables.push(token);
    f.player.targets.add(token);
    return { actor, doc, token };
  };
  const door = (c = [100, 0, 100, 100], extra = {}) => {
    const id = `door${f.scene.walls.size}`;
    const wall = { id, parent: f.scene, c, door: 1, ds: 2, move: 1, sight: 20, light: 20, sound: 20, flags: {}, ...extra,
      async update(changes) {
        assignPaths(this, changes);
        for (const path of Object.keys(changes)) {
          if (path === `flags.${SYSTEM}.-=objectWall`) delete this.flags[SYSTEM].objectWall;
        }
      } };
    f.scene.walls.set(id, wall);
    return wall;
  };
  const reward = new MapItem({ id: 'reward', uuid: 'Item.reward', name: '<Treasure>', type: 'weapon',
    system: { might: 6, weaponGroup: 'sword', refines: [] }, flags: { [SYSTEM]: { sourceId: 'weapon.sword.iron' } } });
  globalThis.fromUuid = async uuid => uuid === reward.uuid ? reward : null;
  const request = (target, item = null) => ({ sceneId: f.scene.id, tokenId: f.token.id, targetId: target.id,
    targetType: target.actor ? 'chest' : 'door', method: item ? 'key' : 'steal', itemId: item?.id ?? '', turnKey: rescueTurnKey(f.doc) });
  try { await run({ ...f, key, object, door, reward, request }); }
  finally { for (const [name, value] of Object.entries(previous)) globalThis[name] = value; }
}

const tests = {
  'Reachable tiles use weighted terrain, legal detours, walls and allied transit without allied endpoints': () => {
    const f = fixture();
    f.scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 2000, sceneHeight: 2000 };
    f.tile('forest', 100);
    const has = (points, x, y = 0) => points.some(point => point.x === x && point.y === y);
    assert(!has(reachableMovement(f.token, f.doc, 2), 200));
    assert(has(reachableMovement(f.token, f.doc, 3), 200));
    f.tile('forest', 0, 100); f.tile('forest', 100, 100);
    assert.equal(movementCost(f.doc, f.path([0], [100, 100])), 3);
    assert(has(reachableMovement(f.token, f.doc, 3), 100, 100), 'diagonal ruler costs match actual movement');
    f.scene.tiles.length = 0;
    const ally = f.addUnit('ally', 100);
    assert(!has(reachableMovement(f.token, f.doc, 2), 100));
    assert(has(reachableMovement(f.token, f.doc, 2), 200));
    f.phases.assignments[ally.entry.id] = 'Enemy';
    assert(!has(reachableMovement(f.token, f.doc, 2), 200));
    seedSkill(f.actor, 'pass');
    assert(has(reachableMovement(f.token, f.doc, 2), 200));
    f.doc.object.checkCollision = () => true;
    assert.equal(reachableMovement(f.token, f.doc, 5).length, 1);
    const obstruct = fixture(), foe = obstruct.addUnit('guard', 200, 100, 'Enemy');
    seedSkill(foe.actor, 'obstruct');
    assert(has(reachableMovement(obstruct.token, obstruct.doc, 3), 200));
    assert(!has(reachableMovement(obstruct.token, obstruct.doc, 3), 300));
    foe.actor.system.resources.hp.value = 7;
    assert(has(reachableMovement(obstruct.token, obstruct.doc, 3), 300));
  },
  'Cavalry cannot cross tagged mountains and pays three movement for forest in both preview and movement': async () => {
    const f = fixture();
    f.actor.system.movementType = 'cavalry';
    f.scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 500, sceneHeight: 100 };
    f.tile('mountain', 100);
    assert(!reachableMovement(f.token, f.doc, 7).some(point => point.x === 100 || point.x === 200));
    await assert.rejects(f.move(f.path([0], [200])), /Mountain/);
    f.scene.tiles.length = 0;
    f.tile('forest', 100);
    assert.equal(movementCost(f.doc, f.path([0], [100])), 3);
    assert(!reachableMovement(f.token, f.doc, 2).some(point => point.x === 100));
    await f.move(f.path([0], [100]));
    assert.equal(movementState(f.token).used, 3);
    game.combat = null;
    f.tile('mountain', 200);
    assert.equal(f.call('preUpdateToken', f.doc, { x: 200 }, {}), false,
      'direct position updates outside combat cannot bypass terrain');
  },
  'Red range preserves minimum-range holes, includes outer reach and follows current position without shifting the blue origin': async () => {
    const f = fixture(), weapon = arm(f.actor);
    weapon.system.range = { min: 2, max: 3 };
    const has = (points, x, y = 0) => points.some(point => point.x === x && point.y === y);
    let range = tacticalRange(f.token);
    assert(!has(range.currentAttack, 100));
    assert(has(range.currentAttack, 200));
    assert(has(range.currentAttack, 300));
    assert(!has(range.currentAttack, 400));
    assert(has(range.movement, 500));
    assert(has(range.attack, 800));
    assert(!has(range.attack, 900));
    await f.move(f.path([0], [200]));
    range = tacticalRange(f.token);
    assert(has(range.movement, -500), 'blue remains anchored to the recorded start');
    assert(!has(range.movement, 700));
    assert(has(range.currentAttack, 0));
    assert(!has(range.currentAttack, 300));
    f.phases.index = 1;
    assert.doesNotThrow(() => tacticalRange(f.token), 'inactive selected units can still preview ranges');
  },
  'A unit that just joined without a phase does not break previews and cannot act until assigned': async () => {
    const f = fixture();
    const joined = f.addUnit('joined', 300);
    delete f.phases.assignments[joined.entry.id];
    assert.doesNotThrow(() => tacticalRange(f.token), 'other units still preview around the unassigned unit');
    assert.doesNotThrow(() => tacticalRange(joined.token));
    assert.throws(() => availableWholeAction(joined.token), /outside its unit type phase/);
    await f.move(f.path([0], [100]));
    assert.equal(f.doc.x, 100, 'assigned units keep moving normally');
  },
  'Staves preview green healing, red enemy reach wins overlaps, and Physic extends only healing beyond damage': async () => {
    const has = (points, x, y = 0) => points.some(point => point.x === x && point.y === y);
    let f = await staffFixture([]);
    let range = tacticalRange(f.token);
    assert(has(range.currentHeal, 100) && !has(range.currentHeal, 200), 'a plain staff heals adjacent allies');
    assert.deepEqual([range.attack, range.currentAttack], [[], []], 'staves cannot attack without Wrathful Staff');
    assert(range.heal.length > 0 && !range.heal.some(point => has(range.movement, point.x, point.y)));

    f = await staffFixture(['physic', 'shock']);
    range = tacticalRange(f.token);
    assert(has(range.currentAttack, 700) && !has(range.currentAttack, 800));
    assert.deepEqual([range.heal, range.currentHeal], [[], []], 'equal enemy reach covers all healing squares');

    f = await staffFixture(['physic']);
    f.staff.system.range = { min: 1, max: 2 };
    seedSkill(f.actor, 'wrathful-staff');
    range = tacticalRange(f.token);
    assert(has(range.currentAttack, 200) && !has(range.currentAttack, 300));
    assert(!has(range.currentHeal, 200) && has(range.currentHeal, 300) && has(range.currentHeal, 700) && !has(range.currentHeal, 800));
    assert(!range.heal.some(point => has(range.attack, point.x, point.y)), 'red and green never overlap');
    f.actor.effects.push({ id: 'silence', ...statusEffectData('silenced') });
    assert.equal(buildUnitProfile(f.actor).status.blocksMagic, true);
    assert.deepEqual(tacticalRange(f.token).currentHeal, [], 'Silenced units cannot use staff healing');

    const layers = new Map();
    f = await staffFixture(['physic']);
    canvas.interface = { grid: {
      addHighlightLayer(name) { layers.set(name, []); },
      destroyHighlightLayer(name) { layers.delete(name); },
      highlightPosition(name, point) { layers.get(name).push(point); }
    } };
    registerRangeOverlay();
    f.call('controlToken');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert(layers.get('hol-heal-current').some(point => point.x === 700 && point.y === 0 && point.color === 0x3fbf5f));
    assert(layers.get('hol-heal-outer').length > 0);
    assert.equal(layers.get('hol-attack-current').length, 0);
    f.call('canvasTearDown');
  },
  'Range preview does not reveal hidden occupants or traverse visibility-filtered squares': () => {
    const f = fixture();
    const hidden = f.addUnit('hidden', 100, 0, 'Enemy');
    hidden.doc.hidden = true;
    const has = (range, x) => range.movement.some(point => point.x === x && point.y === 0);
    assert(!has(tacticalRange(f.token), 100));
    game.user = f.player;
    assert(has(tacticalRange(f.token), 100));
    const range = tacticalRange(f.token, point => point.x <= 0);
    assert(!range.movement.some(point => point.x > 0));
    assert(!range.attack.some(point => point.x > 0));
  },
  'Reset restores the original position and budget, rejects stale/forged requests and never restores actions or HP': async () => {
    const f = fixture();
    f.doc.elevation = 10;
    assert.match(movementResetReason(f.token), /starting position/);
    await f.move(f.path([0], [200]));
    const key = movementState(f.token).turnKey;
    assert.deepEqual(f.doc.flags[SYSTEM].movement.origin, { x: 0, y: 0, elevation: 10 });
    await assert.rejects(resolveMovementReset(f.token, key, { x: 100, y: 0 }, f.gm), /changed/);
    await assert.rejects(resolveMovementReset(f.token, key, { x: 200, y: 0 }, f.player), /Only a GM/);
    f.entry.flags[SYSTEM] = { halfActions: { count: 1, round: 1, type: 'Player' } };
    await assert.rejects(resolveMovementReset(f.token, key, { x: 200, y: 0 }, f.gm), /actions?/);
    f.entry.flags = {};
    f.actor.system.resources.hp.value = 8;
    f.doc.flags[SYSTEM].postCombatMovement = { expired: true };
    await resolveMovementReset(f.token, key, { x: 200, y: 0 }, f.gm);
    assert.deepEqual([f.doc.x, f.doc.y, movementState(f.token).used, f.actor.system.resources.hp.value], [0, 0, 0, 8]);
    assert.equal(f.doc.flags[SYSTEM].postCombatMovement, null);
    assert.match(movementResetReason(f.token), /not used movement/);
    await f.move(f.path([0], [100]));
    f.addUnit('occupant', 0);
    await resolveMovementReset(f.token, key, { x: 100, y: 0 }, f.gm);
    assert.deepEqual([f.doc.x, f.doc.y, movementState(f.token).used], [0, 0, 0]);
    f.phases.round = 2;
    await assert.rejects(resolveMovementReset(f.token, key, { x: 0, y: 0 }, f.gm), /changed/);
  },
  'Reset returns to the recorded start despite new impassable terrain, walls and occupants': async () => {
    const f = fixture();
    f.doc.elevation = 20;
    await f.move(f.path([0], [200]));
    f.tile('wall', 0);
    assert.match(landingError(f.doc, { x: 0, y: 0 }), /terrain/);
    f.addUnit('occupant', 0);
    assert.match(landingError(f.doc, { x: 0, y: 0 }), /occupied/);
    f.doc.object.checkCollision = () => true;
    f.doc.elevation = 5;
    const update = f.doc.update, move = f.doc.move;
    const steps = [];
    let operation;
    f.doc.update = function(changes, options) {
      steps.push(changes[`flags.${SYSTEM}.movement`]?.used === 0 ? 'wipe' : 'other');
      return update.call(this, changes, options);
    };
    f.doc.move = function(path, options) { steps.push('move'); operation = options; return move.call(this, path, options); };
    await resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 0 }, f.gm);
    assert.deepEqual([f.doc.x, f.doc.y, f.doc.elevation, movementState(f.token).used], [0, 0, 20, 0]);
    assert.deepEqual(operation, { constrainOptions: { ignoreWalls: true, ignoreCost: true }, animate: false });
    assert.deepEqual(steps, ['wipe', 'move', 'wipe'], 'movement use is wiped, the unit returns, then use is wiped again');
  },
  'Reset retraces all recorded waypoints in reverse after multiple moves': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [100, 100]));
    await f.move(f.path([100, 100], [200, 100]));
    const steps = [], move = f.doc.move;
    f.doc.move = function(path, options) {
      steps.push([path.at(-1).x, path.at(-1).y]);
      return move.call(this, path, options);
    };
    f.doc.object.checkCollision = () => true;
    f.tile('wall', 100, 100);
    await resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 100 }, f.gm);
    assert.deepEqual(steps, [[100, 100], [100, 0], [0, 0]]);
    assert.equal(movementState(f.token).remaining, movementState(f.token).total);
  },
  'A reset that Foundry refuses restores the movement used instead of leaving it wiped': async () => {
    const f = fixture();
    await f.move(f.path([0], [200]));
    const used = movementState(f.token).used;
    Hooks.on('preUpdateToken', (_doc, changes) => ('x' in changes ? false : undefined));
    await assert.rejects(resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 0 }, f.gm));
    assert.deepEqual([f.doc.x, movementState(f.token).used], [200, used], 'the unit stays put with its movement used intact');
  },
  'An interrupted return keeps the unreversed route and original movement use': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [100, 100], [200, 100]));
    Hooks.on('preUpdateToken', (_doc, changes) => changes.x === 100 && changes.y === 0 ? false : undefined);
    await assert.rejects(resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 100 }, f.gm));
    assert.deepEqual([f.doc.x, f.doc.y, movementState(f.token).used], [100, 100, 3]);
    assert.deepEqual(movementState(f.token).budget.path.map(({ x, y }) => [x, y]), [[0, 0], [100, 0], [100, 100]]);
  },
  'A failed reset at the starting position preserves movement used and the recorded route': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [0]));
    f.reject(true);
    await assert.rejects(resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 0, y: 0 }, f.gm));
    assert.equal(movementState(f.token).used, 2);
    assert.deepEqual(movementState(f.token).budget.path.map(({ x, y }) => [x, y]), [[0, 0], [100, 0], [0, 0]]);
  },
  'A previously cleared movement budget can still return along its recorded route': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [200]));
    f.doc.flags[SYSTEM].movement.used = 0;
    assert.equal(movementResetReason(f.token), '');
    await resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 0 }, f.gm);
    assert.equal(f.doc.x, 0);
    assert.equal(movementState(f.token).remaining, movementState(f.token).total);
  },
  'Reset ignores terrain effects on intermediate return waypoints': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [200]));
    f.tile('forest', 100);
    const updates = [], update = f.actor.update;
    f.actor.update = async function(changes) {
      if ('system.terrain' in changes) updates.push(changes['system.terrain']);
      return update.call(this, changes);
    };
    await resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 200, y: 0 }, f.gm);
    assert(!updates.includes('forest'), 'the return path must not apply intermediate terrain');
    assert.equal(f.actor.system.terrain, 'plain');
  },
  'Players cannot request a reset, including through an old or forged GM request': async () => {
    const f = fixture();
    await f.move(f.path([0], [200]));
    game.user = f.player; f.gm.isSelf = false;
    await assert.rejects(requestMovementReset(f.token), /Only a GM/);
    assert.match(movementResetReason(f.token), /Only a GM/);
    const message = await ChatMessage.create({ flags: { [SYSTEM]: { movementRequest: {
      sceneId: f.scene.id, attackerId: f.token.id, path: [{ x: 200, y: 0 }, { x: 0, y: 0 }],
      turnKey: movementState(f.token).turnKey, reset: true, force: true
    } } } });
    assert.equal(f.doc.x, 200);
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', message, {}, f.player.id);
    assert.equal(await message.completed, 'failed');
    assert.deepEqual([f.doc.x, movementState(f.token).used], [200, 2]);
  },
  'Reset requires the active unit and is disabled after actions, including Swap and Wait': async () => {
    const f = fixture();
    await f.move(f.path([0], [100]));
    const key = movementState(f.token).turnKey, from = { x: 100, y: 0 };
    const ally = f.addUnit('ally', 200);
    f.activate(ally.token);
    assert.match(movementResetReason(f.token), /active unit/);
    await assert.rejects(resolveMovementReset(f.token, key, from, f.gm), /active unit/);
    f.activate(f.token);
    f.entry.flags[SYSTEM] = { halfActions: { round: 1, type: 'Player', count: 1 } };
    assert.match(movementResetReason(f.token), /action/);
    f.entry.flags = {};
    f.entry.flags[SYSTEM] = { movementResetBlocked: { round: 1, type: 'Player' } };
    assert.match(movementResetReason(f.token), /action/);
    await refreshUnit(f.token.document, true);
    await f.doc.setFlag(SYSTEM, 'movement', { encounterId: f.combat.id, round: 1, type: 'Player',
      used: 1, canterUsed: 0, origin: { x: 0, y: 0 }, path: [{ x: 0, y: 0 }, { x: 100, y: 0 }] });
    assert.equal(movementResetReason(f.token), '');
    f.entry.flags = {};
    equipSkill(f.actor, 'swap', 'action');
    await resolveAuthoritativeActionSkill(f.token, ally.token, ['swap'], f.gm);
    assert.match(movementResetReason(f.token), /action/);
    await assert.rejects(resolveMovementReset(f.token, key, { x: 200, y: 0 }, f.gm), /action/);
    f.entry.flags = {};
    await resolveAuthoritativeWait(f.token, f.gm);
    assert.match(movementResetReason(f.token), /active unit/);
  },
  'Movement returning to its origin can still be reset, and legacy turns cannot bypass action checks': async () => {
    const f = fixture();
    await f.move(f.path([0], [100], [0]));
    assert.equal(movementState(f.token).used, 2);
    assert.equal(movementResetReason(f.token), '');
    await resolveMovementReset(f.token, movementState(f.token).turnKey, { x: 0, y: 0 }, f.gm);
    assert.equal(movementState(f.token).used, 0);
    f.combat.flags = {}; f.combat.round = 1;
    await f.move(f.path([0], [100]));
    assert.match(movementResetReason(f.token), /configured encounter/);
  },
  'GM override is explicit and client-local, bypasses turn limits, and never exempts authoritative player movement': async () => {
    const f = fixture();
    assert.equal(gmMovementOverride(), false);
    toggleMovementOverride();
    try {
      f.phases.index = 1;
      assert.equal(await f.doc.move(f.path([0], [1400])), true);
      assert.equal(movementState(f.token).used, 0);
      game.user = f.player;
      assert.equal(gmMovementOverride(), false);
      assert.throws(() => toggleMovementOverride(), /Only a GM/);
      assert.equal(await f.doc.move(f.path([1400], [1500])), false);
      game.user = f.gm; f.phases.index = 0;
      await resolveAuthoritativeMovement(f.token, f.path([1400], [1500]), movementState(f.token).turnKey, f.player);
      assert.equal(movementState(f.token).used, 1);
    } finally { game.user = f.gm; if (gmMovementOverride()) toggleMovementOverride(); }
  },
  'Native grid highlights refresh on movement and clear on deselection and canvas teardown': async () => {
    const f = fixture();
    arm(f.actor).system.range = { min: 2, max: 2 };
    const layers = new Map();
    canvas.interface = { grid: {
      addHighlightLayer(name) { layers.set(name, []); },
      destroyHighlightLayer(name) { layers.delete(name); },
      highlightPosition(name, point) { layers.get(name).push(point); }
    } };
    registerRangeOverlay();
    f.call('controlToken');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert(layers.get('hol-movement').some(point => point.x === 100 && point.y === 0 && point.color === 0x3e8eff));
    assert(!layers.get('hol-attack-current').some(point => point.x === 100 && point.y === 0));
    assert(layers.get('hol-attack-current').some(point => point.x === 200 && point.y === 0 && point.color === 0xe64045));
    await f.move(f.path([0], [100]));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert(layers.get('hol-attack-current').some(point => point.x === 300 && point.y === 0));
    canvas.tokens.controlled = [];
    f.call('controlToken');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(layers.size, 0);
    f.call('controlToken'); f.call('canvasTearDown');
    f.call('refreshToken', f.token);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(layers.size, 0);
    canvas.tokens.controlled = [f.token];
    f.call('canvasReady');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert(layers.get('hol-attack-current').some(point => point.x === 300 && point.y === 0));
    f.call('canvasTearDown');
  },
  'Current attack highlights follow rendered animation steps immediately without moving the blue envelope': async () => {
    const f = fixture();
    arm(f.actor).system.range = { min: 2, max: 2 };
    const layers = new Map(), paints = new Map();
    canvas.interface = { grid: {
      addHighlightLayer(name) { layers.set(name, []); paints.set(name, (paints.get(name) ?? 0) + 1); },
      destroyHighlightLayer(name) { layers.delete(name); },
      highlightPosition(name, point) { layers.get(name).push(point); }
    } };
    registerRangeOverlay();
    f.call('controlToken');
    await new Promise(resolve => setTimeout(resolve, 80));
    const blue = structuredClone(layers.get('hol-movement')), bluePaints = paints.get('hol-movement');
    let renderedX = 0;
    Object.defineProperty(f.token, 'x', { get: () => renderedX });
    f.doc.x = 400;
    f.call('updateToken', f.doc, { x: 400 });
    for (const x of [100, 200, 300, 400]) {
      renderedX = x;
      f.call('refreshToken', f.token, { refreshPosition: true });
      assert(layers.get('hol-attack-current').some(point => point.x === x + 200 && point.y === 0));
      assert(!layers.get('hol-attack-current').some(point => point.x === x + 100 && point.y === 0), 'minimum-range hole moves too');
      assert.deepEqual(layers.get('hol-movement'), blue);
      assert.equal(paints.get('hol-movement'), bluePaints, 'animation frames do not run the full reachability redraw');
    }
    const currentPaints = paints.get('hol-attack-current');
    f.call('refreshToken', f.token, { refreshPosition: true });
    assert.equal(paints.get('hol-attack-current'), currentPaints, 'unchanged grid positions need no repaint');
    f.call('canvasTearDown');
  },
  'Involuntary placement updates the current attack overlay before the rendered token catches up': async () => {
    const f = fixture(), layers = new Map();
    arm(f.actor).system.range = { min: 1, max: 1 };
    canvas.interface = { grid: {
      addHighlightLayer(name) { layers.set(name, []); },
      destroyHighlightLayer(name) { layers.delete(name); },
      highlightPosition(name, point) { layers.get(name).push(point); }
    } };
    registerRangeOverlay();
    f.call('controlToken');
    await new Promise(resolve => setTimeout(resolve, 80));
    Object.defineProperty(f.token, 'x', { get: () => 0 });
    f.doc.x = 300;
    f.call('updateToken', f.doc, { x: 300 }, { movement: false });
    assert(layers.get('hol-attack-current').some(point => point.x === 400 && point.y === 0));
    f.call('refreshToken', f.token);
    assert(layers.get('hol-attack-current').some(point => point.x === 400 && point.y === 0));
    f.call('canvasTearDown');
  },
  'After Wait the overlay previews the full next turn from where the unit stands': async () => {
    const f = fixture();
    arm(f.actor).system.range = { min: 1, max: 1 };
    await f.move(f.path([0], [200]));
    assert(!tacticalRange(f.token).movement.some(point => point.x === 700));
    await finishUnitTurn(f.token);
    const range = tacticalRange(f.token);
    assert(range.movement.some(point => point.x === 700 && point.y === 0));
    assert(!range.movement.some(point => point.x === 800 && point.y === 0));
    assert(range.attack.some(point => point.x === 800 && point.y === 0));
    assert(range.currentAttack.some(point => point.x === 300 && point.y === 0));
  },
  'Phase range toggles shade every unit of that phase in its colour and hide unseen units from players': async () => {
    const f = fixture();
    f.phases.types.push('Partner');
    const foe = f.addUnit('foe', 1000, 0, 'Enemy'), ally = f.addUnit('ally', 0, 500, 'Partner');
    arm(foe.actor).system.range = { min: 1, max: 1 };
    const layers = new Map();
    canvas.interface = { grid: {
      addHighlightLayer(name) { layers.set(name, []); },
      destroyHighlightLayer(name) { layers.delete(name); },
      highlightPosition(name, point) { layers.get(name).push(point); }
    } };
    registerThreatOverlay();
    const controls = { tokens: { tools: {} } };
    f.call('getSceneControlButtons', controls);
    assert.deepEqual(Object.values(controls.tokens.tools).map(tool => [tool.title, tool.icon, tool.toggle, tool.active]), [
      ['Show Player Range', 'fas fa-flag', true, false], ['Show Enemy Range', 'fas fa-skull', true, false],
      ['Show Partner Range', 'fas fa-handshake', true, false]]);
    const settle = () => new Promise(resolve => setTimeout(resolve, 150));
    try {
      controls.tokens.tools.holThreat1.onChange({}, true);
      controls.tokens.tools.holThreat2.onChange({}, true);
      await settle();
      const enemy = layers.get('hol-threat-1'), partner = layers.get('hol-threat-2');
      assert(enemy.every(point => point.color === 0xe64045));
      assert(enemy.some(point => point.x === 1500 && point.y === 0), 'movement');
      assert(enemy.some(point => point.x === 1600 && point.y === 0), 'reach beyond movement');
      assert(!enemy.some(point => point.x === 1700 && point.y === 0));
      assert(!enemy.some(point => point.x === 0 && point.y === 0), 'other phases are excluded');
      assert(partner.length && partner.every(point => point.color === 0x3fbf5f));
      assert(partner.some(point => point.x === ally.doc.x && point.y === ally.doc.y));
      assert(!layers.has('hol-threat-0'));
      game.user = f.player;
      canvas.visibility = { testVisibility: () => true };
      foe.doc.hidden = true;
      f.call('updateToken', foe.doc, { hidden: true });
      await settle();
      assert.equal(layers.get('hol-threat-1').length, 0, 'players never see hidden units');
      controls.tokens.tools.holThreat1.onChange({}, false);
      await settle();
      assert(!layers.has('hol-threat-1'));
    } finally {
      game.user = f.gm;
      toggleThreatPhase('Enemy', false);
      toggleThreatPhase('Partner', false);
      f.call('canvasTearDown');
    }
  },
  'A displaced unit previews remaining movement and attack from its new position': async () => {
    const f = fixture();
    arm(f.actor).system.range = { min: 1, max: 1 };
    await f.move(f.path([0], [200]));
    toggleMovementOverride();
    try { assert.equal(await f.doc.move(f.path([200], [1000])), true); }
    finally { toggleMovementOverride(); }
    assert.equal(f.doc.flags[SYSTEM].movement.displaced, true);
    const range = tacticalRange(f.token);
    assert(range.movement.some(point => point.x === 1300 && point.y === 0));
    assert(!range.movement.some(point => point.x === 500 && point.y === 0));
    assert(range.currentAttack.some(point => point.x === 1100 && point.y === 0));
  },
  'The movement envelope stays anchored at the turn start between moves and ignores a stale displacement': async () => {
    const f = fixture();
    arm(f.actor).system.range = { min: 1, max: 1 };
    const envelope = () => tacticalRange(f.token).movement.map(point => `${point.x},${point.y}`).sort();
    const start = envelope();
    f.doc.flags[SYSTEM] = { movement: { encounterId: 'encounter', round: 0, type: 'Player', used: 2, canterUsed: 0,
      origin: { x: 0, y: 0 }, path: [{ x: 0, y: 0 }], displaced: true } };
    await f.move(f.path([0], [100]));
    assert.equal(f.doc.flags[SYSTEM].movement.displaced, false, 'a new turn overwrites the merged flag explicitly');
    await f.move(f.path([100], [200]));
    assert.deepEqual(envelope(), start);
    // Foundry may expose the new position before the recorded route during an update.
    f.doc.x = 300;
    assert.deepEqual(envelope(), start);
  },
  'Continuous vision updates cannot indefinitely postpone the movement overlay refresh': async () => {
    const f = fixture();
    arm(f.actor);
    let paints = 0;
    canvas.interface = { grid: {
      addHighlightLayer() { paints++; }, destroyHighlightLayer() {}, highlightPosition() {}
    } };
    registerRangeOverlay();
    for (let i = 0; i < 6; i++) {
      f.call('sightRefresh');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert(paints >= 3, 'a redraw occurs even without a quiet 50 ms interval');
    f.call('canvasTearDown');
  },
  'Unconditional passive stat grants are profiled once for combat and non-combat consumers': () => {
    const f = fixture();
    for (const key of ['celerity', 'hp-3', 'attack-2', 'speed-2', 'dexterity-2', 'defense-2',
      'resistance-2', 'luck-2', 'expertise']) seedSkill(f.actor, key);
    const profile = buildUnitProfile(f.actor);
    assert.deepEqual(profile.totals, { hp: 18, atk: 8, spd: 5, dex: 5, def: 5, res: 5, luck: 5 });
    assert.deepEqual([profile.currentHP, profile.derived.hit, profile.derived.move,
      profile.nonCombatStats.fate, profile.nonCombatStats.finesse, profile.nonCombatStats.acrobatics], [15, 2, 6, 1, 1, 1]);
    const foe = buildUnitProfile(f.addUnit('foe', 200, 0, 'Enemy').actor);
    const mods = evaluateSkills(profile, { self: profile, foe, role: 'attacker', distance: 1, turn: 1, selfTerrainActive: false });
    assert.deepEqual(mods.stats, { hp: 0, atk: 0, spd: 0, dex: 0, def: 0, res: 0, luck: 0 });
    assert.deepEqual([mods.hit, mods.movement], [0, 0]);
    const personal = fixture();
    seedSkill(personal.actor, 'tactically-minded');
    personal.actor.system.resources.hp.value = 7;
    const tactical = buildUnitProfile(personal.actor);
    assert.deepEqual([tactical.totals.atk, tactical.totals.def, tactical.totals.res], [1, 5, 5]);
  },
  'Shifting Stone-only effects are gated while Blessed Strike and Distant Shot traits stay global': () => {
    const f = fixture();
    seedSkill(f.actor, 'blessed-strike');
    seedSkill(f.actor, 'distant-shot');
    const foe = buildUnitProfile(f.addUnit('foe', 200, 0, 'Enemy').actor);
    arm(f.actor, 'sword');
    let profile = buildUnitProfile(f.actor);
    let mods = evaluateSkills(profile, { self: profile, foe, role: 'attacker', distance: 2, turn: 1, selfTerrainActive: false });
    assert.equal(mods.damageUsesLowerDefRes, false);
    assert.equal(mods.maxRange, 0);
    assert.ok(profile.traits.includes('Furred'));
    assert.ok(profile.traits.includes('Scaled'));
    arm(f.actor, 'shiftingStone');
    profile = buildUnitProfile(f.actor);
    mods = evaluateSkills(profile, { self: profile, foe, role: 'attacker', distance: 2, turn: 1, selfTerrainActive: false });
    assert.equal(mods.damageUsesLowerDefRes, true);
    assert.equal(mods.maxRange, 1);
  },
  'Coral Cover and Shadow Gambit modify terrain effects and standard movement correctly': () => {
    const f = fixture();
    f.actor.system.terrain = 'fort';
    const standard = terrainMoveCost('plain', buildUnitProfile(f.actor));
    assert.equal(standard.cost, 1);
    seedSkill(f.actor, 'coral-cover');
    let profile = buildUnitProfile(f.actor);
    assert.deepEqual([profile.derived.avoid, profile.totals.def, profile.terrainHpStart], [8, 3, 6]);
    assert.equal(profile.terrain.hpStart, 6);
    assert.equal(terrainMoveCost('plain', profile).cost, 1);
    assert.equal(terrainMoveCost('forest', profile).cost, 4);
    f.actor.system.terrain = 'cursedVein';
    assert.equal(terrainEffectsFor('cursedVein', profile.skills).inflicts, 'silenced');
    f.actor.system.skills = [];
    seedSkill(f.actor, 'shadow-gambit');
    profile = buildUnitProfile(f.actor);
    assert.deepEqual([profile.derived.avoid, profile.totals.def, profile.terrainHpStart], [4, 3, 0]);
    const effects = terrainEffectsFor('cursedVein', profile.skills);
    assert.equal(effects.inflicts, undefined);
    assert.equal(effects.cureStatus, false);
    assert.equal(profile.terrain.inflicts, undefined);
    assert.equal(profile.terrain.cureStatus, false);
    assert.equal(terrainMoveCost('water', profile).cost, 1);
  },
  'Large footprints sum entered terrain penalties, and target-cell profiles replace current terrain': () => {
    const f = fixture();
    f.doc.width = 2;
    f.doc.height = 2;
    f.tile('forest', 200, 0);
    assert.equal(movementCost(f.doc, f.path([0], [100])), 2);
    f.tile('forest', 200, 100);
    assert.equal(movementCost(f.doc, f.path([0], [100])), 4);
    f.scene.tiles = [];
    assert.equal(movementCost(f.doc, f.path([0], [100])), 1);
    f.doc.width = 1;
    f.doc.height = 1;
    f.actor.system.terrain = 'fort';
    f.tile('forest', 100, 0);
    assert.equal(terrainAtCell(f.scene, { x: 100, y: 0 }, f.doc), 'forest');
    const targetProfile = profileAtTargetCell(f.actor, f.doc, { x: 100, y: 0 });
    assert.equal(targetProfile.terrainKey, 'forest');
    assert.deepEqual([targetProfile.totals.def, targetProfile.derived.avoid], [4, 6]);
    seedSkill(f.actor, 'coral-cover');
    const coralTarget = profileAtTargetCell(f.actor, f.doc, { x: 100, y: 0 });
    assert.deepEqual([coralTarget.totals.def, coralTarget.derived.avoid, coralTarget.terrainHpStart], [5, 8, 0]);
  },
  'Ordinary movement blocks opponents and occupied endpoints, allows KO passage and honors Pass and Obstruct': async () => {
    const f = fixture();
    const ally = f.addUnit('ally', 200, 0, 'Player');
    assert.equal(movementCost(f.doc, f.path([0], [300])), 3);
    assert.throws(() => movementCost(f.doc, f.path([0], [200])), /occupied/);
    ally.doc.x = 1000;
    const foe = f.addUnit('foe', 200, 0, 'Enemy');
    assert.throws(() => movementCost(f.doc, f.path([0], [300])), /opposing unit/);
    assert.throws(() => movementCost(f.doc, f.path([0], [200])), /occupied/);
    foe.actor.system.resources.hp.value = 0;
    assert.equal(movementCost(f.doc, f.path([0], [300])), 3);
    assert.throws(() => movementCost(f.doc, f.path([0], [200])), /occupied/);
    foe.actor.system.resources.hp.value = 15;
    seedSkill(foe.actor, 'obstruct');
    assert.equal(movementCost(f.doc, f.path([0], [100])), 1);
    assert.equal(movementCost(f.doc, f.path([0], [300])), 1);
    await f.move(f.path([0], [300]));
    assert.equal(f.doc.x, 100);
    assert.equal(f.doc.flags[SYSTEM].movement.used, 5);
    const pass = fixture();
    pass.addUnit('foe', 200, 0, 'Enemy');
    seedSkill(pass.actor, 'pass');
    assert.equal(movementCost(pass.doc, pass.path([0], [300])), 3);
  },
  'Brave suppresses Canter after actions are spent': async () => {
    const f = fixture();
    const refines = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
    game.packs = [];
    game.packs.get = () => undefined;
    game.items = refines.map(system => ({ id: system.id, name: system.name, type: 'refine', system }));
    await buildRefineIndex();
    equipSkill(f.actor, 'canter');
    const weapon = arm(f.actor, 'sword');
    f.entry.flags[SYSTEM] = {};
    f.entry.flags[SYSTEM].wholeAction = { round: 1, type: 'Player' };
    assert.equal(movementState(f.token).canter, true);
    weapon.system.refines = [{ id: 'refine.brave' }];
    const state = movementState(f.token);
    assert.equal(state.canter, false);
    assert.match(state.reason, /Movement ends when this unit spends its actions/);
  },
  'GM object creation persists unlinked targetable tokens with configured HP and rejects invalid placement before creating Actors': async () => {
    await withMapObjects(async f => {
      const actors = [];
      globalThis.Actor = { async createDocuments(sources) {
        actors.push(...sources);
        return sources.map(source => ({ async getTokenDocument(changes) {
          return { toObject: () => ({ ...source.prototypeToken, ...changes, actorId: 'object-actor' }) };
        } }));
      } };
      f.scene.createEmbeddedDocuments = async (type, sources) => {
        assert.equal(type, 'Token');
        return sources.map(source => ({ ...source, parent: f.scene }));
      };
      const wall = await createMapObject('wall', 20, '', { x: 155, y: 265 });
      assert.equal(actors[0].type, 'mapObject');
      assert.equal(actors[0].system.resources.hp.value, 20);
      assert.equal(actors[0].system.maxHP, 20);
      assert.equal(wall.actorLink, false);
      assert.equal(wall.bar1.attribute, 'resources.hp');
      assert.deepEqual([wall.x, wall.y], [100, 200]);
      const chest = await createMapObject('chest', 30, f.reward.uuid);
      assert.equal(actors[1].system.lootUuid, f.reward.uuid);
      assert.equal(chest.actorLink, false);
      await assert.rejects(createMapObject('wall', 51), /20-50/);
      f.scene.grid.type = 0;
      await assert.rejects(createMapObject('wall'), /square-grid/);
      f.scene.grid.type = 1; game.user = f.player;
      await assert.rejects(createMapObject('chest'), /Only the GM/);
      assert.equal(actors.length, 2);
    });
  },
  'Cracked walls use normal combat, zero defensive stats and independent HP, then become passable and restore linked senses on repair': async () => {
    await withMapObjects(async f => {
      const wall = f.object('wall');
      const native = f.door(undefined, { door: 0, sight: 10, light: 20, sound: 30 });
      wall.actor.system.wallIds = native.id;
      const weapon = arm(f.actor, 'sword', 6);
      await resolveAuthoritativeCombat(f.token, wall.token, f.player);
      assert.equal(wall.actor.system.resources.hp.value, 21, 'nonlethal damage persists between combats');
      assert.deepEqual([native.move, native.sight, native.light, native.sound], [1, 10, 20, 30]);
      f.phases.round = 2; f.activate(f.token);
      weapon.system.might = 20;
      f.actor.system.stats.spd = 8;
      const forecast = liveForecast(f.token, wall.token);
      assert.deepEqual(forecast.defender.totals, { hp: 30, atk: 0, spd: 0, dex: 0, def: 0, res: 0, luck: 0 });
      assert.equal(buildUnitProfile(wall.actor).derived.avoid, 0);
      assert.equal(forecast.defender.canAct, false);
      assert.equal(forecast.attackerFollowUp, true);
      assert.throws(() => movementCost(f.doc, f.path([0], [200])), /cracked wall/);
      assert.match(landingError(f.doc, { x: 100, y: 0 }), /occupied/);
      await resolveAuthoritativeCombat(f.token, wall.token, f.player);
      assert.equal(wall.actor.system.resources.hp.value, 0);
      assert.equal(wall.actor.system.charge, undefined);
      assert.deepEqual(wall.actor.effects, []);
      assert.equal(f.scene.flags[SYSTEM]?.combatHistory, undefined, 'terrain is not a Vengeful Cry opponent');
      assert.equal(movementCost(f.doc, f.path([0], [200])), 2);
      assert.equal(landingError(f.doc, { x: 100, y: 0 }), '');
      assert.deepEqual([native.move, native.sight, native.light, native.sound], [0, 0, 0, 0]);
      assert.deepEqual(f.entry.flags[SYSTEM].wholeAction, { round: 2, type: 'Player' });
      assert.ok(f.messages.length);
      await assert.rejects(resolveAuthoritativeCombat(f.token, wall.token, f.player), /already spent|cannot attack/);
      wall.actor.system.resources.hp.value = 30;
      await syncObjectWalls(wall.doc);
      assert.deepEqual([native.move, native.sight, native.light, native.sound], [1, 10, 20, 30]);
      const copy = f.object('wall', 500);
      copy.actor.system.wallIds = native.id;
      assert.throws(() => linkedObjectWalls(wall.doc), /two map objects/);
      copy.actor.system.wallIds = '';
      wall.actor.system.wallIds = 'missing';
      assert.throws(() => linkedObjectWalls(wall.doc), /missing/);
    });
  },
  'Terrain Actor footprints apply costs and effects without occupying cells, with deterministic overlap priority': async () => {
    await withMapObjects(async f => {
      arm(f.actor);
      f.tile('plain', 100);
      const terrain = f.object('terrain', 100);
      terrain.doc.width = 2; terrain.doc.height = 2;
      assert.equal(terrainAtCell(f.scene, { x: 100, y: 100 }, f.doc), 'forest');
      assert.equal(terrainAtCell(f.scene, { x: 200, y: 100 }, f.doc), 'forest');
      assert.equal(terrainAtCell(f.scene, { x: 300, y: 100 }, f.doc), 'plain');
      assert.equal(movementCost(f.doc, f.path([0], [100])), 2);
      assert.equal(landingError(f.doc, { x: 100, y: 0 }), '');
      assert.equal(profileAtTargetCell(f.actor, f.doc, { x: 100, y: 0 }).terrainKey, 'forest');
      assert.equal(liveForecast(f.token, terrain.token).attacker.canAct, false);
      const overlay = f.object('terrain', 100);
      overlay.actor.system.terrainKey = 'fort';
      overlay.actor.system.terrainPriority = 1;
      assert.equal(terrainAtCell(f.scene, { x: 100, y: 0 }, f.doc), 'fort');
      f.scene.tokens.reverse();
      assert.equal(terrainAtCell(f.scene, { x: 100, y: 0 }, f.doc), 'fort');
      const siege = f.object('siege', 100);
      assert.equal(terrainAtCell(f.scene, { x: 100, y: 0 }, f.doc), 'wall');
      assert.notEqual(landingError(f.doc, { x: 100, y: 0 }), '');
      assert.equal(liveForecast(f.token, siege.token).attacker.canAct, false);
      terrain.actor.system.terrainKey = 'invalid-terrain';
      assert.throws(() => buildUnitProfile(terrain.actor), /Invalid map object/);
    });
  },
  'Intact wall footprints block large units and hidden walls, while chests are passable and cannot be attacked': async () => {
    await withMapObjects(async f => {
      f.doc.width = 2; f.doc.height = 2;
      const wall = f.object('wall', 200, 100);
      wall.doc.hidden = true;
      assert.throws(() => movementCost(f.doc, f.path([0], [200])), /cracked wall/);
      wall.doc.y = 500;
      const chest = f.object('chest', 200);
      arm(f.actor);
      assert.equal(liveForecast(f.token, chest.token).attacker.canAct, false);
      assert.equal(liveForecast(chest.token, f.token).attacker.canAct, false);
      assert.equal(landingError(f.doc, { x: 200, y: 0 }), '');
      assert.equal(movementCost(f.doc, f.path([0], [200])), 2);
    });
  },
  'Chest Keys consume exactly one use and a whole action, grant a distinct loot copy and reject duplicate concurrent opens': async () => {
    await withMapObjects(async f => {
      const chest = f.object(), key = f.key();
      assert.equal(keyKind(key), 'chest');
      const request = f.request(chest.doc, key);
      await resolveObjectInteraction(request, f.player);
      assert.equal(chest.actor.system.openState, 'open');
      assert.equal(f.actor.items.get(key.id).system.uses, 1);
      const ids = f.actor.system.inventory.weapons;
      assert.equal(ids.length, 1);
      assert.notEqual(ids[0], f.reward.id);
      assert.equal(f.actor.items.get(ids[0]).name, f.reward.name);
      assert.equal(f.reward.system.might, 6);
      assert.deepEqual(f.entry.flags[SYSTEM].wholeAction, { round: 1, type: 'Player' });
      assert.match(f.messages.at(-1).content, /&lt;Treasure&gt;/);
      game.combat = null;
      const second = f.object('chest', 0, 100);
      const requests = await Promise.allSettled([resolveObjectInteraction(f.request(second.doc, f.actor.items.get(key.id)), f.player),
        resolveObjectInteraction(f.request(second.doc, f.actor.items.get(key.id)), f.player)]);
      assert.deepEqual(requests.map(result => result.status), ['fulfilled', 'rejected']);
      assert.equal(f.actor.items.get(key.id).system.uses, 0);
      assert.equal(f.actor.system.inventory.weapons.length, 2, 'identical rewards remain separate inventory items');
    });
  },
  'Opening validation rejects wrong, spent and uncarried keys, distant or hidden chests, blocked access and missing loot without costs': async () => {
    await withMapObjects(async f => {
      const chest = f.object(), key = f.key('door');
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /matching key/);
      key.flags[SYSTEM].sourceId = 'consumable.chestkey';
      key.system.uses = 0;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /matching key/);
      key.system.uses = 2; f.actor.system.inventory.items = [];
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /matching key/);
      f.actor.system.inventory.items = [key.id];
      chest.doc.x = 200;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /adjacent/);
      chest.doc.x = 100; chest.doc.hidden = true;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /visible/);
      chest.doc.hidden = false; f.doc.object.checkCollision = () => true;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /blocks access/);
      f.doc.object.checkCollision = () => false; chest.actor.system.lootUuid = '';
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /configure/);
      chest.actor.system.lootUuid = 'Item.missing';
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /missing/);
      assert.equal(key.system.uses, 2);
      assert.deepEqual(f.entry.flags, {});
      assert.equal(chest.actor.system.openState, 'closed');
    });
  },
  'Steal must be assigned, unlocks native doors without a key, and never requires the object to be an encounter combatant': async () => {
    await withMapObjects(async f => {
      const door = f.door(), chest = f.object();
      await assert.rejects(resolveObjectInteraction(f.request(door), f.player), /Equip Steal/);
      seedSkill(f.actor, 'steal');
      f.actor.system.skills = [];
      await assert.rejects(resolveObjectInteraction(f.request(door), f.player), /Equip Steal/);
      f.actor.system.skills = ['steal'];
      await resolveObjectInteraction(f.request(door), f.player);
      assert.equal(door.ds, 1);
      assert.deepEqual(f.entry.flags[SYSTEM].wholeAction, { round: 1, type: 'Player' });
      game.combat = null;
      await resolveObjectInteraction(f.request(chest.doc), f.player);
      assert.equal(chest.actor.system.openState, 'open');
      assert.equal(f.actor.system.inventory.weapons.length, 1);
      assert.equal(f.actor.system.charge, undefined, 'unlocking generates no Charge');
    });
  },
  'Door Keys open adjacent native doors from either side and reject diagonal distance, secret doors, stale turns and already-unlocked doors': async () => {
    for (const c of [[100, 0, 100, 100], [0, 0, 0, 100], [0, 100, 100, 100], [0, 0, 100, 0]]) {
      await withMapObjects(async f => {
        const key = f.key('door'), door = f.door(c);
        await resolveObjectInteraction(f.request(door, key), f.player);
        assert.equal(door.ds, 1);
        assert.equal(f.actor.items.get(key.id).system.uses, 1);
      });
    }
    await withMapObjects(async f => {
      const key = f.key('door'), door = f.door([200, 100, 200, 200]);
      await assert.rejects(resolveObjectInteraction(f.request(door, key), f.player), /adjacent/);
      door.c = [100, 0, 100, 100]; door.door = 2;
      await assert.rejects(resolveObjectInteraction(f.request(door, key), f.player), /visible/);
      door.door = 1; door.ds = 0;
      await assert.rejects(resolveObjectInteraction(f.request(door, key), f.player), /already unlocked/);
      door.ds = 2;
      const request = f.request(door, key);
      request.turnKey = 'old';
      await assert.rejects(resolveObjectInteraction(request, f.player), /turn changed/);
      assert.deepEqual(f.entry.flags, {});
      assert.equal(key.system.uses, 2);
    });
  },
  'Chest opening revalidates changes during UUID loading and interrupted grants remain blocked against duplicated loot': async () => {
    await withMapObjects(async f => {
      const chest = f.object(), key = f.key();
      globalThis.fromUuid = async () => { chest.doc.x = 200; return f.reward; };
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /changed/);
      assert.equal(chest.actor.system.openState, 'closed');
      assert.deepEqual(f.entry.flags, {});
      chest.doc.x = 100;
      globalThis.fromUuid = async () => f.reward;
      const update = f.actor.update;
      f.actor.update = async () => { throw new Error('test persistence failure'); };
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /Opening was interrupted/);
      assert.equal(chest.actor.system.openState, 'opening');
      assert.equal(key.system.uses, 2);
      assert.deepEqual(f.entry.flags[SYSTEM].wholeAction, { round: 1, type: 'Player' });
      f.actor.update = update; game.combat = null;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /interrupted opening/);
      assert.equal(f.actor.system.inventory.weapons.length, 0);
      chest.actor.system.openState = 'closed';
      f.actor.update = async () => f.actor;
      await assert.rejects(resolveObjectInteraction(f.request(chest.doc, key), f.player), /inventory update was rejected/);
      assert.equal(chest.actor.system.openState, 'opening', 'a cancelled document update cannot report success');
    });
  },
  'Object chat requests use the authenticated author and reject unowned units before granting loot or spending keys': async () => {
    await withMapObjects(async f => {
      registerObjectInteractions();
      const chest = f.object(), key = f.key();
      f.actor.testUserPermission = user => user.isGM;
      game.user = f.player;
      const rejected = await ChatMessage.create({ flags: { [SYSTEM]: { objectRequest: { ...f.request(chest.doc, key), requesterId: f.gm.id } } } });
      assert.equal(await rejected.completed, 'failed');
      assert.match(rejected.content, /do not control/);
      assert.equal(chest.actor.system.openState, 'closed');
      assert.equal(key.system.uses, 2);
      assert.deepEqual(f.entry.flags, {});
      f.actor.testUserPermission = user => user.id === f.player.id || user.isGM;
      const accepted = await ChatMessage.create({ flags: { [SYSTEM]: { objectRequest: f.request(chest.doc, key) } } });
      assert.equal(await accepted.completed, 'deleted');
      assert.equal(chest.actor.system.openState, 'open');
      assert.equal(f.actor.items.get(key.id).system.uses, 1);
    });
  },
  'Solidarity, all three Tides and Charm grant exact ally-only bonuses once per named aura': () => {
    for (const [key, stats, hit, avoid, radius] of [
      ['solidarity', {}, 1, 1, 1], ['blood-tide', { atk: 3 }, 1, 0, 1],
      ['white-tide', { spd: 3 }, 0, 1, 1], ['night-tide', { def: 3, res: 3 }, 0, 0, 1],
      ['charm', {}, 0, 1, 3]
    ]) {
      const f = fixture();
      const provider = f.addUnit('provider', radius * 100), copy = f.addUnit('copy', 0, -radius * 100);
      const foe = f.addUnit('foe', -100, 0, 'Enemy');
      arm(f.actor); arm(foe.actor);
      seedSkill(provider.actor, key); seedSkill(copy.actor, key);
      const forecast = liveForecast(f.token, foe.token);
      assert.deepEqual(boardSkillBenefits(f.doc).stats, stats, key);
      assert.equal(forecast.attacker.mods.hit, hit, key);
      assert.equal(forecast.attacker.mods.avoid, avoid, key);
      assert.equal(forecast.defender.mods.hit, 0, key);
      assert.equal(forecast.defender.mods.avoid, 0, key);
      for (const [stat, amount] of Object.entries(stats)) assert.equal(forecast.attacker.totals[stat], 3 + amount, key);
      assert.equal(boardSkillBenefits(provider.doc).active.length, 0, `${key}: no self aura`);
      provider.doc.x += 100; copy.doc.y -= 100;
      assert.equal(boardSkillBenefits(f.doc).active.length, 0, `${key}: outside radius`);
      provider.doc.x = radius * 100; provider.doc.y = 100;
      assert.equal(boardSkillBenefits(f.doc).active.length, 0, `${key}: Manhattan boundary`);
    }
  },
  'Distinct auras combine, recognize Partner phases and large footprints, and ignore defeated or carried providers': () => {
    const f = fixture(), foe = f.addUnit('foe', -100, 0, 'Enemy');
    const provider = f.addUnit('provider', 100), partner = f.addUnit('partner', 200);
    for (const key of ['solidarity', 'blood-tide', 'white-tide', 'night-tide', 'charm']) seedSkill(provider.actor, key);
    seedSkill(partner.actor, 'solidarity');
    f.phases.types.push('Partner'); f.phases.assignments[provider.entry.id] = 'Partner';
    provider.doc.disposition = 0;
    provider.doc.hidden = true;
    f.doc.width = 2; provider.doc.x = 200; partner.doc.x = 300;
    arm(f.actor); arm(foe.actor);
    f.actor.system.stats.spd = 4;
    const combined = boardSkillBenefits(f.doc);
    assert.deepEqual(combined.stats, { atk: 3, spd: 3, def: 3, res: 3 });
    assert.equal(combined.hit, 2); assert.equal(combined.avoid, 3);
    const forecast = liveForecast(f.token, foe.token);
    assert.equal(forecast.attacker.power, 12);
    assert.equal(forecast.defender.critAvoidTarget, 22);
    assert.equal(forecast.attackerFollowUp, true);
    assert.equal(forecast.defender.damage, 3);
    arm(foe.actor, 'anima');
    assert.equal(liveForecast(f.token, foe.token).defender.damage, 3);
    f.actor.effects.push({ id: 'shock', ...statusEffectData('shocked') });
    assert.equal(liveForecast(f.token, foe.token).defender.avoid, 0);
    assert.equal(liveForecast(f.token, foe.token).defender.critAvoidTarget, 15);
    f.actor.effects = [];
    provider.actor.system.resources.hp.value = 0;
    assert.deepEqual(boardSkillBenefits(f.doc).active, []);
    provider.actor.system.resources.hp.value = 15;
    provider.doc.flags[SYSTEM] = { rescue: { carriedBy: f.doc.id } };
    assert.deepEqual(boardSkillBenefits(f.doc).active, []);
    provider.doc.flags = {}; provider.actor.system.skills = [];
    assert.deepEqual(boardSkillBenefits(f.doc).active, []);
  },
  'Heartseeker penalizes adjacent enemies during combat, including its own opponent, without affecting allies or staff Effects': () => {
    const f = fixture(), foe = f.addUnit('foe', 100, 0, 'Enemy');
    const ally = f.addUnit('ally', 0, 100);
    arm(f.actor); arm(foe.actor);
    seedSkill(foe.actor, 'heartseeker');
    let forecast = liveForecast(f.token, foe.token);
    assert.equal(forecast.attacker.mods.avoid, -2);
    assert.equal(forecast.defender.mods.avoid, 0);
    assert.equal(forecast.defender.avoid, 2);
    assert.equal(forecast.defender.critAvoidTarget, 17);
    assert.equal(boardSkillBenefits(ally.doc).avoid, 0);
    assert.equal(boardSkillBenefits(f.doc, undefined, false).avoid, 0);
    foe.doc.y = 100;
    forecast = liveForecast(f.token, foe.token);
    assert.equal(forecast.attacker.mods.avoid, 0);
    foe.doc.y = 0; foe.doc.disposition = 0;
    assert.equal(boardSkillBenefits(f.doc).avoid, -2, 'Configured enemy phases override neutral disposition');
  },
  'Focus independently counts each combatant allies within two Manhattan tiles, excluding self, enemies, carried and defeated units': () => {
    const f = fixture(), foe = f.addUnit('foe', 500, 0, 'Enemy');
    arm(f.actor, 'bow'); arm(foe.actor, 'bow');
    seedSkill(f.actor, 'focus'); seedSkill(foe.actor, 'focus');
    let forecast = liveForecast(f.token, foe.token);
    assert.equal(forecast.attacker.mods.hit, 2); assert.equal(forecast.defender.mods.hit, 2);
    const ally = f.addUnit('ally', 100, 100);
    forecast = liveForecast(f.token, foe.token);
    assert.equal(forecast.attacker.mods.hit, 0); assert.equal(forecast.defender.mods.hit, 2);
    ally.doc.x = 200;
    assert.equal(liveForecast(f.token, foe.token).attacker.mods.hit, 2);
    const enemyAlly = f.addUnit('enemy-ally', 600, 0, 'Enemy');
    assert.equal(liveForecast(f.token, foe.token).defender.mods.hit, 0);
    enemyAlly.actor.system.resources.hp.value = 0;
    assert.equal(liveForecast(f.token, foe.token).defender.mods.hit, 2);
    ally.doc.x = 100; ally.doc.flags[SYSTEM] = { rescue: { carriedBy: f.doc.id } };
    assert.equal(liveForecast(f.token, foe.token).attacker.mods.hit, 2);
  },
  'Magic Seal disables only Anima, Light, Dark and Staff at ten spaces, includes its user, and prevents staff spending': async () => {
    const f = await staffFixture([]), foe = f.addUnit('foe', 100, 0, 'Enemy');
    const provider = f.addUnit('seal', 1000, 0, 'Enemy');
    seedSkill(provider.actor, 'gm.magic-seal');
    arm(foe.actor, 'staff');
    const ally = f.addUnit('ally', 0, 100);
    await assert.rejects(resolveAuthoritativeStaffEffect(f.token, ally.token, 'heal', f.gm), /Magic Seal/);
    assert.deepEqual(f.entry.flags, {});
    assert.equal(f.actor.system.charge, 5);
    for (const group of ['anima', 'light', 'dark', 'staff']) {
      arm(f.actor, group);
      const forecast = liveForecast(f.token, foe.token);
      assert.equal(forecast.attacker.canAct, false, group);
      assert.equal(forecast.defender.canAct, false, `${group}: staff counters are sealed too`);
    }
    for (const group of ['sword', 'curse', 'shiftingStone']) {
      arm(f.actor, group);
      assert.equal(liveForecast(f.token, foe.token).attacker.canAct, true, group);
    }
    arm(provider.actor, 'anima');
    assert.equal(boardSkillBenefits(provider.doc).magicSealed, true);
    arm(f.actor, 'anima'); provider.doc.x = 1100;
    assert.equal(liveForecast(f.token, foe.token).attacker.canAct, true);
    provider.doc.x = 1000; provider.actor.system.resources.hp.value = 0;
    assert.equal(liveForecast(f.token, foe.token).attacker.canAct, true);
    provider.actor.system.resources.hp.value = 15; provider.doc.flags[SYSTEM] = { rescue: { carriedBy: foe.doc.id } };
    assert.equal(liveForecast(f.token, foe.token).attacker.canAct, true);
  },
  'Vengeful Cry tracks both opponents per token and resets on map start, not phase changes or forecasts': async () => {
    const f = fixture(), foe = f.addUnit('foe', 100, 0, 'Enemy');
    arm(f.actor); arm(foe.actor);
    seedSkill(f.actor, 'vengeful-cry'); seedSkill(foe.actor, 'vengeful-cry');
    assert.equal(liveForecast(f.token, foe.token).attacker.mods.hit, 0);
    assert.equal(liveForecast(f.token, foe.token).defender.mods.hit, 0);
    assert.equal(f.scene.flags[SYSTEM]?.combatHistory, undefined);
    await recordCombatHistory(f.doc, foe.doc);
    f.phases.round = 2;
    const repeat = liveForecast(f.token, foe.token);
    assert.equal(repeat.attacker.mods.hit, 2); assert.equal(repeat.attacker.mods.stats.atk, 2);
    assert.equal(repeat.defender.mods.hit, 2); assert.equal(repeat.defender.mods.stats.atk, 2);
    const replacement = f.addUnit('replacement', 200, 0, 'Enemy');
    replacement.actor = foe.actor; replacement.doc.actor = foe.actor;
    assert.equal(liveForecast(f.token, replacement.token).attacker.mods.hit, 0, 'Different token of the same Actor is a different opponent');
    await resetMapCharge(f.combat);
    assert.equal(liveForecast(f.token, foe.token).attacker.mods.hit, 0);
    assert.equal(liveForecast(f.token, foe.token).defender.mods.hit, 0);
  },
  'Keen Vision prepares native four-space sight and detection, preserves GM settings, and refreshes reversibly on skill changes': async () => {
    const f = fixture();
    seedSkill(f.actor, 'keen-vision');
    const previous = { tokenDocument: globalThis.TokenDocument, foundry: globalThis.foundry };
    globalThis.TokenDocument = class {
      constructor() {
        Object.assign(this, { actor: f.actor, actorId: f.actor.id, parent: f.scene, flags: {},
          _source: { sight: { enabled: false, range: 0, visionMode: 'basic' } } });
        this.prepareData();
      }
      prepareData() { this.sight = structuredClone(this._source.sight); this._prepareDetectionModes(); }
      _prepareDetectionModes() { this.detectionModes = { basicSight: { enabled: this.sight.enabled, range: this.sight.range } }; }
    };
    try {
      const { default: HolToken, registerKeenVision } = await import('../modules/documents/holToken.ts');
      const token = new HolToken();
      assert.deepEqual(token.sight, { enabled: true, range: 20, visionMode: 'basic' });
      assert.equal(token.detectionModes.basicSight.range, 20);
      assert.deepEqual(token._source.sight, { enabled: false, range: 0, visionMode: 'basic' });
      token._source.sight = { enabled: true, range: 50, visionMode: 'darkvision' };
      token.prepareData();
      assert.deepEqual(token.sight, token._source.sight);
      token._source.sight = { enabled: false, range: 0, visionMode: 'basic' };
      let initialized = 0, refreshed = 0;
      canvas.tokens.placeables = [{ document: token, actor: f.actor, initializeVisionSource() { initialized++; } }];
      canvas.perception = { update() { refreshed++; } };
      registerKeenVision();
      f.actor.system.skills = [];
      f.call('updateActor', f.actor);
      assert.deepEqual(token.sight, token._source.sight);
      assert.equal(token.detectionModes.basicSight.enabled, false);
      seedSkill(f.actor, 'keen-vision');
      f.call('updateItem', { actor: f.actor });
      assert.equal(token.sight.range, 20);
      assert.equal(initialized, 2); assert.equal(refreshed, 2);
      f.actor.system.resources.hp.value = 0; f.call('updateActor', f.actor);
      assert.equal(token.sight.enabled, false);
      f.actor.system.resources.hp.value = 15; token.flags[SYSTEM] = { rescue: { carriedBy: 'carrier' } };
      token.prepareData();
      assert.equal(token.sight.enabled, false);
      token.flags = {}; f.scene.grid.distance = 10; token.prepareData();
      assert.equal(token.sight.range, 40);
    } finally { globalThis.TokenDocument = previous.tokenDocument; globalThis.foundry = previous.foundry; }
  },
  'New player-owned unit tokens default to linked actors and vision without changing other tokens': async () => {
    const f = fixture();
    const { registerUnitTokenDefaults } = await import('../modules/documents/holToken.ts');
    game.users.contents = [f.gm, f.player];
    registerUnitTokenDefaults();
    const create = actor => {
      const updates = [];
      f.call('preCreateToken', { actor, updateSource: changes => updates.push(changes) });
      return updates;
    };
    assert.deepEqual(create(f.actor), [{ 'sight.enabled': true, actorLink: true }]);
    assert.deepEqual(create({ ...f.actor, testUserPermission: user => user.isGM }), []);
    assert.deepEqual(create({ ...f.actor, type: 'mapObject' }), []);
    assert.deepEqual(create(null), []);
  },
  'Warp teleports an adjacent spent ally through GM authority without spending either movement budget': async () => {
    const f = await staffFixture(['warp', 'physic']);
    f.doc.x = 1000; f.doc.y = 1000;
    f.scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 3000, sceneHeight: 3000 };
    const ally = f.addUnit('ally', 1100, 1000);
    ally.actor.system.resources.hp.value = 3;
    ally.doc.object = { checkCollision() { throw new Error('Teleportation must not check intervening walls.'); } };
    f.doc.flags[SYSTEM] = { movement: { encounterId: f.combat.id, round: 1, type: 'Player', used: 2, canterUsed: 0 } };
    ally.doc.flags[SYSTEM] = { movement: { encounterId: f.combat.id, round: 1, type: 'Player', used: 6, canterUsed: 0 } };
    ally.entry.flags[SYSTEM] = { wholeAction: { round: 1, type: 'Player' } };
    const original = structuredClone([f.doc.flags, ally.doc.flags, ally.entry.flags]);
    equipSkill(f.actor, 'multitask', 'strategy', ['combatArt']);
    f.tile('forest', 1600, 1100);
    const destination = { x: 1600, y: 1100 };
    assert.ok(staffDestinations(f.token, ally.token, 'warp').some(point => point.x === destination.x && point.y === destination.y));
    assert.ok(!staffDestinations(f.token, ally.token, 'warp').some(point => point.x === 1800 && point.y === 1000));
    ally.doc.x = 1200;
    await assert.rejects(resolveAuthoritativeStaffEffect(f.token, ally.token, 'warp', f.gm,
      undefined, undefined, destination), /range 1-1/);
    ally.doc.x = 1100;
    game.user = f.player; f.gm.isSelf = false; f.player.targets.add(ally.token);
    await requestStaffEffect(f.token, ally.token, 'warp', undefined, 'multitask', destination);
    const message = f.messages.at(-1);
    assert.deepEqual(message.flags[SYSTEM].staffRequest.destination, destination);
    assert.equal(ally.doc.x, 1100);
    game.user = f.gm; f.gm.isSelf = true;
    f.call('createChatMessage', message, {}, f.player.id);
    assert.equal(await message.completed, 'deleted');
    assert.deepEqual({ x: ally.doc.x, y: ally.doc.y }, destination);
    assert.deepEqual([f.doc.flags, ally.doc.flags, ally.entry.flags], original);
    assert.deepEqual({ x: f.doc.x, y: f.doc.y }, { x: 1000, y: 1000 });
    assert.equal(ally.actor.system.terrain, 'forest');
    assert.equal(ally.actor.system.resources.hp.value, 8);
    assert.equal(f.actor.system.charge, 4);
    assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
    assert.equal(isCarried(ally.doc), false);
  },
  'Rescue staff validates range and current legal landing spaces before spending actions': async () => {
    const f = await staffFixture(['rescue']);
    const ally = f.addUnit('ally', 700);
    f.scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 1000, sceneHeight: 1000 };
    const destination = { x: 0, y: 100 };
    const use = point => resolveAuthoritativeStaffEffect(f.token, ally.token, 'rescue', f.gm, undefined, undefined, point);
    assert.deepEqual(staffEffects(f.staff).map(effect => [effect.key, effect.range]), [['heal', 1], ['rescue', 7]]);
    for (const point of [undefined, { x: 0, y: -100 }, { x: 0, y: 50 }, { x: 200, y: 0 }, { x: NaN, y: 100 }]) {
      await assert.rejects(use(point), /destination/);
    }
    const blocker = f.addUnit('blocker', 0, 100);
    await assert.rejects(use(destination), /destination/);
    blocker.doc.x = 100; blocker.doc.y = 100;
    f.tile('wall', 0, 100);
    await assert.rejects(use(destination), /destination/);
    f.scene.tiles = [];
    ally.doc.x = 800;
    await assert.rejects(use(destination), /range 1-7/);
    ally.doc.x = 700;
    f.phases.assignments[ally.entry.id] = 'Enemy';
    await assert.rejects(use(destination), /Target an ally/);
    f.phases.assignments[ally.entry.id] = 'Player';
    assert.deepEqual(f.entry.flags, {});
    assert.equal(f.actor.system.charge, 5);
    await use(destination);
    assert.deepEqual({ x: ally.doc.x, y: ally.doc.y }, destination);
    assert.equal(f.entry.flags[SYSTEM].wholeAction.round, 1);
    assert.equal(f.actor.system.charge, 6);
    assert.deepEqual(ally.entry.flags, {});
    assert.equal(isCarried(ally.doc), false);
  },
  'Staff teleport dialog cancellation spends nothing and sends the selected destination only on confirmation': async () => {
    const f = await staffFixture(['rescue']);
    const ally = f.addUnit('ally', 500);
    const previous = globalThis.foundry;
    try {
      let answers = ['rescue', null];
      globalThis.foundry = { applications: { api: { DialogV2: { prompt: async () => answers.shift() } } } };
      assert.equal(await promptStaffEffect(f.token, ally.token), false);
      assert.deepEqual(f.messages, []);
      assert.equal(f.actor.system.charge, 5);
      assert.deepEqual(f.entry.flags, {});
      const expected = staffDestinations(f.token, ally.token, 'rescue')[0];
      answers = ['rescue', '0'];
      await promptStaffEffect(f.token, ally.token);
      const message = f.messages.at(-1);
      assert.deepEqual(message.flags[SYSTEM].staffRequest.destination, expected);
      assert.equal(await message.completed, 'deleted');
      assert.deepEqual({ x: ally.doc.x, y: ally.doc.y }, expected);
    } finally { globalThis.foundry = previous; }
  },
  'Harmful and Sacrificial apply once after staff effects, preserve healing, and floor HP at zero': async () => {
    const f = await staffFixture(['harmful', 'sacrificial']);
    const ally = f.addUnit('ally', 100);
    ally.actor.system.resources.hp.value = 2;
    f.actor.system.resources.hp.value = 10;
    equipSkill(f.actor, 'live-to-serve');
    equipSkill(f.actor, 'heavenly-light', 'technique', ['combatArt']);
    const nearby = f.addUnit('nearby', 200), distant = f.addUnit('distant', 1000);
    nearby.actor.system.resources.hp.value = 1; distant.actor.system.resources.hp.value = 1;
    await resolveAuthoritativeStaffEffect(f.token, ally.token, 'heal', f.gm, 'heavenly-light');
    assert.equal(ally.actor.system.resources.hp.value, 5);
    assert.equal(f.actor.system.resources.hp.value, 10);
    assert.equal(nearby.actor.system.resources.hp.value, 11);
    assert.equal(distant.actor.system.resources.hp.value, 11);
    assert.match(f.messages.at(-1).content, /Harmful: target loses 5 HP/);
    assert.match(f.messages.at(-1).content, /Sacrificial: user loses 5 HP/);
    f.phases.round++; f.activate(f.token);
    f.staff.system.refines = [{ id: 'refine.harmful' }, { id: 'refine.restore' }];
    ally.actor.system.resources.hp.value = 3;
    await resolveAuthoritativeStaffEffect(f.token, ally.token, 'restore', f.gm);
    assert.equal(ally.actor.system.resources.hp.value, 0);
    assert.equal(f.actor.system.resources.hp.value, 10);
    f.phases.round++; f.activate(f.token);
    f.staff.system.refines = [{ id: 'refine.sacrificial' }, { id: 'refine.rescue' }];
    ally.actor.system.resources.hp.value = 15;
    f.actor.system.resources.hp.value = 3;
    await resolveAuthoritativeStaffEffect(f.token, ally.token, 'rescue', f.gm, undefined, undefined, { x: 0, y: 100 });
    assert.equal(f.actor.system.resources.hp.value, 0);
    assert.equal(ally.actor.system.resources.hp.value, 15);
  },
  'Harmful staff loss applies even on a missed status Effect without triggering an extra accuracy roll': async () => {
    const f = await staffFixture(['harmful', 'silence']);
    const enemy = f.addUnit('enemy', 200, 0, 'Enemy');
    const previous = { roll: globalThis.Roll, config: globalThis.CONFIG };
    let rolls = 0;
    globalThis.CONFIG = { sounds: { dice: 'dice' } };
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() { rolls++; this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 1 })) }]; return this; }
    };
    try {
      await resolveAuthoritativeStaffEffect(f.token, enemy.token, 'silenced', f.gm);
      assert.equal(enemy.actor.system.resources.hp.value, 10);
      assert.deepEqual(enemy.actor.effects, []);
      assert.match(f.messages.at(-1).content, /miss; Harmful/);
      assert.equal(rolls, 1);
      assert.equal(f.actor.system.resources.hp.value, 15);
    } finally { globalThis.Roll = previous.roll; globalThis.CONFIG = previous.config; }
  },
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
    await assert.rejects(createMapObject('terrain'), /Tiles or Regions/);
    for (const image of Object.values(TERRAIN_IMAGES)) {
      const file = new URL(`../${image.replace('systems/heroes-of-lite/', '')}`, import.meta.url);
      assert.match(await readFile(file, 'utf8'), /<svg/);
    }
    const tile = await createTerrainTile('forest', { x: 35, y: 45 }, 2, 3);
    assert.equal(tile.flags[SYSTEM].terrain, 'forest');
    assert.deepEqual([tile.x, tile.y, tile.width, tile.height], [0, 0, 200, 300]);
    assert.match(tile.texture.src, /assets\/terrain\/forest\.svg$/);
    assert.equal(f.actor.system.terrain, 'forest');
    const custom = await createTerrainTile('water', { x: 300, y: 0 }, 1, 1, 'worlds/test/river.webp');
    assert.equal(custom.texture.src, 'worlds/test/river.webp');
    await assert.rejects(createTerrainTile('forest', { x: 0, y: 0 }, 0), /size/);
    f.scene.dimensions = { sceneX: 30, sceneY: 40 };
    const offset = await createTerrainTile('plain', { x: 150, y: 165 });
    assert.deepEqual([offset.x, offset.y], [130, 140]);
    game.user = f.player;
    await assert.rejects(createTerrainTile('forest', { x: 0, y: 0 }), /Only the GM/);
  },
  'Tag Terrain updates selected tiles and refreshes the affected unit': async () => {
    const f = fixture();
    const tile = f.tile('plain', 0);
    tile.setFlag = async (scope, key, value) => { tile.flags[scope][key] = value; };
    canvas.tiles.controlled = [{ document: tile }];
    const previous = globalThis.foundry;
    globalThis.foundry = { applications: { api: { DialogV2: { prompt: async config => {
      assert.match(config.content, /<option value="plain" selected>/);
      return 'forest';
    } } } } };
    try {
      await promptRegionTerrain('tiles');
      assert.equal(tile.flags[SYSTEM].terrain, 'forest');
      assert.equal(f.actor.system.terrain, 'forest');
      foundry.applications.api.DialogV2.prompt = async config => {
        assert.match(config.content, /<option value="forest" selected>/);
        assert.doesNotMatch(config.content, /<option value="plain" selected>/);
        return null;
      };
      await promptRegionTerrain('tiles');
      const mountain = f.tile('mountain', 100);
      canvas.tiles.controlled.push({ document: mountain });
      foundry.applications.api.DialogV2.prompt = async config => {
        assert.match(config.content, /<option value="" selected disabled>Choose terrain/);
        return null;
      };
      await promptRegionTerrain('tiles');
      assert.equal(tile.flags[SYSTEM].terrain, 'forest');
      assert.equal(mountain.flags[SYSTEM].terrain, 'mountain');
    } finally { globalThis.foundry = previous; }
  },
  'A newly created terrain tile shows its chosen tag and reports a missing persisted tag': async () => {
    const f = fixture();
    const tile = await createTerrainTile('mountain', { x: 100, y: 0 });
    canvas.tiles.controlled = [{ document: tile }];
    const previous = globalThis.foundry;
    globalThis.foundry = { applications: { api: { DialogV2: { prompt: async config => {
      assert.match(config.content, /<option value="mountain" selected>/);
      return null;
    } } } } };
    try { await promptRegionTerrain('tiles'); }
    finally { globalThis.foundry = previous; }
    f.scene.createEmbeddedDocuments = async () => [{ flags: {} }];
    await assert.rejects(createTerrainTile('forest', { x: 0, y: 0 }), /without its selected tag/);
  },
  'Terrain palette displays bundled pictures and creates the chosen tile at the view center': async () => {
    const f = fixture();
    canvas.stage = { pivot: { x: 235, y: 145 } };
    const previous = globalThis.foundry;
    globalThis.foundry = { applications: { api: { DialogV2: { prompt: async config => {
      for (const image of Object.values(TERRAIN_IMAGES)) assert(config.content.includes(`src="${image}"`));
      return { key: 'forest', width: 2, height: 1, image: '' };
    } } } } };
    try {
      await promptTerrainTile();
      const tile = f.scene.tiles.at(-1);
      assert.deepEqual([tile.x, tile.y, tile.width, tile.height], [200, 100, 200, 100]);
      assert.equal(tile.flags[SYSTEM].terrain, 'forest');
      assert.equal(tile.texture.src, TERRAIN_IMAGES.forest);
    } finally { globalThis.foundry = previous; }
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
  'Terrain statuses affect deferred-KO units at zero HP but not defeated units': async () => {
    const f = fixture();
    f.actor.system.resources.hp.value = 0;
    f.tile('pitfall', 0);
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.effects.length, 0);
    f.actor.flags[SYSTEM] = { deferredKO: true };
    await syncTokenTerrain(f.doc);
    assert.equal(f.actor.effects[0].flags[SYSTEM].status.key, 'shocked');
    assert.equal(f.actor.system.resources.hp.value, 0);
  },
  'Deferred-KO units can move and block enemies but still fail HP thresholds': () => {
    const f = fixture();
    f.actor.system.resources.hp.value = 0;
    assert.match(movementState(f.token).reason, /defeated/);
    f.actor.flags[SYSTEM] = { deferredKO: true };
    assert.equal(movementState(f.token).reason, '');
    const foe = f.addUnit('foe', 200, 0, 'Enemy');
    foe.actor.system.resources.hp.value = 0;
    foe.actor.flags[SYSTEM] = { deferredKO: true };
    assert.throws(() => movementCost(f.doc, f.path([0], [300])), /opposing unit/);
    foe.doc.x = 100;
    foe.doc.y = 100;
    seedSkill(foe.actor, 'obstruct');
    assert.equal(movementCost(f.doc, f.path([0], [300])), 3);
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
    assert.equal(context.canResetMovement, false);
    await f.move(f.path([0], [500]));
    context = await menu._prepareContext();
    assert.deepEqual([context.movementUsed, context.movementRemaining, context.movementExhausted], [5, 0, true]);
    assert.equal(context.canResetMovement, true);
    game.user = f.player;
    assert.equal((await menu._prepareContext()).canResetMovement, false);
    game.user = f.gm;
    f.entry.flags[SYSTEM] = { halfActions: { round: 1, type: 'Player', count: 1 } };
    assert.equal((await menu._prepareContext()).canResetMovement, false);
    f.entry.flags = {};
    foundry.applications.api.DialogV2 = { confirm: async () => true };
    menu.refresh = () => {};
    await HolActionMenu.DEFAULT_OPTIONS.actions.resetMovement.call(menu);
    assert.deepEqual([f.doc.x, movementState(f.token).used], [0, 0]);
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
    const cases = { shove: [500, 700], smite: [500, 800], 'draw-back': [400, 500], swap: [600, 500],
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
    f.actor.system.movementType = 'flier';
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
      assert.equal(movementResetReason(f.token), '');
      await requestMovementReset(f.token);
      assert.deepEqual([f.doc.x, f.doc.y, movementState(f.token).used], [0, 0, 0]);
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
