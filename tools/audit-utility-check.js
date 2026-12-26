import assert from 'node:assert/strict';
import { SYSTEM_ID } from '../modules/constants.ts';
import { checkDegree, promptUnitCheck, rollCombatStatCheck, rollNonCombatCheck, validateCheckDC } from '../modules/checks.ts';
import { advanceUtilityPhase, promptUtilityItem, registerUtilityItems, triggerMineOnMovement, utilityDestinations } from '../modules/mapObjects/utilityItems.ts';
import { terrainAtCell } from '../modules/automation/terrain.ts';
import { landingError } from '../modules/combat/placement.ts';
import { movementCost } from '../modules/combat/movement.ts';
import { beginMovementReset, endMovementReset } from '../modules/combat/movementResetState.ts';
import { withTurnLock } from '../modules/combat/turnLock.ts';

const notices = [];
const loggedRolls = [];
const notifications = [];

function assignPaths(target, changes) {
  for (const [path, value] of Object.entries(changes)) {
    const keys = path.split('.');
    let node = target;
    for (const key of keys.slice(0, -1)) node = node[key] ??= {};
    node[keys.at(-1)] = structuredClone(value);
  }
}

globalThis.document = {
  createElement() {
    let text = '';
    return {
      set textContent(value) { text = String(value); },
      get innerHTML() {
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }
    };
  }
};

const dice = [];
class TestRoll {
  constructor(formula) { this.formula = formula; }
  async evaluate() {
    const results = dice.shift();
    assert.ok(results, `No test dice supplied for ${this.formula}`);
    const keepLow = /kl1/.test(this.formula);
    const keepHigh = /kh1/.test(this.formula);
    const kept = keepLow ? Math.min(...results) : keepHigh ? Math.max(...results) : results[0];
    this.dice = [{ faces: 20, results: results.map(result => ({ result, active: result === kept })) }];
    const modifier = Number(/\+\s*(\d+)/.exec(this.formula)?.[1] ?? 0);
    this.total = kept + modifier;
    return this;
  }
  async toMessage(options) {
    loggedRolls.push({ formula: this.formula, options });
    return { roll: this, options };
  }
}
globalThis.Roll = TestRoll;
globalThis.ChatMessage = {
  getSpeaker: () => ({ alias: 'Unit' }),
  async create(data) {
    notices.push(data);
    if (data.rolls?.length) loggedRolls.push({ formula: data.rolls[0].formula, options: { flavor: `${data.flavor ?? ''} ${data.content ?? ''}` }, data });
    return data;
  }
};

assert.equal(checkDegree(10, 10, 10), 'success, but at a minor cost');
assert.equal(checkDegree(9, 10, 9), 'failure or success at a great cost');
assert.equal(checkDegree(5, 10, 5), 'complete failure');
assert.equal(checkDegree(6, 10, 6), 'failure or success at a great cost');
assert.equal(checkDegree(10, 10, 1), 'complete failure');
assert.equal(checkDegree(10, 10, 20), 'complete success');
assert.equal(checkDegree(11, 10, 11), 'success at no cost');
assert.equal(checkDegree(14, 10, 14), 'success at no cost');
assert.equal(checkDegree(15, 10, 15), 'complete success');
for (const invalid of [0, 21, 2.5, NaN, Infinity, '9']) {
  assert.throws(() => validateCheckDC(invalid));
}
validateCheckDC(1);
validateCheckDC(20);

function checkActor(statValue) {
  const stats = { hp: 15, atk: 3, spd: 3, dex: 3, def: 3, res: 3, luck: 3 };
  return {
    id: 'check-hero', uuid: 'Actor.check-hero', name: 'Check Hero', type: 'unit', isOwner: true,
    flags: {}, effects: [], items: new Map(),
    system: {
      level: 1, stats, bonuses: {}, temp: {}, modifiers: {}, nonCombat: {
        strength: statValue, intellect: 0, perception: 0, charisma: 0
      },
      resources: { hp: { value: 15 } }, movementType: 'infantry', size: 'medium', terrain: 'plain',
      status: 'healthy', skills: [], gauge: 0, charge: 0,
      inventory: { equipped: '', weapons: [], items: [] }
    }
  };
}

