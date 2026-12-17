import assert from 'node:assert/strict';
import {
  applyFancyFootwork, applyHuntersGrasp, deferredKOClock, expireHuntersGrasp,
  hasPersonal, heritorTriangleAdvantage, hunterGraspActive, isLivingActor, isLivingProfile,
  itemMagnitude, nextPersonalTurn, peacebringerPenalty, personalCombatBonuses,
  personalStatBonuses, personalTurnHealing, reviewForACause, shiningArmorApplies
} from '../modules/personalSkills.ts';
import { clearPhaseSkillBuffs } from '../modules/effects/buffs.ts';
import { expireDeferredKO } from '../modules/optionalRules.ts';
import { checkSkillEligibility, skillSlotError } from '../modules/skills.ts';
import { readFile } from 'node:fs/promises';

const ID = 'heroes-of-lite';
const profile = (skills = [], hp = 20) => ({
  skills: new Set(skills), totals: { hp: 20 }, currentHP: hp, nonCombatStats: { charisma: 3 },
  equipped: { tags: new Set() }, terrainKey: 'plain', traits: []
});
class FakeActor {
  constructor(skills = []) {
    this.uuid = `actor-${Math.random()}`;
    this.flags = { [ID]: {} };
    this.system = { resources: { hp: { value: 10 } }, skills: skills.map((_, i) => String(i)) };
    this.items = new Map(skills.map((name, i) => [String(i), {
      id: String(i), type: 'skill', name, flags: { [ID]: { skillKey: name } }
    }]));
    this.effects = [];
  }
  async setFlag(_scope, key, value) { this.flags[ID][key] = value; }
  async update(changes) {
    for (const [key, value] of Object.entries(changes)) {
      if (key.startsWith(`flags.${ID}.`)) this.flags[ID][key.slice(`flags.${ID}.`.length)] = value;
      if (key === 'system.resources.hp.value') this.system.resources.hp.value = value;
    }
  }
  async createEmbeddedDocuments(_type, documents) {
    this.effects.push(...documents.map((data, i) => ({ id: `effect-${this.effects.length + i}`, ...data })));
  }
  async deleteEmbeddedDocuments(_type, ids) { this.effects = this.effects.filter(effect => !ids.includes(effect.id)); }
}
const actor = new FakeActor(['resourceful']);
assert.equal(itemMagnitude(actor), 2);
actor.flags[ID].boss = { markers: 2, skillThresholds: { 0: 1 } };
assert.equal(itemMagnitude(actor), 1);
actor.flags[ID].boss.markers = 1;
assert.equal(itemMagnitude(actor), 2);
actor.system.skills = [];
assert.equal(itemMagnitude(actor), 1);
assert.equal(hasPersonal(actor, 'resourceful'), false);

const self = profile(['figurehead', 'chivalry', 'hunters-boon', 'opportunist', 'in-extremis'], 5);
const foe = profile([], 20);
assert.deepEqual(personalCombatBonuses(self, foe, { adjacentAllies: 2, foeCanCounter: false }), {
  might: 3, attack: 4, hit: 2, damageDealt: 2, damageTaken: -2, forceDisadvantage: false
});
foe.currentHP = 9;
assert.deepEqual(personalCombatBonuses(self, foe, { adjacentAllies: 1, foeCanCounter: true }), {
  might: 0, attack: 0, hit: 3, damageDealt: 0, damageTaken: 0, forceDisadvantage: false
});
assert.deepEqual(personalStatBonuses(new Set(['tactically-minded']), 10, 20), { atk: -2, def: 2, res: 2 });
assert.deepEqual(personalStatBonuses(new Set(['tactically-minded']), 11, 20), { atk: 0, def: 0, res: 0 });
for (const [key, tag] of [['heritor-of-feathers', 'effective:winged'], ['heritor-of-furs', 'effective:furred'], ['heritor-of-scales', 'effective:scaled']]) {
  assert.equal(heritorTriangleAdvantage(profile([key]), new Set([tag])), true);
  assert.equal(heritorTriangleAdvantage(profile([key]), new Set(['effective:fiendish'])), false);
}
assert.equal(shiningArmorApplies(profile(['shining-armor']), profile([], 5)), true);
assert.equal(shiningArmorApplies(profile(['shining-armor']), profile([], 6)), false);
const farmer = profile(['forager', 'animal-friend']);
farmer.terrainKey = 'forest';
const animal = profile(); animal.traits = ['Furred'];
assert.equal(personalTurnHealing(farmer, [animal]), 4);
assert.equal(personalTurnHealing(farmer, []), 2);
assert.equal(peacebringerPenalty([{ self: true, distance: 0, skills: new Set(['peacebringer']) }]), 0);
assert.equal(peacebringerPenalty([{ self: false, distance: 2, skills: new Set(['peacebringer']) },
  { self: false, distance: 1, skills: new Set(['peacebringer']) }]), -2);

