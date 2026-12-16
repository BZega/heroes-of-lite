import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildUnitProfile } from '../modules/rules.ts';
import { profileAtTargetCell, terrainAtCell } from '../modules/automation/terrain.ts';
import { buildForecast, combatSteps, resolveCombat } from '../modules/combat/engine.ts';
import { applyCombatResult } from '../modules/combat/apply.ts';
import {
  assertBossCanAct, bossCombatContext, divisionHealingBlocked, expireBossStagger,
  finishBossCombat, readBossState, resolveBossAction, targetedDistance
} from '../modules/combat/bosses.ts';
import { adjacentSiege, loadSiege, placeSiege, siegeEmplacementId, siegeProfile, spendSiegeAmmo } from '../modules/combat/siege.ts';
import { assertBerserkOtherAction, berserkTargets, chooseBerserkTarget } from '../modules/combat/berserk.ts';
import { applyActionSkills, validateActionSkills } from '../modules/combat/actionSkills.ts';
import { onPhaseStart } from '../modules/combat/skillLifecycle.ts';
import { statusEffectData } from '../modules/effects/statuses.ts';

const ID = 'heroes-of-lite';
const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
const plain = value => JSON.parse(JSON.stringify(value));
const merge = (target, patch) => {
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) merge(target[key] ??= {}, value);
    else target[key] = plain(value);
  }
  return target;
};
const setPath = (target, path, value) => {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) node = node[key] ??= {};
  node[keys.at(-1)] = plain(value);
};
const collection = entries => Object.assign(entries, { get: id => entries.find(entry => entry.id === id) });
let serial = 0;
const randomID = () => `id${String(++serial).padStart(14, '0')}`;

class TestItem {
  constructor(data) { Object.assign(this, plain(data)); this.id = data._id ?? data.id; }
  toObject() { return { _id: this.id, name: this.name, type: this.type, img: this.img ?? '',
    system: plain(this.system), flags: plain(this.flags ?? {}) }; }
}
globalThis.Item = TestItem;
const weapon = (group = 'sword', might = 6) => new TestItem({ _id: 'w', type: 'weapon', name: group,
  system: { weaponGroup: group, might, damageType: 'physical', range: { min: 1, max: 1 }, tags: [] } });
const skill = key => {
  const seed = seeds.find(seed => seed.id === `skill.${key}`);
  assert.ok(seed, key);
  return new TestItem({ _id: key, type: 'skill', name: seed.name, system: seed, flags: { [ID]: { sourceId: seed.id } } });
};

class TestActor {
  constructor(id, { system = {}, items = [weapon()], flags = {}, effects = [] } = {}) {
    Object.assign(this, { id, uuid: `Actor.${id}`, name: id, img: '', type: 'unit', flags: plain(flags),
      effects: plain(effects), isOwner: true });
    this.items = collection(items.map(item => item instanceof TestItem ? item : new TestItem(item)));
    this.system = merge({
      level: 20, movementType: 'infantry', size: 'medium', weaponProficiency: 'sword',
      money: 100, stats: { hp: 30, atk: 10, spd: 5, dex: 8, def: 5, res: 5, luck: 4 },
      bonuses: {}, temp: {}, modifiers: {}, nonCombat: { strength: 1, intellect: 1, perception: 1, charisma: 2 },
      terrain: '', trait: '', charge: 5, gauge: 0, resources: { hp: { value: 30 } }, skills: [],
      inventory: { equipped: 'w', weapons: ['w'], items: [] }
    }, system);
  }
  testUserPermission(user) { return !!user?.isGM; }
  toObject() { return { _id: this.id, name: this.name, type: this.type, img: this.img,
    system: plain(this.system), flags: plain(this.flags), effects: plain(this.effects),
    items: this.items.map(item => item.toObject()) }; }
  clone(patch) {
    const data = merge(this.toObject(), patch);
    return new TestActor(this.id, data);
  }
  async update(changes) { for (const [key, value] of Object.entries(changes)) setPath(this, key, value); return this; }
  async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = plain(value); return this; }
  async deleteEmbeddedDocuments(type, ids) {
    assert.equal(type, 'ActiveEffect');
    this.effects = this.effects.filter(effect => !ids.includes(effect.id ?? effect._id));
  }
  async createEmbeddedDocuments(type, entries) {
    assert.equal(type, 'ActiveEffect');
    const created = entries.map(data => ({ ...plain(data), id: randomID() }));
    this.effects.push(...created);
    return created;
  }
  async updateEmbeddedDocuments(type, updates) {
    assert.equal(type, 'ActiveEffect');
    for (const update of updates) {
      const effect = this.effects.find(entry => entry.id === update._id);
      for (const [path, value] of Object.entries(update)) if (path !== '_id') setPath(effect, path, value);
    }
  }
}