const advActor = checkActor(3);
dice.push([2, 19, 8]);
const advantage = await rollNonCombatCheck(advActor, 'strength', 12);
assert.equal(loggedRolls.at(-1).formula, '3d20kh1');
assert.deepEqual(advantage.dice, [2, 19, 8]);
assert.equal(advantage.total, 19);
assert.equal(advantage.degree, 'complete success');
assert.match(loggedRolls.at(-1).options.flavor, /strength/);
const advantageCard = loggedRolls.at(-1).data.content;
assert.equal((advantageCard.match(/class="hol-die d20/g) ?? []).length, 3, 'every rolled die is shown');
assert.equal((advantageCard.match(/is-dropped/g) ?? []).length, 2, 'only the kept die is highlighted');
assert.match(advantageCard, /= <strong>19<\/strong>[\s\S]*vs DC 12/);

const disadvActor = checkActor(0);
dice.push([18, 1]);
const disadvantage = await rollNonCombatCheck(disadvActor, 'strength', 12);
assert.equal(loggedRolls.at(-1).formula, '2d20kl1');
assert.equal(disadvantage.natural, 1);
assert.equal(disadvantage.degree, 'complete failure');
assert.equal(loggedRolls.length, 2, 'rolls must be posted to chat');
await assert.rejects(() => rollNonCombatCheck(advActor, 'invalid', 12));
await assert.rejects(() => rollNonCombatCheck(advActor, 'strength', 21));

const combatActor = checkActor(1);
combatActor.system.stats.dex = 12;
dice.push([5]);
const combatCheck = await rollCombatStatCheck(combatActor, 'hit', 9);
assert.equal(loggedRolls.at(-1).formula, '1d20 + 3');
assert.equal(combatCheck.total, 8);
assert.match(loggedRolls.at(-1).data.content, />5<\/span><\/span> <span class="hol-roll-mod">\+ 3<\/span> <span class="hol-roll-total">= <strong>8<\/strong>/,
  'checks show the die face, then + modifier = total');
assert.equal(combatCheck.degree, 'failure or success at a great cost');
await assert.rejects(() => rollCombatStatCheck(combatActor, 'crit', 9));

let dialogValues = null;
let dialogContent = '';
globalThis.foundry = { applications: { api: { DialogV2: {
  async prompt(config) {
    dialogContent = config.content;
    if (!dialogValues) return null;
    const form = { elements: { namedItem: name => ({ value: dialogValues[name] }) } };
    return config.ok.callback({}, { form });
  }
} } } };
dialogValues = { stat: 'fate', dc: '12' };
combatActor.system.stats.luck = 10;
dice.push([3, 17]);
await promptUnitCheck(combatActor);
assert.match(dialogContent, /value="acrobatics"/);
assert.match(dialogContent, /value="hit"/);
assert.match(dialogContent, /value="atk"/);
assert.equal(loggedRolls.at(-1).formula, '2d20kh1', 'derived Fate rolls its actual dice count');
assert.match(loggedRolls.at(-1).options.flavor, /DC 12/);
dialogValues = { stat: 'avoid', dc: '15' };
dice.push([8]);
await promptUnitCheck(combatActor);
assert.match(loggedRolls.at(-1).formula, /^1d20/);
assert.match(loggedRolls.at(-1).options.flavor, /Avoid.*DC 15/);
dialogValues = { stat: 'atk', dc: '9' };
dice.push([6]);
await promptUnitCheck(combatActor);
assert.equal(loggedRolls.at(-1).formula, '1d20 + 3');
assert.match(loggedRolls.at(-1).options.flavor, /Attack.*DC 9/);
dialogValues = { stat: 'crit', dc: '9' };
await assert.rejects(() => promptUnitCheck(combatActor), /valid check stat/);
dialogValues = { stat: 'hit', dc: '' };
await assert.rejects(() => promptUnitCheck(combatActor), /Difficulty/);
dialogValues = null;
const beforeCancel = loggedRolls.length;
await promptUnitCheck(combatActor);
assert.equal(loggedRolls.length, beforeCancel, 'cancelling the selector rolls nothing');

globalThis.ui = { notifications: {
  info: text => notifications.push(text),
  error: text => notifications.push(text),
  warn: text => notifications.push(text)
} };
globalThis.game = {
  users: { activeGM: { id: 'gm', isGM: true, isSelf: true } },
  actors: { contents: [] },
  combat: null
};
globalThis.canvas = { scene: null, tokens: { placeables: [] } };
const hooks = new Map();
globalThis.Hooks = { on(name, callback) { hooks.set(name, callback); } };
registerUtilityItems();

function makeScene(round) {
  const scene = {
    id: 'audit-scene',
    flags: { [SYSTEM_ID]: {} },
    grid: { size: 100, type: 1 },
    tiles: [],
    tokens: [],
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); },
    async deleteEmbeddedDocuments(type, ids) {
      assert.equal(type, 'Tile');
      if (this.failDeleteOnce) {
        this.failDeleteOnce = false;
        throw new Error('injected delete failure');
      }
      const deleted = this.tiles.filter(tile => ids.includes(tile.id));
      this.tiles = this.tiles.filter(tile => !ids.includes(tile.id));
      return deleted;
    }
  };
  const combat = {
    id: 'audit-combat', scene, round,
    combatants: [],
    flags: { [SYSTEM_ID]: { phases: {
      types: ['Player'], assignments: { hero: 'Player' }, index: 0, round
    } } }
  };
  return { scene, combat };
}

function makeTile(scene, id, x, state) {
  const tile = {
    id, x, y: 0, width: 100, height: 100, rotation: 0, parent: scene,
    flags: { [SYSTEM_ID]: { utilityItem: structuredClone(state) } },
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); }
  };
  scene.tiles.push(tile);
  return tile;
}