const source = new FakeActor(['hunters-grasp']), target = new FakeActor();
const combat = { id: 'combat', flags: { [ID]: { phases: {
  types: ['player', 'enemy'], assignments: { a: 'player', b: 'enemy' }, index: 0, round: 3
} } }, combatants: [{ id: 'a', actor: source }, { id: 'b', actor: target }] };
await applyHuntersGrasp(source, target, combat, 'enemy');
assert.equal(hunterGraspActive(target), true);
await expireHuntersGrasp(target, combat, 'player', 3);
assert.equal(hunterGraspActive(target), true);
await expireHuntersGrasp(target, combat, 'enemy', 3);
assert.equal(hunterGraspActive(target), false);
const skill = { id: 'fancy', uuid: 'skill.fancy', img: '' };
await applyFancyFootwork(source, target, skill, combat, 'player');
await applyFancyFootwork(source, target, skill, combat, 'player');
assert.equal(target.effects.length, 1);
assert.deepEqual(target.effects[0].changes.map(change => change.value), [2, 2]);
await clearPhaseSkillBuffs(target, 'combat', 'phaseStart', 'enemy');
assert.equal(target.effects.length, 1);
await clearPhaseSkillBuffs(target, 'combat', 'phaseStart', 'player');
assert.equal(target.effects.length, 0);

const clock = nextPersonalTurn(target, combat);
assert.deepEqual(clock, { encounterId: 'combat', phase: 'enemy', round: 3 });
target.system.resources.hp.value = 0;
target.flags[ID].deferredKO = clock;
assert.equal(isLivingActor(target), true);
assert.equal(isLivingProfile({ currentHP: 0, deferredKO: true }), true);
assert.deepEqual(deferredKOClock(target), clock);
globalThis.game = { settings: { get: () => false }, combat };
assert.equal(await expireDeferredKO(target, combat, 'player', 3), false);
assert.equal(await expireDeferredKO(target, combat, 'enemy', 3), true);
assert.equal(isLivingActor(target), false);
const classic = new FakeActor();
classic.system.resources.hp.value = 0;
classic.flags[ID].deferredKO = clock;
game.settings.get = (_system, setting) => setting === 'classicMode';
game.combat = { ...combat, flags: { [ID]: { phases: { ...combat.flags[ID].phases, index: 1 } } } };
assert.equal(await expireDeferredKO(classic, game.combat, 'enemy', 3), true);
assert.deepEqual(classic.flags[ID].knockout, { encounter: 'combat', phase: 'enemy', round: 3, removed: '' });

const seeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));
const figurehead = seeds.find(seed => seed.id === 'skill.figurehead');
const candidate = { name: figurehead.name, system: { typeGroup: figurehead.typeGroup, prerequisite: figurehead.prereq } };
const context = { level: 1, movementType: 'infantry', weaponProficiencies: new Set(), trait: '',
  knownSlugs: new Set(), hasCombatArt: false, isGM: false, allowPersonal: false };
assert.equal(checkSkillEligibility(candidate, context).ok, false);
assert.equal(checkSkillEligibility(candidate, { ...context, allowPersonal: true }).ok, true);
assert.equal(skillSlotError(candidate, 1, [null, null], 1), null);
assert.match(skillSlotError(candidate, 0, [null, null], 1), /personal/i);