function encounter(actors) {
  const scene = { id: 'map', grid: { size: 100, type: 1, distance: 1 }, flags: {}, tiles: [], regions: [], walls: [],
    width: 3000, height: 3000, dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 3000, sceneHeight: 3000 } };
  const makeToken = (actor, x, y = 0, extra = {}) => {
    const document = { id: randomID(), name: actor.name, actor, actorId: actor.id, actorLink: false,
      parent: scene, x, y, width: 1, height: 1, disposition: 1, flags: {}, hidden: false, ...extra };
    document.uuid = `Scene.${scene.id}.Token.${document.id}`;
    document.toObject = () => ({ _id: document.id, actorId: document.actorId, name: document.name,
      actorLink: false, x: document.x, y: document.y, width: document.width, height: document.height,
      disposition: document.disposition, texture: {}, flags: plain(document.flags) });
    const token = { id: document.id, name: actor.name, actor, document, scene, checkCollision: () => false };
    document.object = token;
    scene.tokens.push(document);
    return token;
  };
  scene.tokens = [];
  const tokens = actors.map((actor, index) => makeToken(actor, index * 100));
  const entry = token => ({ id: randomID(), token: token.document, actor: token.actor, flags: {},
    async update(changes) { for (const [key, value] of Object.entries(changes)) setPath(this, key, value); },
    async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = plain(value); } });
  const combat = { id: 'encounter', round: 1, combatants: collection(tokens.map(entry)),
    flags: { [ID]: { phases: { round: 1, index: 0, types: ['Player', 'Enemy'],
      assignments: {}, activationRequired: false } } },
    async setFlag(scope, key, value) { this.flags[scope] ??= {}; this.flags[scope][key] = plain(value); },
    async createEmbeddedDocuments(type, data) {
      assert.equal(type, 'Combatant');
      const created = data.map(raw => entry(scene.tokens.find(token => token.id === raw.tokenId).object));
      this.combatants.push(...created);
      return created;
    } };
  for (const unit of combat.combatants) combat.flags[ID].phases.assignments[unit.id] = 'Player';
  scene.createEmbeddedDocuments = async (type, data) => {
    if (type === 'Token') return data.map(raw => {
      const actor = new TestActor(randomID(), raw.delta);
      const token = makeToken(actor, raw.x, raw.y, raw);
      token.document.actor = actor;
      token.actor = actor;
      return token.document;
    });
    assert.equal(type, 'Tile');
    const created = data.map(raw => ({ ...plain(raw), id: randomID(),
      async update(changes) { for (const [key, value] of Object.entries(changes)) setPath(this, key, value); } }));
    scene.tiles.push(...created);
    return created;
  };
  const gm = { id: 'gm', isGM: true, isSelf: true, targets: new Set() };
  globalThis.game = { user: gm, users: { activeGM: gm, get: () => gm }, combat, scenes: [scene],
    actors: new Map(actors.map(actor => [actor.id, actor])), settings: { get: () => false } };
  globalThis.canvas = { scene, grid: scene.grid, tokens: { placeables: tokens, controlled: [] } };
  globalThis.CONFIG = { sounds: { dice: '' }, Canvas: { polygonBackends: { move: { testCollision: () => false } } } };
  globalThis.foundry = { utils: { deepClone: plain, randomID },
    applications: { api: { DialogV2: { prompt: async () => '0', confirm: async () => true } },
      handlebars: { renderTemplate: async () => '<p>Combat</p>' } } };
  globalThis.ChatMessage = { getSpeaker: () => ({}), create: async data => data };
  return { scene, tokens, combat, gm };
}
const grant = (actor, key) => { actor.items.push(skill(key)); actor.system.skills.push(key); };
const boss = (actor, config = {}) => {
  actor.flags[ID] ??= {};
  actor.flags[ID].boss = { barriers: true, broken: [], markers: 0, skillThresholds: {}, ...config };
};