function makeVictim(scene) {
  const actor = {
    id: 'hero', uuid: 'Actor.hero', name: 'Hero', type: 'unit', flags: {}, effects: [],
    system: { resources: { hp: { value: 25 } } },
    async update(changes) { assignPaths(this, changes); }
  };
  const token = {
    id: 'hero', uuid: 'Scene.audit-scene.Token.hero', name: 'Hero', actor, parent: scene,
    x: 0, y: 0, width: 1, height: 1, disposition: 1
  };
  scene.tokens.push(token);
  scene.tokens.get = id => scene.tokens.find(entry => entry.id === id);
  return { actor, token };
}

{
  const { scene, combat } = makeScene(1);
  scene.regions = [];
  scene.dimensions = { sceneX: 0, sceneY: 0, sceneWidth: 1000, sceneHeight: 1000 };
  scene.createEmbeddedDocuments = async function (type, entries) {
    assert.equal(type, 'Tile');
    return entries.map(data => {
      const tile = { ...structuredClone(data), id: `terrain-${this.tiles.length}`, parent: this,
        async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); } };
      this.tiles.push(tile);
      return tile;
    });
  };
  const actor = checkActor(1);
  actor.testUserPermission = () => true;
  actor.system.inventory.items = ['barrier'];
  const item = { id: 'barrier', name: 'Shine Barrier', type: 'consumable',
    system: { uses: 2 }, flags: { [SYSTEM_ID]: { sourceId: 'consumable.shinebarrier' } },
    toObject() { return { _id: this.id, name: this.name, type: this.type,
      system: structuredClone(this.system), flags: structuredClone(this.flags) }; } };
  actor.items.set(item.id, item);
  actor.items.map = callback => Array.from(actor.items.values()).map(callback);
  actor.update = async function (changes) {
    if (changes.items) {
      for (const source of changes.items) this.items.get(source._id).system = source.system;
      changes = { ...changes };
      delete changes.items;
    }
    assignPaths(this, changes);
  };
  const tokenDocument = { id: 'hero', uuid: 'Scene.audit-scene.Token.hero', name: 'Hero',
    actor, parent: scene, x: 100, y: 100, width: 1, height: 1, disposition: 1, flags: {} };
  const token = { id: tokenDocument.id, actor, document: tokenDocument };
  scene.tokens.push(tokenDocument);
  const combatant = { id: 'hero', actor, token: tokenDocument, flags: {},
    async setFlag(scope, key, value) { assignPaths(this, { [`flags.${scope}.${key}`]: value }); } };
  combat.combatants.push(combatant);
  const gm = { id: 'gm', isGM: true, isSelf: true };
  game.user = gm;
  game.users.activeGM = gm;
  game.combat = combat;
  canvas.scene = scene;
  foundry.utils = { randomID: () => 'barrier-request' };
  const target = { x: 200, y: 100 };
  const index = utilityDestinations(token).findIndex(point => point.x === target.x && point.y === target.y);
  assert.notEqual(index, -1);
  dialogValues = { square: String(index) };
  await promptUtilityItem(token, item.id);
  dialogValues = null;
  assert.equal(actor.items.get(item.id).system.uses, 1);
  assert.equal(scene.tiles.length, 1);
  assert.equal(scene.tiles[0].flags[SYSTEM_ID].terrain, 'wall', 'barrier is persisted as actual wall terrain');
  assert.equal(scene.tiles[0].flags[SYSTEM_ID].utilityItem.kind, 'shineBarrier');
  const mover = { ...tokenDocument, id: 'mover', uuid: 'Scene.audit-scene.Token.mover', x: 200, y: 200 };
  assert.equal(terrainAtCell(scene, target, mover), 'wall');
  assert.match(landingError(mover, target), /cannot enter/);
  assert.throws(() => movementCost(mover, [{ x: 200, y: 200 }, target]), /cannot cross Wall/);
}