globalThis.Actor = class { async _preUpdate() {} };
globalThis.ui = { notifications: { error() {}, warn() {} } };
globalThis.foundry = {
  utils: { setProperty(object, path, value) {
    const parts = path.split('.');
    let node = object;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)] = value;
  } },
  applications: { api: { DialogV2: { confirm: async () => true } } }
};
let rollTotal = 18, rollCount = 0, rolledFormula = '';
globalThis.Roll = class {
  constructor(formula) {
    rollCount++; rolledFormula = formula; this.total = rollTotal;
    this.dice = [{ faces: 20, results: [{ result: rollTotal, active: true }] }];
  }
  async evaluate() { return this; }
  async toMessage() {}
};
globalThis.document = { createElement: () => ({ textContent: '', get innerHTML() { return this.textContent; } }) };
globalThis.ChatMessage = { getSpeaker: () => ({}), create: async data => data };
const { default: UnitActor } = await import('../modules/documents/holActor.ts');
const unit = new UnitActor();
unit.clone = function (changes) {
  const copy = Object.assign(new UnitActor(), this);
  copy.flags = { ...this.flags, [ID]: { ...this.flags[ID], ...changes.flags[ID] } };
  return copy;
};
Object.assign(unit, {
  type: 'unit', name: 'Hero', uuid: 'hero', isOwner: true, effects: [], flags: { [ID]: {} }, items: new Map([['personal', {
    id: 'personal', type: 'skill', name: 'For a Cause', flags: { [ID]: { skillKey: 'for-a-cause' } }
  }]]), system: {
    level: 1, stats: {}, nonCombat: { charisma: 3 }, skills: ['personal'], resources: { hp: { value: 5 } }
  }
});
game.combat = { ...combat, combatants: [{ id: 'a', actor: unit }],
  flags: { [ID]: { phases: { ...combat.flags[ID].phases, assignments: { a: 'player' } } } } };
let update = { 'system.resources.hp.value': 0 };
await unit._preUpdate(update, {}, { isGM: true });
assert.deepEqual(update.flags[ID].deferredKO, { encounterId: 'combat', phase: 'player', round: 4 });
assert.equal(rollCount, 1);
assert.equal(rolledFormula, '3d20kh1');
unit.flags[ID].deferredKO = update.flags[ID].deferredKO;
unit.system.resources.hp.value = 0;
update = { 'system.resources.hp.value': 3 };
await unit._preUpdate(update, {}, { isGM: true });
assert.equal(update.flags[ID].deferredKO, null);
unit.flags[ID] = { boss: { markers: 1 } };
unit.system.resources.hp.value = 5;
update = { 'system.resources.hp.value': 0 };
await unit._preUpdate(update, {}, { isGM: true });
assert.equal(rollCount, 1, 'boss markers must not trigger For a Cause');
unit.flags[ID] = {};
rollTotal = 17;
update = { 'system.resources.hp.value': 0 };
await unit._preUpdate(update, {}, { isGM: true });
assert.equal(update.flags?.[ID]?.deferredKO, undefined);
const failures = rollCount;
rollTotal = 18;
const reviewed = await reviewForACause(unit);
assert.deepEqual(reviewed, { encounterId: 'combat', phase: 'player', round: 4 });
assert.equal(unit.system.resources.hp.value, 5, 'review never changes actual HP');
assert.equal(unit.flags[ID].deferredKO, undefined, 'review never persists a flag');
assert.equal(rollCount, failures + 1);
update = { 'system.resources.hp.value': 0, [`flags.${ID}.deferredKO`]: reviewed };
await unit._preUpdate(update, { holForACauseReviewed: true }, { isGM: true });
assert.equal(rollCount, failures + 1, 'reviewed success must not roll twice');
assert.equal(update['system.resources.hp.value'], 0);
assert.deepEqual(update[`flags.${ID}.deferredKO`], reviewed);
assert.equal(update.flags?.[ID]?.knockout, undefined);
rollTotal = 17;
assert.equal(await reviewForACause(unit), null);
assert.equal(rollCount, failures + 2);
update = { 'system.resources.hp.value': 0 };
await unit._preUpdate(update, { holForACauseReviewed: true }, { isGM: true });
assert.equal(rollCount, failures + 2, 'reviewed failure must not roll twice');
assert.equal(update['system.resources.hp.value'], 0);
assert.ok(update.flags[ID].knockout, 'classic KO begins after a failed review');
rollTotal = 18;
update = { 'system.resources.hp.value': 0 };
await unit._preUpdate(update, { holForACauseReviewed: true }, { isGM: false });
assert.equal(rollCount, failures + 3, 'a non-GM cannot use the reviewed bypass');
assert.ok(update.flags[ID].deferredKO);
unit.system.resources.hp.value = 0;
assert.equal(await reviewForACause(unit), null, 'already zero HP cannot retrigger the review');