const tests = {
  'Targeted cells control large-unit range and actual forest defensive bonuses': () => {
    const hero = new TestActor('hero'), foe = new TestActor('foe');
    const { scene, tokens: [attacker, defender] } = encounter([hero, foe]);
    Object.assign(defender.document, { x: 300, width: 2, height: 2 });
    scene.tiles.push({ x: 400, y: 100, width: 100, height: 100, flags: { [ID]: { terrain: 'forest' } } });
    assert.equal(targetedDistance(attacker.document, defender.document, '0,0'), 3);
    assert.equal(targetedDistance(attacker.document, defender.document, '1,1'), 5);
    const standard = profileAtTargetCell(foe, defender.document, { x: 300, y: 0 });
    const forest = profileAtTargetCell(foe, defender.document, { x: 400, y: 100 });
    assert(forest.derived.avoid > standard.derived.avoid);
    assert.throws(() => targetedDistance(attacker.document, defender.document), /exact occupied square/);
  },
  'Final barrier break staggers through the next attacking phase, then Charge repairs exact cells': async () => {
    const hero = new TestActor('hero'), foe = new TestActor('boss');
    const { tokens: [attacker, defender], combat, gm } = encounter([hero, foe]);
    Object.assign(defender.document, { width: 2, height: 2 });
    boss(foe, { broken: ['0,0', '1,0', '0,1'] });
    assert.equal(bossCombatContext(attacker.document, defender.document, '1,1').defenderBarrier, true);
    await finishBossCombat(attacker.document, defender.document, '1,1', {});
    await finishBossCombat(attacker.document, defender.document, '1,1', {});
    assert.equal(readBossState(foe).broken.length, 4);
    assert.throws(() => assertBossCanAct(foe), /staggered/);
    await expireBossStagger(combat, [foe], 'Player', 1);
    await expireBossStagger(combat, [foe], 'Enemy', 2);
    assert.throws(() => assertBossCanAct(foe), /staggered/);
    await expireBossStagger(combat, [foe], 'Player', 2);
    assert.doesNotThrow(() => assertBossCanAct(foe));
    combat.flags[ID].phases.round = 2;
    foe.system.charge = 3;
    await resolveBossAction(defender, 'repair', '0,0;1,1', gm);
    assert.equal(foe.system.charge, 1);
    assert.deepEqual(readBossState(foe).broken.sort(), ['0,1', '1,0']);
    await assert.rejects(resolveBossAction(defender, 'repair', '0,1', gm), /spent|all barriers/i);
  },
  'Marker writeback unlocks gated HP and refills its new maximum without carrying statuses': async () => {
    const hero = new TestActor('hero', { system: { stats: { atk: 50, spd: 30 } } });
    const foe = new TestActor('boss');
    grant(foe, 'hp-3');
    boss(foe, { barriers: false, markers: 1, skillThresholds: { 'hp-3': 0 } });
    foe.effects.push({ id: 'poison', ...statusEffectData('poisoned') });
    const { tokens: [attackerToken, defenderToken] } = encounter([hero, foe]);
    const attacker = buildUnitProfile(hero), defender = buildUnitProfile(foe);
    assert.equal(defender.totals.hp, 30);
    const forecast = buildForecast({ attacker, defender });
    const result = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 10);
    await applyCombatResult({ attackerToken, defenderToken, forecast, profiles: { attacker, defender }, result });
    assert.equal(readBossState(foe).markers, 0);
    assert.equal(buildUnitProfile(foe).totals.hp, 33);
    assert.equal(foe.system.resources.hp.value, 33);
    assert.equal(foe.effects.length, 0);
    assert.equal(result.hp.defender, 33);
  },
  'Divide preserves stats and traits without skills, assigns the copy phase and prevents group healing': async () => {
    const actor = new TestActor('original', { system: { resources: { hp: { value: 21 } } } });
    grant(actor, 'gm.divide'); grant(actor, 'celerity'); grant(actor, 'monstrous');
    const { scene, tokens: [source], combat, gm } = encounter([actor]);
    const initial = buildUnitProfile(actor);
    await resolveBossAction(source, 'divide', JSON.stringify({ x: 100, y: 0 }), gm);
    const copy = scene.tokens.find(token => token.id !== source.id);
    assert.ok(copy);
    assert.equal(actor.system.resources.hp.value, 10);
    assert.equal(copy.actor.system.resources.hp.value, 10);
    assert.deepEqual(copy.actor.system.skills, []);
    assert.equal(copy.actor.system.money, 0);
    assert.deepEqual(buildUnitProfile(copy.actor).totals, initial.totals);
    assert.deepEqual(buildUnitProfile(copy.actor).traits, initial.traits);
    assert.equal(buildUnitProfile(copy.actor).derived.move, initial.derived.move);
    const entry = combat.combatants.find(entry => entry.token.uuid === copy.uuid);
    assert.equal(combat.flags[ID].phases.assignments[entry.id], 'Player');
    assert.equal(divisionHealingBlocked(actor), true);
    assert.equal(divisionHealingBlocked(copy.actor), true);
    scene.tokens.splice(scene.tokens.indexOf(copy), 1);
    assert.equal(divisionHealingBlocked(actor), false);
  },
  'Divide copies apply subsequently acquired Injured penalties without inheriting source statuses': async () => {
    for (const initiallyInjured of [false, true]) {
      const actor = new TestActor('original');
      grant(actor, 'gm.divide');
      if (initiallyInjured) actor.effects.push({ id: 'source-injury', ...statusEffectData('injured') });
      const { scene, tokens: [source], gm } = encounter([actor]);
      const initial = buildUnitProfile(actor);
      await resolveBossAction(source, 'divide', JSON.stringify({ x: 100, y: 0 }), gm);
      const copy = scene.tokens.find(token => token.id !== source.id).actor;
      assert.deepEqual(buildUnitProfile(copy).totals, initial.totals);
      copy.effects.push({ id: 'new-injury', ...statusEffectData('injured') });
      const injured = buildUnitProfile(copy);
      for (const key of ['atk', 'spd', 'def', 'res']) assert.equal(injured.totals[key], initial.totals[key] - 3);
      for (const key of ['hp', 'dex', 'luck']) assert.equal(injured.totals[key], initial.totals[key]);
      copy.effects = [];
      assert.deepEqual(buildUnitProfile(copy).totals, initial.totals);
    }
  },
  'Lethal post-combat damage persists marker loss, new gated maximum HP and status removal': async () => {
    const hero = new TestActor('hero');
    grant(hero, 'grisly-wound');
    const foe = new TestActor('boss', { system: { resources: { hp: { value: 3 } } } });
    grant(foe, 'hp-3');
    boss(foe, { barriers: false, markers: 1, skillThresholds: { 'hp-3': 0 } });
    foe.effects.push({ id: 'poison', ...statusEffectData('poisoned') });
    const { tokens: [attackerToken, defenderToken] } = encounter([hero, foe]);
    const attacker = buildUnitProfile(hero), defender = buildUnitProfile(foe);
    const forecast = buildForecast({ attacker, defender });
    const result = resolveCombat(forecast,
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 3, maxHp: 30 } }, () => 1);
    assert.equal(result.markersSpent.defender, 1);
    assert.equal(result.log.every(entry => !entry.hit), true, 'the lethal damage is post-combat only');
    await applyCombatResult({ attackerToken, defenderToken, forecast, profiles: { attacker, defender }, result });
    assert.equal(readBossState(foe).markers, 0);
    assert.equal(foe.system.resources.hp.value, 33);
    assert.equal(result.hp.defender, 33);
    assert.equal(foe.effects.length, 0);
  },
  'For a Cause sheds old statuses even when its zero-HP counterattack heals before writeback': async () => {
    const hero = new TestActor('hero', { system: { stats: { atk: 20 } } });
    const foe = new TestActor('cause', { system: { stats: { atk: 20 }, resources: { hp: { value: 10 } } } });
    foe.effects.push({ id: 'poison', ...statusEffectData('poisoned') });
    grant(foe, 'for-a-cause'); grant(foe, 'sol');
    const { tokens: [attackerToken, defenderToken] } = encounter([hero, foe]);
    const attacker = buildUnitProfile(hero), defender = buildUnitProfile(foe);
    const forecast = buildForecast({ attacker, defender, context: {
      techniques: [{ side: 'defender', strike: 0, skills: ['sol'] }]
    } });
    const steps = combatSteps(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 10, maxHp: 30 } }, () => 10);
    let step = steps.next();
    while (!step.done) step = steps.next(step.value.stage === 'knockout'
      ? { deferredKO: { encounterId: 'encounter', round: 2, phase: 'Player' } } : undefined);
    assert(step.value.hp.defender > 0);
    await applyCombatResult({ attackerToken, defenderToken, forecast, profiles: { attacker, defender }, result: step.value });
    assert.equal(foe.effects.length, 0);
    assert.equal(step.value.deferredKO.defender, undefined);
  },
  'Interrupted Divide resumes its single paid transaction rather than duplicating HP costs or copies': async () => {
    const actor = new TestActor('original');
    grant(actor, 'gm.divide');
    const { scene, tokens: [source], gm } = encounter([actor]);
    const create = scene.createEmbeddedDocuments;
    scene.createEmbeddedDocuments = async () => [];
    await assert.rejects(resolveBossAction(source, 'divide', '{"x":100,"y":0}', gm), /cancelled/);
    assert.equal(actor.system.resources.hp.value, 15);
    assert.ok(actor.flags[ID].divisionPending);
    scene.createEmbeddedDocuments = create;
    await resolveBossAction(source, 'divide', '', gm);
    assert.equal(actor.system.resources.hp.value, 15);
    assert.equal(scene.tokens.length, 2);
    assert.equal(actor.flags[ID].divisionPending, null);
  },
  'Siege uses an adjacent impassable Tile, consumes finite ammo and rejects an empty emplacement': async () => {
    const actor = new TestActor('hero');
    const { scene, tokens: [token] } = encounter([actor]);
    const armament = weapon('siege', 12);
    armament.uuid = 'Item.siege';
    globalThis.fromUuid = async uuid => uuid === armament.uuid ? armament : null;
    const [tile] = await scene.createEmbeddedDocuments('Tile', [{
      x: 100, y: 0, width: 100, height: 100, flags: { [ID]: { terrain: 'wall', siege: { weaponUuid: armament.uuid, ammo: 1 } } }
    }]);
    assert.equal(terrainAtCell(scene, { x: 100, y: 0 }, token.document), 'wall');
    assert.equal(adjacentSiege(token.document)[0], tile);
    const use = await loadSiege(token.document, tile.id);
    const profile = siegeProfile(actor, use);
    assert.equal(profile.usingSiege, true);
    assert.deepEqual(profile.equipped.range, { min: 3, max: 10 });
    await spendSiegeAmmo(use);
    assert.equal(tile.flags[ID].siege.ammo, 0);
    await assert.rejects(loadSiege(token.document, tile.id), /no ammunition/);
  },
  'Berserk includes in-range allies, forces an attack and leaves the target choice to the GM': async () => {
    const actor = new TestActor('berserk', { effects: [{ id: 'berserk', ...statusEffectData('berserk') }] });
    const ally = new TestActor('ally');
    const { tokens: [source, target] } = encounter([actor, ally]);
    assert.equal(berserkTargets(source)[0].token, target);
    assert.throws(() => assertBerserkOtherAction(source), /requires an attack/);
    assert.equal((await chooseBerserkTarget(source)).token, target);
    const siege = { ...buildUnitProfile(actor), usingSiege: true,
      equipped: { ...buildUnitProfile(actor).equipped, group: 'siege', range: { min: 3, max: 10 } } };
    assert.deepEqual(berserkTargets(source, siege), [], 'an adjacent unit is inside siege minimum range');
    target.document.x = 500;
    assert.equal((await chooseBerserkTarget(source, siege)).token, target);
    target.document.x = 1000;
    assert.deepEqual(berserkTargets(source), []);
    assert.doesNotThrow(() => assertBerserkOtherAction(source));
  },
  'Siege Actor tokens enforce adjacency and independent finite or unlimited ammunition': async () => {
    const hero = new TestActor('hero'), emplacement = new TestActor('ballista');
    emplacement.type = 'mapObject';
    emplacement.system = { kind: 'siege', maxHP: 30, resources: { hp: { value: 30 } },
      openState: 'closed', lootUuid: '', wallIds: '', weaponUuid: 'Item.ballista', ammo: 2,
      terrainKey: 'forest', terrainPriority: 0 };
    const foe = new TestActor('foe');
    const { scene, tokens: [token, siege, target], gm } = encounter([hero, emplacement, foe]);
    scene.setFlag = async (scope, key, value) => setPath(scene, `flags.${scope}.${key}`, value);
    target.document.x = 500;
    const armament = weapon('siege', 12);
    globalThis.fromUuid = async uuid => uuid === 'Item.ballista' ? armament : null;
    assert.equal(adjacentSiege(token.document)[0], siege.document);
    const id = siegeEmplacementId(siege.document);
    assert.equal(terrainAtCell(scene, siege.document, token.document), 'wall');
    const use = await loadSiege(token.document, id);
    const profile = siegeProfile(hero, use);
    assert.equal(profile.usingSiege, true);
    assert.deepEqual(profile.equipped.range, { min: 3, max: 10 });
    const { resolveAuthoritativeCombat } = await import('../modules/combat/authority.ts');
    const previousRoll = globalThis.Roll;
    globalThis.Roll = class {
      constructor(formula) { this.count = Number.parseInt(formula, 10); }
      async evaluate() {
        this.dice = [{ results: Array.from({ length: this.count }, () => ({ result: 10 })) }];
        return this;
      }
    };
    try { await resolveAuthoritativeCombat(token, target, gm, [], [], {}, { siegeId: id }); }
    finally { globalThis.Roll = previousRoll; }
    assert.equal(emplacement.system.ammo, 1);
    assert.equal(foe.system.resources.hp.value, 23, '12 siege Might - 5 Defense, without the user Attack stat');
    assert.equal(hero.system.inventory.equipped, 'w');
    await assert.rejects(spendSiegeAmmo(use), /changed/);
    emplacement.system.ammo = -1;
    await spendSiegeAmmo(await loadSiege(token.document, id));
    assert.equal(emplacement.system.ammo, -1);
    emplacement.system.ammo = 0;
    await assert.rejects(loadSiege(token.document, id), /no ammunition/);
    emplacement.system.ammo = 1;
    siege.document.hidden = true;
    await assert.rejects(loadSiege(token.document, id, { isGM: false }), /visible/);
    game.user.isGM = false;
    await assert.rejects(loadSiege(token.document, id), /visible/);
    siege.document.hidden = false; siege.document.x = 200;
    await assert.rejects(loadSiege(token.document, id), /adjacent/);
  },
  'GM siege placement offers clear locations rather than covering the adjacent allied unit': async () => {
    const { scene, tokens: [token] } = encounter([new TestActor('hero'), new TestActor('neighbor')]);
    const item = weapon('siege');
    globalThis.fromUuid = async () => item;
    foundry.applications.api.DialogV2.prompt = async () => ({ uuid: 'Item.siege', ammo: '2', position: '0' });
    await placeSiege(token);
    assert.equal(scene.tiles.length, 1);
    assert.notDeepEqual({ x: scene.tiles[0].x, y: scene.tiles[0].y }, { x: 100, y: 0 });
    assert.equal(scene.tiles[0].flags[ID].siege.ammo, 2);
  },
  'Forager and Animal Friend restore HP through the real phase lifecycle without Camaraderie': async () => {
    const actor = new TestActor('forager', { system: { terrain: 'forest', resources: { hp: { value: 10 } } } });
    const ally = new TestActor('furred', { system: { movementType: 'cavalry' } });
    grant(actor, 'forager'); grant(actor, 'animal-friend');
    const { combat } = encounter([actor, ally]);
    await onPhaseStart(combat, combat.flags[ID].phases.assignments, 'Player');
    assert.equal(actor.system.resources.hp.value, 14);
  },
  'Rally triggers Perfect Pitch in radius two and Fancy Footwork only adjacent, never on its user': async () => {
    const actor = new TestActor('performer', { system: { resources: { hp: { value: 10 } } } });
    grant(actor, 'rally-offenses'); grant(actor, 'perfect-pitch'); grant(actor, 'fancy-footwork');
    const adjacent = new TestActor('near', { system: { resources: { hp: { value: 10 } } } });
    const distant = new TestActor('far', { system: { resources: { hp: { value: 10 } } } });
    const { tokens: [source, target], gm } = encounter([actor, adjacent, distant]);
    const plan = validateActionSkills(source, target, ['rally-offenses'], gm);
    await applyActionSkills(plan);
    assert.equal(actor.system.resources.hp.value, 10);
    assert.equal(adjacent.system.resources.hp.value, 15);
    assert.equal(distant.system.resources.hp.value, 15);
    assert(adjacent.effects.some(effect => effect.name.includes('Fancy Footwork')));
    assert(!distant.effects.some(effect => effect.name.includes('Fancy Footwork')));
  }
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try { await run(); console.log(`  ok  ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name}\n${error.stack}`); }
}
console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} boss and lifecycle checks passed.`);
process.exitCode = failed ? 1 : 0;