const { scene: mineScene, combat: mineCombat } = makeScene(2);
const { actor: victim, token: victimToken } = makeVictim(mineScene);
const mine = makeTile(mineScene, 'mine-a', 0, {
  version: 1, kind: 'mine', sourceActorUuid: 'Actor.source', sourceTokenUuid: 'Token.source',
  sourcePhase: 'Player', startedRound: 1, damage: 10, status: 'armed', requestId: 'request-a'
});
game.combat = mineCombat;
game.actors.contents = [victim];
canvas.scene = mineScene;
await Promise.all([
  triggerMineOnMovement(victimToken),
  triggerMineOnMovement(victimToken)
]);
assert.equal(victim.system.resources.hp.value, 15, 'concurrent triggers apply damage only once');
assert.deepEqual(victim.flags[SYSTEM_ID].mineReceipts, ['audit-scene:mine-a']);
assert.equal(mineScene.tiles.length, 0, 'triggered Mine is removed');
assert.equal(notices.filter(message => /triggered a Mine/.test(message.content)).length, 1);

for (const deferred of [true, false]) {
  const { scene, combat } = makeScene(2);
  const { actor, token } = makeVictim(scene);
  actor.system.resources.hp.value = 5;
  actor.effects.push({ id: 'poison', flags: { [SYSTEM_ID]: { status: { key: 'poisoned' } } } });
  actor.update = async function (changes) {
    assignPaths(this, changes);
    if (deferred && changes['system.resources.hp.value'] === 0) {
      assignPaths(this, { [`flags.${SYSTEM_ID}.deferredKO`]: {
        encounterId: combat.id, phase: 'Player', round: 3
      } });
    }
  };
  actor.deleteEmbeddedDocuments = async function (_type, ids) {
    this.effects = this.effects.filter(effect => !ids.includes(effect.id));
  };
  makeTile(scene, `mine-ko-${deferred}`, 0, {
    version: 1, kind: 'mine', sourceActorUuid: 'Actor.source', sourceTokenUuid: 'Token.source',
    sourcePhase: 'Player', startedRound: 1, damage: 10, status: 'armed', requestId: `ko-${deferred}`
  });
  game.combat = combat;
  game.actors.contents = [actor];
  canvas.scene = scene;
  await triggerMineOnMovement(token);
  assert.equal(actor.system.resources.hp.value, 0, 'Mine damage retains the real zero HP');
  assert.equal(actor.effects.length, deferred ? 1 : 0,
    'a deferred-KO survivor keeps statuses; a defeated unit clears them');
}

const { scene: pathScene, combat: pathCombat } = makeScene(2);
const { actor: pathVictim, token: pathToken } = makeVictim(pathScene);
makeTile(pathScene, 'crossed-mine', 100, {
  version: 1, kind: 'mine', sourceActorUuid: 'Actor.source', sourceTokenUuid: 'Token.source',
  sourcePhase: 'Player', startedRound: 1, damage: 10, status: 'armed', requestId: 'path-a'
});
game.combat = pathCombat;
game.actors.contents = [pathVictim];
canvas.scene = pathScene;
pathToken.x = 100;
beginMovementReset(pathToken);
hooks.get('moveToken')(pathToken, {
  origin: { x: 200, y: 0 }, passed: { waypoints: [] }, destination: { x: 100, y: 0 }
});
endMovementReset(pathToken);
await withTurnLock(async () => {});
assert.equal(pathVictim.system.resources.hp.value, 25, 'a movement reset does not trigger a mine on its return path');
assert.equal(pathScene.tiles.length, 1);
pathToken.x = 200;
hooks.get('moveToken')(pathToken, {
  origin: { x: 0, y: 0 }, passed: { waypoints: [{ x: 100, y: 0 }] }, destination: { x: 200, y: 0 }
});
await triggerMineOnMovement(pathToken);
assert.equal(pathVictim.system.resources.hp.value, 25, 'crossing a mine without stopping does not trigger it');
assert.equal(pathScene.tiles.length, 1);
pathToken.x = 100;
hooks.get('moveToken')(pathToken, {
  origin: { x: 200, y: 0 }, passed: { waypoints: [] }, destination: { x: 100, y: 0 }
});
await triggerMineOnMovement(pathToken);
assert.equal(pathVictim.system.resources.hp.value, 15, 'ending movement on a mine triggers it once');
assert.equal(pathScene.tiles.length, 0);