game.user = { isGM: true };
unit.system.stats.hp = 20;
unit.system.resources.hp.value = 1;
unit.flags[ID] = { boss: { markers: 2, barriers: false, broken: [], skillThresholds: {} },
  divisionGroup: 'copies', knockout: { encounter: 'combat', phase: 'player', round: 3, removed: '' } };
game.scenes = [{ tokens: [{ actor: { flags: { [ID]: { divisionCopy: { groupId: 'copies' } } } } }] }];
const { buildUnitProfile } = await import('../modules/rules.ts');
const maximum = buildUnitProfile(unit).totals.hp;
const refill = (hp = maximum, markers = 1) => ({
  'system.resources.hp.value': hp, [`flags.${ID}.boss.markers`]: markers
});
assert.notEqual(await unit._preUpdate(refill(), { holMarkerReset: true }, { isGM: true }), false);
await assert.rejects(() => unit._preUpdate(refill(maximum - 1), { holMarkerReset: true }, { isGM: true }), /Divide prevents/);
await assert.rejects(() => unit._preUpdate(refill(maximum, 0), { holMarkerReset: true }, { isGM: true }), /Divide prevents/);
await assert.rejects(() => unit._preUpdate(refill(), {}, { isGM: true }), /Divide prevents/);
game.user.isGM = false;
await assert.rejects(() => unit._preUpdate(refill(), { holMarkerReset: true }, { isGM: true }), /Divide prevents/);
game.user.isGM = true;
assert.equal(await unit._preUpdate(refill(), { holMarkerReset: true }, { isGM: false }), false);
game.scenes = [];
unit.flags[ID].divisionGroup = '';
assert.equal(await unit._preUpdate(refill(maximum - 1), { holMarkerReset: true }, { isGM: true }), false,
  'invalid marker refill cannot bypass the KO healing guard');
game.scenes = [{ tokens: [{ actor: { flags: { [ID]: { divisionCopy: { groupId: 'copies' } } } } }] }];
unit.flags[ID].divisionGroup = 'copies';
unit.items.set('hp-skill', { id: 'hp-skill', type: 'skill', name: 'HP +3',
  system: { type: 'passive', tags: ['grant:hp:+3'] } });
unit.system.skills.push('hp-skill');
unit.flags[ID].boss.skillThresholds['hp-skill'] = 1;
assert.equal(buildUnitProfile(unit).totals.hp, maximum);
await assert.rejects(() => unit._preUpdate(refill(maximum), { holMarkerReset: true }, { isGM: true }), /Divide prevents/);
assert.notEqual(await unit._preUpdate(refill(maximum + 3), { holMarkerReset: true }, { isGM: true }), false,
  'marker refill uses maximum after newly unlocked HP skill');
assert.equal(await unit._preUpdate({ [`flags.${ID}.divisionPending`]: true }, {}, { isGM: false }), false);
unit.flags[ID] = {};
game.scenes = [];
update = { 'system.resources.hp.value': maximum, [`flags.${ID}.deferredKO`]: reviewed };
await unit._preUpdate(update, { holForACauseReviewed: true }, { isGM: true });
assert.deepEqual(update[`flags.${ID}.deferredKO`], reviewed);
assert.equal(update.flags?.[ID]?.deferredKO, undefined, 'reviewed combat flag is not cleared');
console.log('Personal skill effects and expiration checks passed.');