const { scene: retryScene, combat: retryCombat } = makeScene(2);
const { actor: retryVictim, token: retryToken } = makeVictim(retryScene);
makeTile(retryScene, 'mine-retry', 0, {
  version: 1, kind: 'mine', sourceActorUuid: 'Actor.source', sourceTokenUuid: 'Token.source',
  sourcePhase: 'Player', startedRound: 1, damage: 10, status: 'armed', requestId: 'request-retry'
});
retryScene.failDeleteOnce = true;
game.combat = retryCombat;
game.actors.contents = [retryVictim];
canvas.scene = retryScene;
await assert.rejects(() => triggerMineOnMovement(retryToken), /injected delete failure/);
assert.equal(retryVictim.system.resources.hp.value, 15);
assert.equal(retryScene.tiles[0].flags[SYSTEM_ID].utilityItem.status, 'resolved');
await triggerMineOnMovement(retryToken);
assert.equal(retryVictim.system.resources.hp.value, 15, 'restart recovery must not deal duplicate damage');
assert.equal(retryScene.tiles.length, 0);

const { scene: durationScene, combat: durationCombat } = makeScene(2);
durationScene.flags[SYSTEM_ID].utilityItems = {
  version: 1,
  torches: [{
    id: 'torch-one', sourceActorUuid: 'Actor.one', sourceTokenUuid: 'Token.one',
    sourcePhase: 'Player', startedRound: 1, remaining: 1
  }]
};
const barrier = makeTile(durationScene, 'barrier-one', 100, {
  version: 1, kind: 'shineBarrier', sourceActorUuid: 'Actor.one',
  sourceTokenUuid: 'Token.one', sourcePhase: 'Player', startedRound: 1, remaining: 1
});
game.combat = durationCombat;
canvas.scene = durationScene;
const noticeStart = notices.length;
await advanceUtilityPhase(durationCombat, 'Player');
assert.equal(durationScene.tiles.length, 0, 'barrier expiry removes its persistent Terrain Tile');
assert.equal(barrier.flags[SYSTEM_ID].utilityItem.remaining, 1, 'expired tile data is not mutated in place');
assert.deepEqual(durationScene.flags[SYSTEM_ID].utilityItems.torches, []);
assert.ok(notices.slice(noticeStart).some(message => /conceal any Fog Zones/.test(message.content)));

const { scene: overlapScene, combat: overlapCombat } = makeScene(2);
overlapScene.flags[SYSTEM_ID].utilityItems = {
  version: 1,
  torches: [
    { id: 'torch-old', sourceActorUuid: 'Actor.one', sourceTokenUuid: 'Token.one',
      sourcePhase: 'Player', startedRound: 1, remaining: 1 },
    { id: 'torch-new', sourceActorUuid: 'Actor.two', sourceTokenUuid: 'Token.two',
      sourcePhase: 'Player', startedRound: 2, remaining: 2 }
  ]
};
game.combat = overlapCombat;
canvas.scene = overlapScene;
const overlapStart = notices.length;
await advanceUtilityPhase(overlapCombat, 'Player');
assert.equal(overlapScene.flags[SYSTEM_ID].utilityItems.torches.length, 1);
const remainingTorch = overlapScene.flags[SYSTEM_ID].utilityItems.torches[0];
await advanceUtilityPhase(overlapCombat, 'Player');
assert.equal(overlapScene.flags[SYSTEM_ID].utilityItems.torches[0].remaining, remainingTorch.remaining,
  'reprocessing one source phase cannot shorten Torch duration twice');
assert.ok(!notices.slice(overlapStart).some(message => /conceal any Fog Zones/.test(message.content)),
  'an overlapping Torch prevents premature concealment');

overlapCombat.flags[SYSTEM_ID].phases.round = 3;
await advanceUtilityPhase(overlapCombat, 'Player');
assert.equal(overlapScene.flags[SYSTEM_ID].utilityItems.torches.length, 1);
overlapCombat.flags[SYSTEM_ID].phases.round = 4;
await advanceUtilityPhase(overlapCombat, 'Player');
assert.equal(overlapScene.flags[SYSTEM_ID].utilityItems.torches.length, 0);
assert.ok(notices.slice(overlapStart).some(message => /conceal any Fog Zones/.test(message.content)),
  'concealment is requested after the final Torch expires');

console.log('Utility item and non-combat check audit passed.');
