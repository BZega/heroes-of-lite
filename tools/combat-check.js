/**
 * Combat engine conformance checks (rules p.22-24).
 * Run with: npm run test:combat
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildForecast, resolveCombat, combatSteps, accuracyMode, rollChance, requiredRoll, effectiveMultiplier } from '../modules/combat/engine.ts';
import { diceNeeded, rollDicePool } from '../modules/combat/apply.ts';
import { triangleRelation } from '../modules/rules.ts';
import { availableCombatStrategies, validateCombatStrategies } from '../modules/combat/strategies.ts';
import { availableCombatTechniques, validateTechniqueSelections } from '../modules/combat/techniques.ts';
import { reactToStrike } from '../modules/combat/reflexes.ts';
import { applyBoardBenefits } from '../modules/combat/boardSkills.ts';
import { rollBreakdownHTML } from '../modules/diceDisplay.ts';

const refineSeeds = JSON.parse(await readFile(new URL('../data/seed/refines.json', import.meta.url), 'utf8'));
const refineTags = id => refineSeeds.find(refine => refine.id === `refine.${id}`).tags;
const skillSeeds = JSON.parse(await readFile(new URL('../data/seed/skills.json', import.meta.url), 'utf8'));

/** Minimal stand-in for `buildUnitProfile` output. */
function profile({
  atk = 10, spd = 5, dex = 8, def = 5, res = 5, luck = 4, hp = 30,
  hit = 2, avoid = 5, critAvoid = 20, power = 0,
  group = 'sword', damageType = 'physical', might = 6, range = { min: 1, max: 1 },
  tags = [], tagGroups = [tags], traits = [], skills = [], skillList = [], status = {}, currentHP = null,
  movementType = 'infantry', level = 10, terrain = {}, ignoresTerrain = false
} = {}) {
  return {
    totals: { hp, atk, spd, dex, def, res, luck },
    derived: { hit, avoid, critAvoid, charge: 0, gauge: 0 },
    powerBonus: power,
    equipped: group === null ? null : { name: 'Test Weapon', group, damageType, might, range,
      tags: new Set(tagGroups.flat()), tagGroups: tagGroups.map(group => new Set(group)) },
    traits,
    skills: new Set(skills),
    skillList,
    status,
    movementType,
    level,
    terrain,
    ignoresTerrain,
    currentHP: currentHP ?? hp
  };
}

/** Build a skill entry the way `buildUnitProfile` would. */
const skill = (name, tags, extra = {}) => ({ key: name.toLowerCase().replace(/\s+/g, '-'), name, tags, type: 'passive', requiredCharge: 0, ...extra });

/** Deterministic d20 source. */
const fixedRolls = values => {
  let index = 0;
  return () => values[index++] ?? 10;
};

function withTechniques(unit, keys, charge = 30) {
  unit.derived.charge = charge;
  for (const key of keys) {
    const seed = skillSeeds.find(seed => seed.id === `skill.${key}`);
    assert.ok(seed, key);
    unit.skillList.push({ ...seed, key });
  }
  return unit;
}

function techniqueCombat(attacker, defender, choices) {
  const forecast = buildForecast({ attacker, defender, context: { techniques: choices } });
  const result = resolveCombat(forecast, { attacker: { hp: attacker.currentHP, maxHp: attacker.totals.hp },
    defender: { hp: defender.currentHP, maxHp: defender.totals.hp } }, () => 10);
  return { forecast, result };
}

const withReflexes = (unit, keys, charge = 10) => withTechniques(unit, keys, charge);
const reflexAlly = (unit, protects = ['defender']) => ({
  id: 'protector', name: 'Protector', profile: unit, protects,
  hp: unit.currentHP, remaining: unit.derived.charge, spent: 0
});
async function reflexCombat(attacker, defender, { distance = 1, allies = [], choose = (_unit, options) => options[0].key, rolls = [10] } = {}) {
  const forecast = buildForecast({ attacker, defender, distance });
  const units = ['attacker', 'defender'].map(side => {
    const unit = side === 'attacker' ? attacker : defender;
    return { id: side, name: side, profile: unit, side, protects: [], hp: unit.currentHP, remaining: unit.derived.charge, spent: 0 };
  }).concat(allies);
  const steps = combatSteps(forecast, { attacker: { hp: attacker.currentHP, maxHp: attacker.totals.hp },
    defender: { hp: defender.currentHP, maxHp: defender.totals.hp } }, fixedRolls(rolls));
  const prompts = [];
  let step = steps.next();
  while (!step.done) {
    const outcome = await reactToStrike(step.value, forecast, units, async (unit, options, reason) => {
      prompts.push({ unit: unit.id, keys: options.map(option => option.key), reason });
      return choose(unit, options, reason);
    });
    step = steps.next(outcome);
  }
  return { result: step.value, prompts, units };
}

const tests = {
  'Monstrous uses the first weapon accuracy die for damage and the lower die for status': () => {
    const attacker = profile({ hit: 3, tags: ['status:poisoned', 'requires:hit', 'requires:initiator'] });
    const defender = profile({ group: null, skills: ['monstrous'], avoid: 5, hp: 100 });
    const forecast = buildForecast({ attacker, defender });
    assert.equal(diceNeeded(forecast), 2);
    const result = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } },
      fixedRolls([10, 1]));
    assert.equal(result.log[0].hit, true);
    assert.equal(result.log[0].statusHit, false);
    assert.equal(result.hp.defender, 89);
    assert(!result.postCombat.some(entry => entry.type === 'status'));
    const reversed = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } },
      fixedRolls([1, 20]));
    assert.equal(reversed.log[0].hit, false, 'a high second die never rescues weapon damage');
    assert.equal(reversed.hp.defender, 100);
  },
  'Anathema scales final magical damage including criticals and Techniques': () => {
    const foe = profile({ group: null, hp: 100, skills: ['anathema'] });
    for (const [group, multiplier] of [['anima', 0.5], ['dark', 0.5], ['light', 2], ['sword', 1]]) {
      const attacker = profile({ group, damageType: group === 'sword' ? 'physical' : 'magical' });
      const forecast = buildForecast({ attacker, defender: foe });
      for (const [roll, crit] of [[10, false], [20, true]]) {
        const result = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } }, () => roll);
        assert.equal(result.log[0].damage, Math.floor(11 * (crit ? 2 : 1) * multiplier), group);
      }
    }
  },
  'Hexed redirects a qualifying successful accuracy total and blocks foe status and drain': () => {
    const attacker = profile({ hit: 1, tagGroups: [refineTags('hexed'), ['status:poisoned', 'requires:hit', 'lifesteal:50']] });
    const defender = profile({ group: null, avoid: 0 });
    const result = resolveCombat(buildForecast({ attacker, defender }),
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([2, 1]));
    assert.equal(result.log[0].total, 3);
    assert.equal(result.log[0].backfire, 11);
    assert.equal(result.hp.attacker, 19);
    assert.equal(result.hp.defender, 30);
    assert(!result.postCombat.some(entry => entry.type === 'status'));
    const miss = resolveCombat(buildForecast({ attacker, defender: profile({ group: null, avoid: 20 }) }),
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 2);
    assert.equal(miss.log[0].hit, false);
    assert.equal(miss.hp.attacker, 19, 'a qualifying missed attack still backfires');
    assert.equal(miss.hp.defender, 30);
  },
  'For a Cause counters at genuine zero HP and must be reviewed again after healing and another lethal strike': () => {
    const attacker = profile({ atk: 20, hp: 100, spd: 10 });
    const defender = profile({ atk: 20, currentHP: 10, skills: ['for-a-cause'], tags: ['lifesteal:100'] });
    const steps = combatSteps(buildForecast({ attacker, defender }),
      { attacker: { hp: 100, maxHp: 100 }, defender: { hp: 10, maxHp: 30 } }, () => 10);
    let step = steps.next(), reviews = 0;
    while (!step.done) {
      if (step.value.stage === 'knockout') {
        assert.equal(step.value.target, 'defender');
        assert.equal(step.value.hp.defender, 0);
        reviews++;
        step = steps.next(reviews === 1 ? { deferredKO: { encounterId: 'test', round: 2, phase: 'Player' } } : {});
      } else step = steps.next();
    }
    assert.equal(reviews, 2);
    assert.deepEqual(step.value.log.map(entry => entry.side), ['attacker', 'defender', 'attacker']);
    assert.equal(step.value.defeated.defender, true);
    assert.equal(step.value.deferredKO.defender, undefined);
  },
  'Reciprocal charges exactly five HP after initiating, never when defending': () => {
    const reciprocal = profile({ group: 'curse', tagGroups: [
      ['status:poisoned', 'requires:hit'], refineTags('reciprocal'), ['status:broken', 'requires:hit']
    ] });
    const unarmed = profile({ group: null, hp: 100 });
    for (const [hp, roll] of [[100, 10], [100, 1], [1, 20]]) {
      const defender = { ...unarmed, currentHP: hp };
      const result = resolveCombat(buildForecast({ attacker: reciprocal, defender }),
        { attacker: { hp: 30, maxHp: 30 }, defender: { hp, maxHp: 100 } }, () => roll);
      assert.equal(result.hp.attacker, 25, `foe HP ${hp}, roll ${roll}`);
      assert.equal(result.postCombat.filter(entry => entry.target === 'attacker' && entry.type === 'damage').length, 1);
    }
    const reverse = resolveCombat(buildForecast({ attacker: unarmed, defender: reciprocal }),
      { attacker: { hp: 100, maxHp: 100 }, defender: { hp: 30, maxHp: 30 } }, () => 10);
    assert(!reverse.postCombat.some(entry => entry.type === 'damage'));
  },
  'Post-combat damage and Reciprocal spend markers without overflowing into the new bar': () => {
    const attacker = profile({ currentHP: 3, tagGroups: [refineTags('reciprocal'), ['effect:postCombatDamage:5', 'status:poisoned']] });
    const defender = profile({ group: null, currentHP: 3,
      skillList: [skill('Grisly Wound', ['effect:postCombatDamage:5'])] });
    attacker.markers = defender.markers = 2;
    const result = resolveCombat(buildForecast({ attacker, defender }),
      { attacker: { hp: 3, maxHp: 30 }, defender: { hp: 3, maxHp: 30 } }, () => 1);
    assert.deepEqual(result.markersSpent, { attacker: 1, defender: 1 });
    assert.deepEqual(result.hp, { attacker: 30, defender: 30 });
    assert.deepEqual(result.defeated, { attacker: false, defender: false });
    assert.deepEqual(result.postCombat, [], 'fresh HP bars do not retain pending damage or statuses');
  },
  'Grisly Wound triggers for defenders who cannot counter, including a defeated owner': () => {
    const grisly = skill('Grisly Wound', skillSeeds.find(seed => seed.id === 'skill.grisly-wound').tags);
    for (const options of [{ group: null }, { range: { min: 2, max: 2 } },
      { status: { blocksCounter: true } }, { currentHP: 1 }]) {
      const attacker = profile();
      const defender = profile({ skillList: [grisly], ...options });
      const result = resolveCombat(buildForecast({ attacker, defender }),
        { attacker: { hp: 30, maxHp: 30 }, defender: { hp: defender.currentHP, maxHp: 30 } }, () => 10);
      assert.equal(result.hp.attacker, 25);
      assert.equal(result.postCombat.filter(entry => entry.target === 'attacker' && entry.amount === 5).length, 1);
    }
    const invalid = buildForecast({ attacker: profile({ group: null }), defender: profile({ skillList: [grisly] }) });
    const result = resolveCombat(invalid, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 10);
    assert.deepEqual(result.postCombat, []);
  },
  'Dazzling Staff forbids either holder from countering, overriding priority and range skills': () => {
    const dazzling = skill('Dazzling Staff', skillSeeds.find(seed => seed.id === 'skill.dazzling-staff').tags);
    for (const holder of ['attacker', 'defender']) {
      const attacker = profile({ skills: ['opportunist'], skillList: holder === 'attacker' ? [dazzling] : [] });
      const defender = profile({ skillList: [
        skill('Vantage', ['priority:attackFirst']), skill('Distant Counter', ['enable:counterAtAnyRange']),
        ...(holder === 'defender' ? [dazzling] : [])
      ] });
      const forecast = buildForecast({ attacker, defender });
      assert.equal(forecast.attacker.canAct, true);
      assert.equal(forecast.defender.canAct, false);
      assert(forecast.order.every(entry => entry.side === 'attacker'));
      assert.equal(forecast.attacker.power, 20, 'Opportunist sees the same counter restriction');
    }
  },
  'Gamble noncriticals cannot inflict on-hit statuses, including against Monstrous': () => {
    for (const monstrous of [false, true]) {
      const attacker = profile({ tags: ['status:poisoned', 'requires:hit'] });
      const defender = profile({ group: null, hp: 100, avoid: 10, skills: monstrous ? ['monstrous'] : [] });
      const forecast = buildForecast({ attacker, defender, context: { attackerStrategies: ['gamble'] } });
      const state = { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } };
      const miss = resolveCombat(forecast, state, () => 10);
      assert.equal(miss.log[0].hit, false);
      assert.equal(miss.log[0].statusHit, false);
      assert.deepEqual(miss.postCombat, []);
      assert(resolveCombat(forecast, state, () => 20).postCombat.some(entry => entry.status === 'poisoned'));
      if (monstrous) {
        const lowStatus = resolveCombat(forecast, state, fixedRolls([20, 1]));
        assert.equal(lowStatus.log[0].crit, true);
        assert.deepEqual(lowStatus.postCombat, []);
      }
    }
  },
  'Shocked fixes Avoid after conditional and board bonuses but preserves critical-specific modifiers': () => {
    const defender = profile({ avoid: 0, critAvoid: 15, status: { keys: ['shocked'] },
      skillList: [skill('Conditional Avoid', ['role:defender', 'grant:avoid:9'])] });
    const board = { stats: {}, hit: 0, avoid: 7, active: [], alliesWithin: () => 0 };
    const prepared = applyBoardBenefits(defender, board);
    assert.equal(prepared.derived.avoid, 0);
    assert.equal(prepared.derived.critAvoid, 15);
    const attacker = profile({ tags: ['mod:enemyCritAvoid:-5'] });
    const forecast = buildForecast({ attacker, defender, context: { defenderBoard: board } });
    assert.equal(forecast.attacker.avoid, 0);
    assert.equal(forecast.attacker.critAvoidTarget, 10);
    const result = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 1);
    assert.equal(result.log[0].hit, true);
  },
  'Siege uses only weapon power and never follows up': () => {
    const attacker = profile({ group: 'siege', atk: 100, spd: 30, range: { min: 3, max: 10 } });
    attacker.usingSiege = true;
    const defender = profile({ group: null, hp: 100 });
    const forecast = buildForecast({ attacker, defender, distance: 5 });
    assert.equal(forecast.attacker.power, 6);
    assert.equal(forecast.attacker.attackCount, 1);
    assert.equal(forecast.attackerFollowUp, false);
  },
  'Barriers halve only attacks against an intact targeted square': () => {
    const attacker = profile(), defender = profile({ group: null });
    const state = { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } };
    const intact = buildForecast({ attacker, defender, context: { defenderBarrier: true } });
    const broken = buildForecast({ attacker, defender });
    assert.equal(resolveCombat(intact, state, () => 10).log[0].damage, 5);
    assert.equal(resolveCombat(broken, state, () => 10).log[0].damage, 11);
    assert.equal(buildForecast({ attacker, defender, context: { attackerBlocked: true } }).attacker.canAct, false);
  },
  'Simultaneous lethal damage and reflection consume both bosses markers before ending combat': () => {
    const attacker = profile({ currentHP: 5 }), defender = profile({ currentHP: 10 });
    attacker.markers = defender.markers = 1;
    const steps = combatSteps(buildForecast({ attacker, defender }),
      { attacker: { hp: 5, maxHp: 30 }, defender: { hp: 10, maxHp: 30 } }, () => 10);
    let step = steps.next();
    while (!step.done) step = steps.next(step.value.stage === 'before' ? { reflect: true } : undefined);
    assert.deepEqual(step.value.markersSpent, { attacker: 1, defender: 1 });
    assert.deepEqual(step.value.hp, { attacker: 30, defender: 30 });
    assert.deepEqual(step.value.defeated, { attacker: false, defender: false });
    assert.equal(step.value.log.length, 1);
  },
  'An HP marker absorbs no overflow, clears pending statuses and immediately ends the exchange': () => {
    const attacker = profile({ atk: 50, spd: 30, tags: ['status:poisoned', 'requires:hit'] });
    const defender = profile({ hp: 10 });
    defender.markers = 1;
    const result = resolveCombat(buildForecast({ attacker, defender }),
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 10, maxHp: 10 } }, () => 10);
    assert.equal(result.log.length, 1);
    assert.equal(result.log[0].markerSpent, 'defender');
    assert.equal(result.markersSpent.defender, 1);
    assert.equal(result.hp.defender, 10);
    assert.equal(result.defeated.defender, false);
    assert(!result.postCombat.some(entry => entry.target === 'defender'));
  },
  'Bane reserves 1+X for the whole combat, requires a dagger and never discounts its variable cost': () => {
    const attacker = withTechniques(profile({ group: 'dagger', spd: 10 }), ['bane', 'quickened-pulse'], 6);
    const defender = profile({ group: null, hp: 100 });
    const selected = validateCombatStrategies(attacker, ['bane'], defender, { bane: 5 });
    assert.equal(selected.cost, 6);
    const f = buildForecast({ attacker, defender, context: { attackerStrategies: selected.strategies, strategyParameters: { bane: 5 } } });
    assert.equal(f.attacker.hit, attacker.derived.hit + 5);
    assert.equal(f.attacker.attackCount, 2);
    assert.equal(attacker.derived.charge, 6, 'forecast reserves without persisting');
    for (const bane of [0, 6, 1.5, '2', NaN]) assert.throws(() => validateCombatStrategies(attacker, ['bane'], defender, { bane }), /1 to 5/);
    attacker.derived.charge = 5;
    assert.throws(() => validateCombatStrategies(attacker, ['bane'], defender, { bane: 5 }), /Not enough/);
    attacker.equipped.group = 'sword';
    assert(!availableCombatStrategies(attacker, defender).some(option => option.key === 'bane'));
  },
  'Curved Shot prepays each selected Brave/follow-up strike and range still controls counterattacks': () => {
    const attacker = withTechniques(profile({ group: 'bow', range: { min: 2, max: 2 }, spd: 10, tags: ['effect:brave'] }),
      ['curved-shot', 'quickened-pulse', 'sol'], 10);
    const defender = profile({ hp: 100 });
    const parameters = { curvedShot: { boost: 2, attacks: 3 } };
    const selected = validateCombatStrategies(attacker, ['curved-shot'], defender, parameters);
    assert.equal(selected.cost, 9);
    const f = buildForecast({ attacker, defender, distance: 4, context: { attackerStrategies: selected.strategies, strategyParameters: parameters } });
    assert.equal(f.attacker.range.max, 4);
    assert.equal(f.attacker.attackCount, 3);
    assert.equal(f.defender.canAct, false);
    assert.equal(f.defender.attackCount, 0);
    assert.throws(() => validateTechniqueSelections(attacker, defender, f, [{ side: 'attacker', strike: 0, skills: ['sol'] }], 9), /Not enough/);
    assert.throws(() => validateCombatStrategies(attacker, ['curved-shot'], defender, { curvedShot: { boost: 2, attacks: 4 } }), /Not enough/);
    assert.throws(() => buildForecast({ attacker: { ...attacker, equipped: { ...attacker.equipped, tags: new Set() } }, defender,
      distance: 4, context: { attackerStrategies: ['curved-shot'], strategyParameters: parameters } }), /more strikes/);
    const close = buildForecast({ attacker, defender, distance: 1, context: { attackerStrategies: ['curved-shot'] } });
    assert.equal(close.attacker.canAct, false, 'minimum Bow range is not extended downward');
  },
  'Subdue automatically criticals through impossible accuracy, denies follow-ups and preserves one HP': () => {
    const attacker = withTechniques(profile({ atk: 30, spd: 20, tags: ['effect:brave', 'limit:noCrit'] }), ['subdue', 'quickened-pulse'], 2);
    const defender = profile({ group: null, hp: 5, avoid: 100, critAvoid: 200 });
    assert.equal(validateCombatStrategies(attacker, ['subdue'], defender).cost, 2);
    const f = buildForecast({ attacker, defender, context: { attackerStrategies: ['subdue'] } });
    assert.equal(f.attacker.hitChance, 1);
    assert.equal(f.attacker.critChance, 1);
    assert.equal(f.attackerFollowUp, false);
    assert.equal(f.attacker.attackCount, 2, 'Brave is not a follow-up');
    assert.equal(diceNeeded(f), 0);
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 5, maxHp: 5 } },
      () => { throw new Error('Guaranteed hits must not roll accuracy or offer Divine Dice.'); });
    assert.equal(result.hp.defender, 1);
    assert(result.log.every(entry => entry.crit && entry.hit && entry.automatic));
    assert.equal(result.log[1].damage, 0, 'later strikes cannot reduce 1 HP further');
  },
  'Triangle Attack guarantees only the next strike, not every Brave strike, and still allows counters': () => {
    const attacker = withTechniques(profile({ atk: 2, might: 0, spd: 20, tags: ['effect:brave'] }), ['triangle-attack']);
    const defender = profile({ hp: 100, avoid: 100, critAvoid: 200, spd: 20 });
    const f = buildForecast({ attacker, defender, context: { attackerStrategies: ['triangle-attack'] } });
    assert.equal(f.attackerFollowUp, false);
    assert.equal(f.attacker.attackCount, 2);
    assert.equal(f.defender.attackCount, 1);
    assert.equal(f.order[1].profile.automaticHit, false);
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } }, () => 1);
    assert.equal(result.log[0].crit, true);
    assert.equal(result.log[1].hit, false);
    assert.equal(result.log[2].side, 'defender');
  },
  'Parity blocks Strategies, Techniques and adjacent Reflexes even when Charge is available': async () => {
    const attacker = withTechniques(profile(), ['subdue', 'sol']);
    const defender = withTechniques(profile(), ['parity']);
    assert.deepEqual(availableCombatStrategies(attacker, defender), []);
    assert.deepEqual(availableCombatTechniques(attacker, defender), []);
    const ally = reflexAlly(withReflexes(profile(), ['guardian', 'beastly-ward']));
    const { prompts } = await reflexCombat(attacker, defender, { allies: [ally] });
    assert.equal(prompts.length, 0);
  },
  'Participation Charge does not require a counter and Guard suppresses base and bonus generation': () => {
    const attacker = withTechniques(profile({ group: 'bow', range: { min: 2, max: 2 }, spd: 20 }), ['flashing-blade', 'galeforce'], 4);
    const defender = profile({ group: null });
    const run = () => resolveCombat(buildForecast({ attacker, defender, distance: 2, context: { attackerStrategies: ['galeforce'] } }),
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 1);
    assert.deepEqual(run().chargeGained, { attacker: 2, defender: 1 });
    defender.skillList.push(skill('Guard', ['effect:denyChargeToFoe']));
    assert.deepEqual(run().chargeGained, { attacker: 0, defender: 1 });
    defender.status.blocksCounter = true;
    defender.equipped = profile().equipped;
    assert.equal(run().chargeGained.defender, 1);
  },
  'Performance accuracy affects the first strike only and Stalwart stops only the foe follow-up': () => {
    const attacker = profile({ atk: 2, might: 0, spd: 3, hit: 2, tags: ['effect:brave'] });
    const defender = profile({ hp: 100, avoid: 5, spd: 10 });
    const f = buildForecast({ attacker, defender, context: { attackerPerformance: { focused: true, fortunate: true, stalwart: true } } });
    assert.equal(f.order[0].profile.mode, 'advantage');
    assert.equal(f.order[1].profile.mode, 'normal');
    assert.equal(f.order[2].profile.mode, 'disadvantage');
    assert.equal(f.defenderFollowUp, false);
    assert.equal(diceNeeded(f), 5);
  },
  'Reflex range checks offer Pavise/Counter at one space and Aegis/Countermagic beyond one': async () => {
    for (const distance of [1, 2, 4]) {
      const defender = withReflexes(profile({ group: null, hp: 100 }), ['pavise', 'aegis', 'counter', 'countermagic']);
      const { result, prompts } = await reflexCombat(profile({ range: { min: 1, max: 4 } }), defender, { distance });
      assert.deepEqual(prompts[0].keys, distance === 1 ? ['pavise', 'counter'] : ['aegis', 'countermagic']);
      assert.equal(result.log[0].damage, 5);
      assert.equal(result.log[0].reflected, 5);
      assert.equal(result.hp.attacker, 25);
      assert.equal(result.chargeSpent.defender, 4);
    }
  },
  'Misses never trigger hit-only ally protection or Miracle; pre-accuracy Reflex costs still apply': async () => {
    const ally = reflexAlly(withReflexes(profile(), ['beastly-ward', 'guardian']));
    const { result, prompts } = await reflexCombat(profile(), withReflexes(profile({ group: null }), ['pavise', 'counter', 'miracle']),
      { allies: [ally], rolls: [1] });
    assert.equal(result.log[0].hit, false);
    assert.equal(result.chargeSpent.defender, 4);
    assert.equal(ally.spent, 0);
    assert(prompts.every(prompt => prompt.unit === 'defender' && !prompt.keys.includes('miracle')));
  },
  'Reflex prompts stop when Charge runs out and do not propagate between Brave/follow-up strikes': async () => {
    const attacker = profile({ spd: 10, tags: ['effect:brave'] });
    const { result, prompts } = await reflexCombat(attacker, withReflexes(profile({ group: null, hp: 100 }), ['pavise'], 4));
    assert.deepEqual(result.log.map(entry => entry.damage), [5, 5, 11, 11]);
    assert.equal(prompts.length, 2);
    assert.equal(result.chargeSpent.defender, 4);
    const denied = await reflexCombat(profile(), withReflexes(profile({ group: null }), ['pavise', 'miracle'], 1));
    assert.equal(denied.prompts.length, 0);
    attacker.skillList.push(skill('Nihil', []));
    assert.equal((await reflexCombat(attacker, withReflexes(profile({ group: null }), ['pavise']))).prompts.length, 0);
  },
  'Beastly Ward halves final strike damage after Pavise, without granting reflection to its user': async () => {
    const ally = reflexAlly(withReflexes(profile(), ['beastly-ward']));
    const { result } = await reflexCombat(profile(), withReflexes(profile({ group: null }), ['pavise']), { allies: [ally] });
    assert.equal(result.log[0].damage, 2);
    assert.equal(ally.spent, 1);
    assert.equal(result.hp.defender, 28);
    assert.equal(result.chargeSpent.defender, 2);
    const enemy = reflexAlly(withReflexes(profile(), ['beastly-ward', 'guardian']), []);
    assert.equal((await reflexCombat(profile(), profile({ group: null }), { allies: [enemy] })).prompts.length, 0);
  },
  'Guardian takes the ally-mitigated damage once, cannot chain redirects, and cannot reflect another unit damage': async () => {
    const first = reflexAlly(withReflexes(profile({ def: 99, currentHP: 4 }), ['guardian']));
    const second = { ...reflexAlly(withReflexes(profile(), ['guardian'])), id: 'other' };
    const { result } = await reflexCombat(profile({ spd: 10 }), withReflexes(profile({ group: null }), ['counter']),
      { allies: [first, second] });
    assert.equal(first.hp, 0);
    assert.equal(first.spent, 1);
    assert.equal(second.hp, 19, 'second ally can protect the next strike, not redirect the first one again');
    assert.equal(second.spent, 1);
    assert.deepEqual(result.log.map(entry => entry.damage), [0, 0]);
    assert.equal(result.hp.defender, 30);
    assert.equal(result.hp.attacker, 30);
  },
  'Miracle appears only for otherwise lethal damage, including a Guardian, and leaves exactly one HP': async () => {
    const defender = withReflexes(profile({ group: null, currentHP: 5 }), ['miracle'], 4);
    let outcome = await reflexCombat(profile(), defender);
    assert.equal(outcome.result.hp.defender, 1);
    assert.equal(outcome.result.log[0].damage, 4);
    assert.equal(outcome.result.chargeSpent.defender, 4);
    outcome = await reflexCombat(profile(), withReflexes(profile({ group: null }), ['miracle']));
    assert.equal(outcome.prompts.length, 0);
    const protector = reflexAlly(withReflexes(profile({ currentHP: 2 }), ['guardian', 'miracle'], 4));
    protector.profile.skillList.push(skill('Quickened Pulse', []));
    outcome = await reflexCombat(profile(), profile({ group: null }), { allies: [protector] });
    assert.equal(protector.hp, 1);
    assert.equal(protector.spent, 4, 'Guardian 1 plus discounted Miracle 3');
    assert.equal(outcome.result.hp.defender, 30);
  },
  'Counter reflects actual HP lost on a lethal hit without recursive reactions': async () => {
    const { result, prompts } = await reflexCombat(withReflexes(profile(), ['counter']),
      withReflexes(profile({ group: null, currentHP: 3 }), ['counter']));
    assert.equal(result.hp.defender, 0);
    assert.equal(result.hp.attacker, 27);
    assert.equal(result.log[0].reflected, 3);
    assert.equal(prompts.length, 1);
  },
  'The initiating unit can use Reflexes against a counterattack, but not against its own strike': async () => {
    const { result, prompts } = await reflexCombat(withReflexes(profile(), ['pavise']), profile());
    assert.deepEqual(prompts.map(prompt => prompt.unit), ['attacker']);
    assert.equal(result.log[0].damage, 11);
    assert.equal(result.log[1].damage, 5);
    assert.equal(result.chargeSpent.attacker, 2);
  },
  'Declining and invalid Reflex replies cannot apply an art or spend Charge': async () => {
    const defender = withReflexes(profile({ group: null }), ['pavise']);
    const declined = await reflexCombat(profile(), defender, { choose: () => null });
    assert.equal(declined.result.chargeSpent.defender, 0);
    assert.equal(declined.result.log[0].damage, 11);
    await assert.rejects(reflexCombat(profile(), defender, { choose: () => 'aegis' }), /no longer available/);
  },
  'Each Brave and follow-up strike has independent Technique effects and Charge costs': () => {
    const keys = ['sol', 'luna', 'ignis', 'astra'];
    const attacker = withTechniques(profile({ spd: 10, currentHP: 10, tags: ['effect:brave'] }), keys, 12);
    const defender = profile({ group: null, def: 9, hp: 300 });
    const { forecast, result } = techniqueCombat(attacker, defender,
      keys.map((key, strike) => ({ side: 'attacker', strike, skills: [key] })));
    assert.equal(forecast.attacker.attackCount, 4);
    assert.deepEqual(result.log.map(entry => entry.damage), [7, 12, 9, 14]);
    assert.deepEqual(result.log.map(entry => entry.chargeSpent), [3, 3, 3, 3]);
    assert.deepEqual(result.chargeSpent, { attacker: 12, defender: 0 });
    assert.equal(result.hp.attacker, 13);
    assert.equal(forecast.attacker.damage, 7);
  },
  'Different Techniques stack on one strike and Quickened Pulse discounts each activation': () => {
    const attacker = withTechniques(profile({ currentHP: 10 }), ['sol', 'luna', 'astra'], 6);
    attacker.skillList.push(skill('Quickened Pulse', []));
    const { result } = techniqueCombat(attacker, profile({ group: null, def: 9, hp: 100 }),
      [{ side: 'attacker', strike: 0, skills: ['sol', 'luna', 'astra'] }]);
    assert.equal(result.log[0].damage, 24);
    assert.equal(result.hp.attacker, 22);
    assert.equal(result.chargeSpent.attacker, 6);
  },
  'Attack Techniques apply the correct mitigation and rounded stat bonuses': () => {
    const expected = { 'sorcery-blade': 13, luna: 12, eclipse: 16, 'dragon-fang': 12,
      'finesse-blade': 11, ignis: 9, glacies: 9, astra: 14, aether: 12 };
    for (const [key, damage] of Object.entries(expected)) {
      const { result } = techniqueCombat(withTechniques(profile(), [key]), profile({ group: null, def: 9, res: 3, hp: 100 }),
        [{ side: 'attacker', strike: 0, skills: [key] }]);
      assert.equal(result.log[0].damage, damage, key);
    }
    const { result } = techniqueCombat(withTechniques(profile(), ['luna', 'aether']), profile({ group: null, def: 9, hp: 100 }),
      [{ side: 'attacker', strike: 0, skills: ['luna', 'aether'] }]);
    assert.equal(result.log[0].damage, 12, 'Luna and Aether describe the same half mitigation, not quarter mitigation');
  },
  'Effectiveness Techniques triple Might once, honor shields, and do not affect later strikes': () => {
    const pairs = { knightkneeler: ['Furred', 'furflaying'], helmsplitter: ['Scaled', 'scalerending'],
      grounder: ['Winged', 'wingclipping'], 'bane-of-monsters': ['Fiendish', 'fiendslaying'] };
    for (const [key, [trait, shield]] of Object.entries(pairs)) {
      const attacker = withTechniques(profile({ spd: 10 }), [key]);
      const defender = profile({ group: null, def: 9, hp: 100, traits: [trait] });
      let result = techniqueCombat(attacker, defender, [{ side: 'attacker', strike: 0, skills: [key] }]).result;
      assert.deepEqual(result.log.map(entry => entry.damage), [19, 7], key);
      defender.skillList.push(skill('Shield', [`immune:effective:${shield}`]));
      result = techniqueCombat(attacker, defender, [{ side: 'attacker', strike: 0, skills: [key] }]).result;
      assert.deepEqual(result.log.map(entry => entry.damage), [7, 7], key);
    }
  },
  'Vengeance uses HP at the strike, including damage from Vantage': () => {
    const attacker = withTechniques(profile(), ['vengeance']);
    const defender = profile({ hp: 100, currentHP: 40, atk: 12, def: 9,
      skillList: [skill('Vantage', ['condition:hp<=50%', 'priority:attackFirst'])] });
    const { result } = techniqueCombat(attacker, defender, [{ side: 'attacker', strike: 0, skills: ['vengeance'] }]);
    assert.equal(result.log[0].side, 'defender');
    assert.equal(result.log[0].damage, 13);
    assert.equal(result.log[1].damage, 13);
  },
  'Misses spend Technique Charge; KO-skipped strikes do not, and Sol heals actual HP damage only': () => {
    const attacker = withTechniques(profile({ currentHP: 10, spd: 10, tags: ['effect:brave'] }), ['sol', 'luna'], 6);
    const { result } = techniqueCombat(attacker, profile({ group: null, hp: 1 }),
      [{ side: 'attacker', strike: 0, skills: ['sol'] }, { side: 'attacker', strike: 3, skills: ['luna'] }]);
    assert.equal(result.log.length, 1);
    assert.equal(result.chargeSpent.attacker, 3);
    assert.equal(result.hp.attacker, 10);
    const forecast = buildForecast({ attacker: withTechniques(profile(), ['sol'], 3), defender: profile({ group: null }),
      context: { techniques: [{ side: 'attacker', strike: 0, skills: ['sol'] }] } });
    const miss = resolveCombat(forecast, { attacker: { hp: 10, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 1);
    assert.equal(miss.log[0].hit, false);
    assert.equal(miss.chargeSpent.attacker, 3);
    assert.equal(miss.hp.attacker, 10);
  },
  'Sol and Aether healing is reversed by Poison Body and can end the exchange': () => {
    for (const key of ['sol', 'aether']) {
      const attacker = withTechniques(profile({ currentHP: 5 }), [key]);
      const defender = profile({ hp: 100, group: 'bow', skillList: [skill('Poison Body', ['override:enemyLifesteal:reverse'])] });
      const { result } = techniqueCombat(attacker, defender, [{ side: 'attacker', strike: 0, skills: [key] }]);
      assert.equal(result.hp.attacker, 0, key);
      assert.equal(result.log.length, 1, key);
      assert.equal(result.log[0].healed, -5, key);
    }
  },
  'Technique reservations share Strategy Charge, reject duplicates and stale strikes, and honor Nihil': () => {
    const attacker = withTechniques(profile(), ['sol'], 3);
    attacker.skillList.push(skill('Gamble', ['combatArt'], { type: 'strategy' }));
    const defender = profile();
    const forecast = buildForecast({ attacker, defender });
    const choices = [{ side: 'attacker', strike: 0, skills: ['sol'] }];
    assert.throws(() => validateTechniqueSelections(attacker, defender, forecast, choices, 1), /Not enough Charge/);
    assert.throws(() => validateTechniqueSelections(attacker, defender, forecast, [{ ...choices[0], skills: ['sol', 'sol'] }]), /different Techniques/);
    assert.throws(() => validateTechniqueSelections(attacker, defender, forecast, [{ ...choices[0], strike: 4 }]), /strike order/);
    defender.skillList.push(skill('Nihil', []));
    assert.deepEqual(availableCombatTechniques(attacker, defender), []);
    assert.throws(() => validateTechniqueSelections(attacker, defender, forecast, choices), /Nihil/);
  },
  'Defenders can use Techniques on counters and follow-ups, without leaking effects between strikes': () => {
    const defender = withTechniques(profile({ spd: 12, hp: 100 }), ['luna', 'astra'], 6);
    const { result } = techniqueCombat(profile({ hp: 100, spd: 5, def: 9 }), defender,
      [{ side: 'defender', strike: 0, skills: ['luna'] }, { side: 'defender', strike: 1, skills: ['astra'] }]);
    assert.deepEqual(result.log.filter(entry => entry.side === 'defender').map(entry => entry.damage), [12, 14]);
    assert.equal(result.chargeSpent.defender, 6);
  },
  'Cease Conflict validates levels, disarms without rolling and releases later reserved Charge': () => {
    const attacker = withTechniques(profile({ spd: 10, level: 20, tags: ['status:poisoned'] }), ['cease-conflict', 'sol'], 5);
    const defender = profile({ level: 10 });
    const forecast = buildForecast({ attacker, defender,
      context: { techniques: [{ side: 'attacker', strike: 0, skills: ['cease-conflict'] },
        { side: 'attacker', strike: 1, skills: ['sol'] }] } });
    assert.equal(diceNeeded(forecast), 0);
    const result = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } },
      () => { throw new Error('Cease Conflict must not roll accuracy.'); });
    assert.equal(result.unequipped, 'defender');
    assert.equal(result.chargeSpent.attacker, 2);
    assert.deepEqual(result.postCombat, []);
    assert.deepEqual(result.hp, { attacker: 30, defender: 30 });
    defender.level = 21;
    assert.equal(availableCombatTechniques(attacker, defender).some(option => option.key === 'cease-conflict'), false);
  },
  'Multiple selected Strategies share the available Charge': () => {
    const attacker = profile({ skillList: [
      skill('Gamble', ['combatArt'], { type: 'strategy' }),
      skill('Deep Bite', ['combatArt'], { type: 'strategy' })
    ] });
    attacker.derived.charge = 2;
    assert.throws(() => validateCombatStrategies(attacker, ['gamble', 'deep-bite']), /Not enough Charge/);
    attacker.derived.charge = 3;
    assert.deepEqual(validateCombatStrategies(attacker, ['gamble', 'deep-bite']),
      { strategies: ['gamble', 'deep-bite'], cost: 3 });
  },

  'Strike logs record the hit modifier and Avoid so chat can show die + modifier = total': () => {
    const forecast = buildForecast({ attacker: profile({ hit: 2 }), defender: profile({ avoid: 5, group: null, hp: 100 }) });
    const entry = resolveCombat(forecast, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } }, () => 7).log[0];
    assert.deepEqual([entry.roll, entry.modifier, entry.total, entry.avoid],
      [7, forecast.attacker.hit, 7 + forecast.attacker.hit, forecast.attacker.avoid]);
    const html = rollBreakdownHTML({ dice: entry.dice, kept: entry.roll, modifier: entry.modifier, total: entry.total, target: `Avoid ${entry.avoid}` });
    assert.match(html, new RegExp(`>7</span></span> <span class="hol-roll-mod">\\+ ${entry.modifier}</span> <span class="hol-roll-total">= <strong>${entry.total}</strong></span> <span class="hol-roll-target">vs Avoid ${entry.avoid}`));
    const advantage = rollBreakdownHTML({ dice: [4, 18], kept: 18, modifier: -1, total: 17, note: 'Advantage' });
    assert.match(advantage, /is-dropped" title="d20: 4 \(dropped\)">4<\/span><span class="hol-die d20" title="d20: 18">18/);
    assert.match(advantage, /&minus; 1/);
    assert.doesNotMatch(rollBreakdownHTML({ dice: [3, 5], total: 8, faces: 6 }), /is-dropped/, 'summed dice are never shown as dropped');
  },

  'Gamble only hits on critical rolls and updates the forecast': () => {
    const attacker = profile({ hit: 2, spd: 5 });
    const defender = profile({ avoid: 5, critAvoid: 20, group: null, hp: 100 });
    const forecast = buildForecast({ attacker, defender, context: { attackerStrategies: ['gamble'] } });
    assert.equal(forecast.attacker.hit, 7);
    assert.equal(forecast.attacker.hitChance, forecast.attacker.critChance);
    assert.ok(forecast.attacker.activeSkills.includes('Gamble'));
    const state = { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } };
    const miss = resolveCombat(forecast, state, fixedRolls([10, 10]));
    assert.equal(miss.log[0].hit, false);
    assert.equal(miss.log[0].damage, 0);
    const crit = resolveCombat(forecast, state, fixedRolls([20, 20]));
    assert.equal(crit.log[0].hit, true);
    assert.equal(crit.log[0].crit, true);
    const noCrit = buildForecast({ attacker: profile({ hit: 2, tags: ['limit:noCrit'] }), defender,
      context: { attackerStrategies: ['gamble'] } });
    assert.equal(noCrit.attacker.hitChance, 0);
    assert.equal(resolveCombat(noCrit, state, fixedRolls([20, 20])).log[0].hit, false);
  },

  'Deep Bite doubles post-combat damage without changing strike damage': () => {
    const attacker = profile({ tags: ['effect:postCombatDamage:5'] });
    const defender = profile({ group: null, hp: 100 });
    const normal = buildForecast({ attacker, defender });
    const selected = buildForecast({ attacker, defender, context: { attackerStrategies: ['deep-bite'] } });
    assert.equal(selected.attacker.damage, normal.attacker.damage);
    assert.equal(selected.attacker.postCombatDamage, 10);
    assert.ok(selected.attacker.activeSkills.includes('Deep Bite'));
    const result = resolveCombat(selected,
      { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 100, maxHp: 100 } }, fixedRolls([1]));
    assert.equal(result.postCombat[0].amount, 10);
  },

  'A tie on accuracy goes to the defender': () => {
    // Hit 2 + roll 3 = 5 against Avoid 5 must miss.
    assert.equal(requiredRoll(2, 5), 4);
    const f = buildForecast({ attacker: profile({ hit: 2 }), defender: profile({ avoid: 5, spd: 5 }), distance: 1 });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([3, 20]));
    assert.equal(result.log[0].hit, false);
  },

  'Advantage applies when Hit exceeds Avoid': () => {
    assert.equal(accuracyMode(10, 5), 'advantage');
    assert.equal(accuracyMode(1, 9), 'disadvantage');
    // Holding both cancels out.
    assert.equal(accuracyMode(10, 5, { forceDisadvantage: true }), 'normal');
  },

  'Advantage and disadvantage reshape the odds': () => {
    const base = rollChance(11, 'normal');
    assert.ok(rollChance(11, 'advantage') > base);
    assert.ok(rollChance(11, 'disadvantage') < base);
    assert.equal(rollChance(1, 'normal'), 1);
    assert.equal(rollChance(21, 'normal'), 0);
  },

  'Weapon triangle follows both physical and magical cycles': () => {
    assert.equal(triangleRelation('sword', 'axe'), 'advantage');
    assert.equal(triangleRelation('axe', 'lance'), 'advantage');
    assert.equal(triangleRelation('lance', 'sword'), 'advantage');
    assert.equal(triangleRelation('axe', 'sword'), 'disadvantage');
    assert.equal(triangleRelation('anima', 'light'), 'advantage');
    assert.equal(triangleRelation('dark', 'anima'), 'advantage');
    assert.equal(triangleRelation('sword', 'bow'), 'neutral');
  },

  'The Adaptive refine grants WTA against its listed groups': () => {
    const tags = new Set(['wta:stones,strikes,breaths,talons,bows,daggers,staves,curses']);
    assert.equal(triangleRelation('anima', 'shiftingStone', tags), 'advantage');
    assert.equal(triangleRelation('anima', 'bow', tags), 'advantage');
    assert.equal(triangleRelation('anima', 'sword', tags), 'neutral');
  },

  'WTA adds Tri to Power and +2 Hit; WTD subtracts': () => {
    const neutral = buildForecast({
      attacker: profile({ atk: 10, might: 6, group: 'sword' }),
      defender: profile({ group: 'bow', def: 5 }),
      distance: 1
    });
    // Power 16, no triangle, minus Def 5.
    assert.equal(neutral.attacker.power, 16);
    assert.equal(neutral.attacker.damage, 11);

    const advantaged = buildForecast({
      attacker: profile({ atk: 10, might: 6, group: 'sword', hit: 2 }),
      defender: profile({ group: 'axe', def: 5 }),
      distance: 1
    });
    // Tri = floor(16/5) = 3, so Power 19 and Hit 4.
    assert.equal(advantaged.attacker.power, 19);
    assert.equal(advantaged.attacker.damage, 14);
    assert.equal(advantaged.attacker.hit, 4);
  },

  'Effective weapons triple Might and do not stack': () => {
    assert.equal(effectiveMultiplier(new Set(['effective:scaled']), ['Scaled']), 3);
    assert.equal(effectiveMultiplier(new Set(['effective:scaled']), ['Furred']), 1);
    assert.equal(effectiveMultiplier(new Set(['effective:scaled', 'effective:furred']), ['Scaled', 'Furred']), 3);

    const f = buildForecast({
      attacker: profile({ atk: 10, might: 6, group: 'axe', tags: ['effective:scaled'] }),
      defender: profile({ group: 'bow', def: 5, traits: ['Scaled'] }),
      distance: 1
    });
    // Might 6 becomes 18, so Power 28 minus Def 5.
    assert.equal(f.attacker.damage, 23);
  },

  'Damage never drops below 1': () => {
    const f = buildForecast({
      attacker: profile({ atk: 3, might: 1, group: 'sword' }),
      defender: profile({ group: 'bow', def: 50 }),
      distance: 1
    });
    assert.equal(f.attacker.damage, 1);
  },

  'Counterattacks only happen inside the defender weapon range': () => {
    const melee = buildForecast({
      attacker: profile({ range: { min: 2, max: 2 }, group: 'bow' }),
      defender: profile({ range: { min: 1, max: 1 }, group: 'sword' }),
      distance: 2
    });
    assert.equal(melee.attacker.canAct, true);
    assert.equal(melee.defender.canAct, false);

    const ranged = buildForecast({
      attacker: profile({ range: { min: 1, max: 2 }, group: 'anima' }),
      defender: profile({ range: { min: 1, max: 2 }, group: 'light' }),
      distance: 2
    });
    assert.equal(ranged.defender.canAct, true);
  },

  'Broken units cannot counterattack': () => {
    const f = buildForecast({
      attacker: profile(),
      defender: profile({ status: { blocksCounter: true } }),
      distance: 1
    });
    assert.equal(f.defender.canAct, false);
  },

  'Four or more Speed grants a follow-up': () => {
    const even = buildForecast({ attacker: profile({ spd: 7 }), defender: profile({ spd: 4 }), distance: 1 });
    assert.equal(even.attackerFollowUp, false);

    const fast = buildForecast({ attacker: profile({ spd: 8 }), defender: profile({ spd: 4 }), distance: 1 });
    assert.equal(fast.attackerFollowUp, true);
    assert.deepEqual(fast.order.map(entry => `${entry.side}:${entry.label}`), [
      'attacker:Attack', 'defender:Counter', 'attacker:Follow-up'
    ]);

    const slow = buildForecast({ attacker: profile({ spd: 4 }), defender: profile({ spd: 9 }), distance: 1 });
    assert.equal(slow.defenderFollowUp, true);
    assert.equal(slow.defender.attackCount, 2);
    assert.deepEqual(slow.order.map(entry => `${entry.side}:${entry.label}`), [
      'attacker:Attack', 'defender:Counter', 'defender:Follow-up'
    ]);
    const resolved = resolveCombat(slow,
      { attacker: { hp: 100, maxHp: 100 }, defender: { hp: 100, maxHp: 100 } }, fixedRolls([10, 10, 10]));
    assert.deepEqual(resolved.log.map(entry => entry.side), ['attacker', 'defender', 'defender']);
    const outOfRange = buildForecast({
      attacker: profile({ spd: 4, range: { min: 1, max: 2 } }),
      defender: profile({ spd: 9 }), distance: 2
    });
    assert.equal(outOfRange.defenderFollowUp, false);
  },

  'Brave doubles every strike the initiator makes': () => {
    const f = buildForecast({
      attacker: profile({ spd: 9, tags: ['effect:brave'] }),
      defender: profile({ spd: 4 }),
      distance: 1
    });
    assert.equal(f.attacker.attackCount, 4);
    assert.deepEqual(f.order.map(entry => entry.side), [
      'attacker', 'attacker', 'defender', 'attacker', 'attacker'
    ]);
  },

  'Staves cannot initiate but counter with Attack only': () => {
    const initiating = buildForecast({
      attacker: profile({ group: 'staff', might: 5 }),
      defender: profile({ group: 'sword' }),
      distance: 1
    });
    assert.equal(initiating.attacker.canAct, false);

    const countering = buildForecast({
      attacker: profile({ group: 'sword' }),
      defender: profile({ group: 'staff', might: 5, atk: 10, def: 0 }),
      distance: 1
    });
    assert.equal(countering.defender.staffCounter, true);
    // Might is ignored, so Power is the bare Attack of 10.
    assert.equal(countering.defender.power, 10);
  },

  'Staff counters are physical and limited to adjacent targets': () => {
    const defender = profile({ group: 'staff', damageType: 'magical', range: { min: 1, max: 3 }, atk: 10 });
    const adjacent = buildForecast({ attacker: profile({ def: 8, res: 0 }), defender, distance: 1 });
    assert.equal(adjacent.defender.damage, 2);
    assert.equal(adjacent.defender.mitigationStat, 'def');
    const distant = buildForecast({ attacker: profile({ range: { min: 2, max: 2 } }), defender, distance: 2 });
    assert.equal(distant.defender.canAct, false);
  },

  'Staff effect status tags do not trigger during ordinary combat': () => {
    const f = buildForecast({
      attacker: profile({ group: 'sword', atk: 1 }),
      defender: profile({ group: 'staff', tags: ['status:silenced', 'requires:hit', 'target:enemy'], atk: 1 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([20, 20]));
    assert.equal(result.postCombat.some(entry => entry.type === 'status'), false);
  },

  'Silenced and defeated units cannot use magical attacks': () => {
    const magical = profile({ damageType: 'magical', status: { blocksMagic: true } });
    assert.equal(buildForecast({ attacker: magical, defender: profile(), distance: 1 }).attacker.canAct, false);
    assert.equal(buildForecast({ attacker: profile(), defender: magical, distance: 1 }).defender.canAct, false);
    const staff = profile({ group: 'staff', damageType: 'magical', status: { blocksMagic: true } });
    assert.equal(buildForecast({ attacker: profile(), defender: staff, distance: 1 }).defender.canAct, false);
    assert.equal(buildForecast({ attacker: profile({ currentHP: 0 }), defender: profile(), distance: 1 }).attacker.canAct, false);
  },

  'Wrathful Staff lets a staff initiate with full Might': () => {
    const f = buildForecast({
      attacker: profile({ group: 'staff', might: 5, atk: 10, skills: ['wrathful-staff'] }),
      defender: profile({ group: 'sword', def: 0 }),
      distance: 1
    });
    assert.equal(f.attacker.canAct, true);
    assert.equal(f.attacker.power, 15);
  },

  'Critical hits double damage and Killer lowers Crit Avoid': () => {
    const plain = buildForecast({
      attacker: profile({ hit: 2 }),
      defender: profile({ critAvoid: 20 }),
      distance: 1
    });
    assert.equal(plain.attacker.critAvoidTarget, 20);

    const killer = buildForecast({
      attacker: profile({ hit: 2, tags: ['mod:enemyCritAvoid:-5'] }),
      defender: profile({ critAvoid: 20 }),
      distance: 1
    });
    assert.equal(killer.attacker.critAvoidTarget, 15);

    // Roll 20 + Hit 2 = 22, beating the reduced Crit Avoid of 15.
    const result = resolveCombat(killer, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 60, maxHp: 60 } }, fixedRolls([20, 1]));
    assert.equal(result.log[0].crit, true);
    assert.equal(result.log[0].damage, plain.attacker.damage * 2);
  },

  'Lethal triples critical damage': () => {
    const f = buildForecast({
      attacker: profile({ hit: 2, tags: ['mod:enemyCritAvoid:-5', 'critMultiplier:3'] }),
      defender: profile({ critAvoid: 20 }),
      distance: 1
    });
    assert.equal(f.attacker.critMultiplier, 3);
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 99, maxHp: 99 } }, fixedRolls([20, 1]));
    assert.equal(result.log[0].damage, f.attacker.damage * 3);
  },

  'Combat stops once a combatant reaches 0 HP': () => {
    const f = buildForecast({ attacker: profile({ atk: 50, spd: 9 }), defender: profile({ spd: 4, hp: 10, def: 0 }), distance: 1 });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 10, maxHp: 10 } }, fixedRolls([20, 20, 20]));
    assert.equal(result.hp.defender, 0);
    assert.equal(result.defeated.defender, true);
    // The counter and follow-up never happen.
    assert.equal(result.log.length, 1);
  },

  'Resire heals the user for half the damage dealt': () => {
    const f = buildForecast({
      attacker: profile({ atk: 10, might: 6, group: 'light', tags: ['lifesteal:50'], currentHP: 10 }),
      defender: profile({ group: 'bow', def: 0, res: 0 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 10, maxHp: 30 }, defender: { hp: 60, maxHp: 60 } }, fixedRolls([20, 1]));
    assert.equal(result.hp.attacker, 10 + Math.floor(result.log[0].damage / 2));
  },

  'Post-combat damage and status land after the exchange': () => {
    const f = buildForecast({
      attacker: profile({ tags: ['effect:postCombatDamage:3', 'status:poisoned', 'requires:hit', 'requires:initiator'] }),
      defender: profile({ hp: 60, def: 0 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 60, maxHp: 60 } }, fixedRolls([20, 1]));
    assert.ok(result.postCombat.some(entry => entry.type === 'damage' && entry.amount === 3));
    assert.ok(result.postCombat.some(entry => entry.type === 'status' && entry.status === 'poisoned'));
  },

  'Refine parity is independent for each weapon effect and applies to either combatant': () => {
    const attacker = profile({ group: 'shiftingStone', tagGroups: [refineTags('evenstronger'), refineTags('oddlyglowing')] });
    const defender = profile({ group: 'shiftingStone', tagGroups: [refineTags('oddshaped'), refineTags('evenbrighter')] });
    for (const turn of [1, 2, 3, 4]) {
      const forecast = buildForecast({ attacker, defender, turn });
      assert.equal(forecast.attacker.postCombatDamage, turn % 2 === 0 ? 4 : 0);
      assert.equal(forecast.defender.postCombatDamage, turn % 2 === 1 ? 3 : 0);
      const result = resolveCombat(forecast,
        { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, () => 1);
      assert.equal(result.hp.attacker, turn % 2 === 1 ? 27 : 30);
      assert.equal(result.hp.defender, turn % 2 === 0 ? 26 : 30);
    }
  },

  'Curses inflict every qualifying status once, but not on misses or counters': () => {
    for (const [refine, status] of [['eerie', 'silenced'], ['incapacitating', 'shocked'],
      ['enraging', 'berserk'], ['enfeebling', 'broken']]) {
      const curse = profile({ group: 'curse', tagGroups: [refineTags('poison'), refineTags(refine), refineTags('poison')] });
      const foe = profile({ hp: 100 });
      const state = { attacker: { hp: 100, maxHp: 100 }, defender: { hp: 100, maxHp: 100 } };
      const forecast = buildForecast({ attacker: curse, defender: foe });
      const hit = resolveCombat(forecast, state, () => 20);
      assert.deepEqual(hit.postCombat.filter(entry => entry.type === 'status').map(entry => entry.status), ['poisoned', status]);
      assert.deepEqual(resolveCombat(forecast, state, () => 1).postCombat, []);
      const counter = resolveCombat(buildForecast({ attacker: foe, defender: curse }), state, () => 20);
      assert.deepEqual(counter.postCombat, []);
    }
  },

  'A missed attack cannot inflict a status that requires a hit': () => {
    const f = buildForecast({
      attacker: profile({ hit: 0, tags: ['status:silenced', 'requires:hit'] }),
      defender: profile({ avoid: 19, hp: 60 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 60, maxHp: 60 } }, fixedRolls([1, 1, 1, 1]));
    assert.equal(result.postCombat.some(entry => entry.type === 'status'), false);
  },

  'Half caps damage at the target remaining HP and cannot kill': () => {
    const f = buildForecast({
      attacker: profile({ group: 'curse', might: 0, tags: ['effect:replaceDamage:halveRemainingHP', 'limit:noLethal'] }),
      defender: profile({ group: 'sword', hp: 40 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 40, maxHp: 40 } }, fixedRolls([20, 1]));
    assert.equal(result.log[0].damage, 20);
    assert.equal(result.hp.defender, 20);
  },

  'Both combatants gain a Charge for fighting': () => {
    const f = buildForecast({ attacker: profile(), defender: profile(), distance: 1 });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([1, 1]));
    assert.deepEqual(result.chargeGained, { attacker: 1, defender: 1 });
  },

  /* ---------------------------------------------------------------- */
  /*  Skills                                                           */
  /* ---------------------------------------------------------------- */

  'Expertise adds flat Attack and Hit': () => {
    const f = buildForecast({
      attacker: profile({ atk: 10, might: 6, skillList: [skill('Expertise', ['grant:atk:+3', 'grant:hit:+1'])] }),
      defender: profile({ group: 'bow', def: 0 }),
      distance: 1
    });
    assert.equal(f.attacker.power, 19);
    assert.equal(f.attacker.hit, 3);
    assert.deepEqual(f.attacker.activeSkills, ['Expertise']);
  },

  'Quixotic trades Avoid for Hit on its owner only': () => {
    const quixotic = skill('Quixotic', ['grant:hit:+3', 'grant:avoid:-3']);
    const f = buildForecast({
      attacker: profile({ hit: 2, skillList: [quixotic] }),
      defender: profile({ avoid: 5, skillList: [quixotic] }),
      distance: 1
    });
    assert.equal(f.attacker.hit, 5);
    // The defender's own Quixotic lowers the Avoid the attacker must beat.
    assert.equal(f.attacker.avoid, 2);
  },

  'Breakers only fire against the named weapon': () => {
    const swordbreaker = skill('Swordbreaker', ['condition:foeWeapon:sword', 'grant:hit:+3', 'grant:avoid:+3']);
    const vsSword = buildForecast({
      attacker: profile({ group: 'lance', hit: 2, skillList: [swordbreaker] }),
      defender: profile({ group: 'sword' }),
      distance: 1
    });
    // Hit 2 + 3 from the skill, and +2 more because Lance beats Sword.
    assert.equal(vsSword.attacker.hit, 7);
    assert.deepEqual(vsSword.attacker.activeSkills, ['Swordbreaker']);

    const vsAxe = buildForecast({
      attacker: profile({ group: 'lance', hit: 2, skillList: [swordbreaker] }),
      defender: profile({ group: 'axe' }),
      distance: 1
    });
    assert.deepEqual(vsAxe.attacker.activeSkills, []);
  },

  'Specialists apply the matching conditional effect independently': () => {
    for (const [name, favored, disfavored] of [
      ['Physical Specialist', 'physical', 'magical'],
      ['Magical Specialist', 'magical', 'physical']
    ]) {
      const specialist = skill(name, [
        `condition:foeDamageType:${favored}:hit+1`,
        `condition:foeDamageType:${disfavored}:avoid-1`
      ]);
      const attacker = profile({ skillList: [specialist] });
      const mods = defender => buildForecast({ attacker, defender }).attacker.mods;
      assert.equal(mods(profile({ damageType: favored })).hit, 1);
      assert.equal(mods(profile({ damageType: favored })).avoid, 0);
      assert.equal(mods(profile({ damageType: disfavored })).hit, 0);
      assert.equal(mods(profile({ damageType: disfavored })).avoid, -1);
      assert.equal(mods(profile({ group: null })).hit, 0);
      assert.equal(mods(profile({ group: null })).avoid, 0);
      const gated = profile({ currentHP: 10, hp: 30, skillList: [
        skill(name, [...specialist.tags, 'condition:hp>=50%'])
      ] });
      assert.equal(buildForecast({ attacker: gated, defender: profile({ damageType: favored }) }).attacker.mods.hit, 0);
    }
  },

  'HP-threshold skills respect current HP': () => {
    const deathBlow = skill('Death Blow', ['condition:hp>=50%', 'requires:initiator', 'effect:bonusDamage:+3']);
    const healthy = buildForecast({
      attacker: profile({ hp: 30, currentHP: 30, def: 0, skillList: [deathBlow] }),
      defender: profile({ group: 'bow', def: 0 }),
      distance: 1
    });
    const wounded = buildForecast({
      attacker: profile({ hp: 30, currentHP: 10, def: 0, skillList: [deathBlow] }),
      defender: profile({ group: 'bow', def: 0 }),
      distance: 1
    });
    assert.equal(healthy.attacker.damage - wounded.attacker.damage, 3);
  },

  'requires:initiator skills do not fire on the counter': () => {
    const deathBlow = skill('Death Blow', ['condition:hp>=50%', 'requires:initiator', 'effect:bonusDamage:+3']);
    const f = buildForecast({
      attacker: profile({ group: 'bow' }),
      defender: profile({ group: 'sword', skillList: [deathBlow] }),
      distance: 1
    });
    assert.deepEqual(f.defender.activeSkills, []);
  },

  'Wrath lowers the foe Critical Avoid while wounded': () => {
    const wrath = skill('Wrath', ['condition:hp<=50%', 'mod:enemyCritAvoid:-5']);
    const f = buildForecast({
      attacker: profile({ hp: 30, currentHP: 9, skillList: [wrath] }),
      defender: profile({ critAvoid: 20 }),
      distance: 1
    });
    assert.equal(f.attacker.critAvoidTarget, 15);
  },

  'Vantage lets the defender strike first': () => {
    const f = buildForecast({
      attacker: profile(),
      defender: profile({ hp: 30, currentHP: 10, skillList: [skill('Vantage', ['condition:hp<=50%', 'priority:attackFirst'])] }),
      distance: 1
    });
    assert.equal(f.vantage, true);
    assert.deepEqual(f.order.map(e => `${e.side}:${e.label}`), ['defender:Vantage', 'attacker:Attack']);
  },

  'Desperation moves the follow-up ahead of the counter': () => {
    const f = buildForecast({
      attacker: profile({ spd: 9, hp: 30, currentHP: 10, skillList: [skill('Desperation', ['condition:hp<=50%', 'requires:initiator', 'priority:followupBeforeCounter'])] }),
      defender: profile({ spd: 4 }),
      distance: 1
    });
    assert.deepEqual(f.order.map(e => e.side), ['attacker', 'attacker', 'defender']);
  },

  'Quick Riposte grants a follow-up without the Speed lead': () => {
    const f = buildForecast({
      attacker: profile({ spd: 5 }),
      defender: profile({ spd: 5, skillList: [skill('Quick Riposte', ['condition:hp>=75%', 'requires:defender', 'effect:guaranteedFollowup'])] }),
      distance: 1
    });
    assert.equal(f.defenderFollowUp, true);
  },

  'Wary Fighter shuts off follow-ups for both sides': () => {
    const f = buildForecast({
      attacker: profile({ spd: 12 }),
      defender: profile({ spd: 4, skillList: [skill('Wary Fighter', ['condition:hp>=50%', 'deny:followup:both'])] }),
      distance: 1
    });
    assert.equal(f.attackerFollowUp, false);
  },

  'Hardy Bearing cancels priority skills on both sides': () => {
    const f = buildForecast({
      attacker: profile({ skillList: [skill('Hardy Bearing', ['disable:prioritySkills', 'disable:frequencySkills'])] }),
      defender: profile({ hp: 30, currentHP: 10, skillList: [skill('Vantage', ['condition:hp<=50%', 'priority:attackFirst'])] }),
      distance: 1
    });
    assert.equal(f.vantage, false);
    assert.deepEqual(f.order[0].side, 'attacker');
  },

  'Cancel Affinity switches the weapon triangle off': () => {
    const f = buildForecast({
      attacker: profile({ group: 'sword', hit: 2, skillList: [skill('Cancel Affinity', ['override:weaponTriangle'])] }),
      defender: profile({ group: 'axe' }),
      distance: 1
    });
    assert.equal(f.attacker.triangle, 'neutral');
    assert.equal(f.attacker.hit, 2);
  },

  'Triangle Adept turns WTA into full Advantage': () => {
    const adept = skill('Triangle Adept', ['amplify:weaponTriangle']);
    const plain = buildForecast({
      attacker: profile({ group: 'sword', hit: 0 }),
      defender: profile({ group: 'axe', avoid: 5 }),
      distance: 1
    });
    assert.equal(plain.attacker.mode, 'normal');

    const withAdept = buildForecast({
      attacker: profile({ group: 'sword', hit: 0, skillList: [adept] }),
      defender: profile({ group: 'axe', avoid: 5 }),
      distance: 1
    });
    assert.equal(withAdept.attacker.triangle, 'advantage');
    assert.equal(withAdept.attacker.mode, 'advantage');

    // WTD becomes outright Disadvantage for the Adept user.
    const disadvantaged = buildForecast({
      attacker: profile({ group: 'axe', hit: 2, skillList: [adept] }),
      defender: profile({ group: 'sword', avoid: 5 }),
      distance: 1
    });
    assert.equal(disadvantaged.attacker.triangle, 'disadvantage');
    assert.equal(disadvantaged.attacker.mode, 'disadvantage');
  },

  'Fortune negates the critical multiplier': () => {
    const f = buildForecast({
      attacker: profile({ hit: 2, tags: ['mod:enemyCritAvoid:-5'] }),
      defender: profile({ critAvoid: 20, skillList: [skill('Fortune', ['immune:critMultiplier'])] }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 99, maxHp: 99 } }, fixedRolls([20, 1]));
    assert.equal(result.log[0].crit, true);
    assert.equal(result.log[0].damage, f.attacker.damage);
  },

  'Shield skills deny effective damage': () => {
    const base = { group: 'axe', atk: 10, might: 6, tags: ['effective:scaled'] };
    const unprotected = buildForecast({
      attacker: profile(base),
      defender: profile({ group: 'bow', def: 5, traits: ['Scaled'] }),
      distance: 1
    });
    const shielded = buildForecast({
      attacker: profile(base),
      defender: profile({ group: 'bow', def: 5, traits: ['Scaled'], skillList: [skill('Svalinn Shield', ['immune:effective:scalerending'])] }),
      distance: 1
    });
    assert.equal(unprotected.attacker.effective, true);
    assert.equal(shielded.attacker.effective, false);
    assert.equal(shielded.attacker.damage, 11);
  },

  'Stances reduce only the matching damage type': () => {
    const steady = skill('Steady Stance', ['condition:hp>=50%', 'requires:defender', 'mod:physicalDamageTaken:-3', 'min:1']);
    const vsPhysical = buildForecast({
      attacker: profile({ group: 'sword', damageType: 'physical', atk: 10, might: 6 }),
      defender: profile({ group: 'bow', def: 0, res: 0, skillList: [steady] }),
      distance: 1
    });
    const vsMagical = buildForecast({
      attacker: profile({ group: 'anima', damageType: 'magical', atk: 10, might: 6 }),
      defender: profile({ group: 'bow', def: 0, res: 0, skillList: [steady] }),
      distance: 1
    });
    assert.equal(vsPhysical.attacker.damage, 13);
    assert.equal(vsMagical.attacker.damage, 16);
  },

  'Natural Cover needs terrain and floors damage at 1': () => {
    const cover = skill('Natural Cover', ['condition:terrainEffectActive', 'mod:damageTaken:-3', 'min:1']);
    const inForest = buildForecast({
      attacker: profile({ atk: 10, might: 6 }),
      defender: profile({ group: 'bow', def: 0, terrain: { avoid: 2, def: 1 }, skillList: [cover] }),
      distance: 1
    });
    const onPlains = buildForecast({
      attacker: profile({ atk: 10, might: 6 }),
      defender: profile({ group: 'bow', def: 0, terrain: {}, skillList: [cover] }),
      distance: 1
    });
    assert.equal(inForest.attacker.damage, 13);
    assert.equal(onPlains.attacker.damage, 16);
  },

  'Blessed Strike targets the softer of Def and Res': () => {
    const f = buildForecast({
      attacker: profile({ group: 'shiftingStone', atk: 10, might: 6, skillList: [skill('Blessed Strike', ['damage:useLower:def|res'])] }),
      defender: profile({ group: 'bow', def: 12, res: 2 }),
      distance: 1
    });
    assert.equal(f.attacker.mitigationStat, 'res');
    assert.equal(f.attacker.damage, 14);
  },

  'Distant Counter answers from any range': () => {
    const f = buildForecast({
      attacker: profile({ group: 'bow', range: { min: 2, max: 2 } }),
      defender: profile({ group: 'sword', range: { min: 1, max: 1 }, skillList: [skill('Distant Counter', ['enable:counterAtAnyRange'])] }),
      distance: 2
    });
    assert.equal(f.defender.canAct, true);
  },

  'Distant Shot extends the equipped range': () => {
    const f = buildForecast({
      attacker: profile({ group: 'shiftingStone', range: { min: 1, max: 1 }, skillList: [skill('Distant Shot', ['grant:maxRange:+1'])] }),
      defender: profile(),
      distance: 2
    });
    assert.equal(f.attacker.range.max, 2);
    assert.equal(f.attacker.canAct, true);
  },

  'Guard denies the foe their Charge': () => {
    const f = buildForecast({
      attacker: profile(),
      defender: profile({ skillList: [skill('Guard', ['effect:denyChargeToFoe'])] }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([1, 1]));
    assert.equal(result.chargeGained.attacker, 0);
    assert.equal(result.chargeGained.defender, 1);
  },

  'Flashing Blade grants an extra Charge when faster': () => {
    const flashing = skill('Flashing Blade', ['condition:spd>foeSpd', 'requires:initiator', 'effect:bonusCharge:+1']);
    const f = buildForecast({
      attacker: profile({ spd: 8, skillList: [flashing] }),
      defender: profile({ spd: 5 }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 30, maxHp: 30 }, defender: { hp: 30, maxHp: 30 } }, fixedRolls([1, 1]));
    assert.equal(result.chargeGained.attacker, 2);
  },

  'Poison Body reverses enemy lifesteal': () => {
    const f = buildForecast({
      attacker: profile({ atk: 10, might: 6, group: 'light', damageType: 'magical', tags: ['lifesteal:50'] }),
      defender: profile({ group: 'bow', def: 0, res: 0, skillList: [skill('Poison Body', ['override:enemyLifesteal:reverse'])] }),
      distance: 1
    });
    const result = resolveCombat(f, { attacker: { hp: 20, maxHp: 30 }, defender: { hp: 60, maxHp: 60 } }, fixedRolls([20, 1]));
    assert.equal(result.hp.attacker, 20 - Math.trunc(result.log[0].damage / 2));
  },

  'Combat Arts never apply passively': () => {
    const f = buildForecast({
      attacker: profile({ skillList: [skill('Luna', ['combatArt', 'effect:foeDefOrRes:-0.5'], { requiredCharge: 3 })] }),
      defender: profile(),
      distance: 1
    });
    assert.deepEqual(f.attacker.activeSkills, []);
  },

  'Unknown conditions never fire a skill by accident': () => {
    const f = buildForecast({
      attacker: profile({ skillList: [skill('Mystery', ['condition:somethingUnmodelled', 'grant:hit:+99'])] }),
      defender: profile(),
      distance: 1
    });
    assert.deepEqual(f.attacker.activeSkills, []);
    assert.equal(f.attacker.hit, 2);
  },

  /* ---------------------------------------------------------------- */
  /*  Attack roll plumbing                                             */
  /* ---------------------------------------------------------------- */

  'The dice pool matches what the exchange consumes': () => {
    // Normal accuracy spends one die per strike.
    const even = buildForecast({ attacker: profile({ hit: 2 }), defender: profile({ avoid: 5 }), distance: 1 });
    assert.equal(even.attacker.mode, 'normal');
    assert.equal(diceNeeded(even), even.order.length);

    // Advantage and disadvantage spend two.
    const lopsided = buildForecast({ attacker: profile({ hit: 20 }), defender: profile({ avoid: 2 }), distance: 1 });
    assert.equal(lopsided.attacker.mode, 'advantage');
    const expected = lopsided.order.reduce(
      (n, e) => n + (lopsided[e.side].mode === 'normal' ? 1 : 2), 0);
    assert.equal(diceNeeded(lopsided), expected);
    assert.ok(diceNeeded(lopsided) > lopsided.order.length);
  },

  'Every strike in the order consumes a roll and is logged': () => {
    const f = buildForecast({
      attacker: profile({ spd: 9, atk: 3, might: 1 }),
      defender: profile({ spd: 4, def: 50, hp: 999 }),
      distance: 1
    });
    let used = 0;
    const counting = () => { used++; return 10; };
    const result = resolveCombat(f, { attacker: { hp: 999, maxHp: 999 }, defender: { hp: 999, maxHp: 999 } }, counting);

    assert.equal(result.log.length, f.order.length);
    assert.equal(used, diceNeeded(f));
    result.log.forEach((entry, i) => {
      assert.equal(entry.side, f.order[i].side);
      assert.equal(entry.dice.length, f[entry.side].mode === 'normal' ? 1 : 2);
      assert.equal(entry.total, entry.roll + f[entry.side].hit);
    });
  },

  'A real randomised exchange stays within legal bounds': () => {
    for (let seed = 0; seed < 200; seed++) {
      const f = buildForecast({
        attacker: profile({ atk: 12, spd: 9, might: 6, hp: 40 }),
        defender: profile({ group: 'axe', atk: 9, spd: 4, def: 4, hp: 40 }),
        distance: 1
      });
      const result = resolveCombat(f, { attacker: { hp: 40, maxHp: 40 }, defender: { hp: 40, maxHp: 40 } });

      for (const side of ['attacker', 'defender']) {
        assert.ok(result.hp[side] >= 0, 'HP never goes negative');
        assert.ok(result.hp[side] <= 40, 'HP never exceeds the maximum');
      }
      for (const entry of result.log) {
        assert.ok(entry.roll >= 1 && entry.roll <= 20, `d20 in range, got ${entry.roll}`);
        assert.ok(entry.damage >= 0);
        if (entry.hit) assert.ok(entry.damage >= 1, 'a hit always deals at least 1');
        else assert.equal(entry.damage, 0, 'a miss deals nothing');
        if (entry.crit) assert.ok(entry.hit, 'a crit is always a hit');
      }
      // Combat stops the moment someone falls.
      const fallIndex = result.log.findIndex(e => e.targetHp === 0);
      if (fallIndex !== -1) assert.equal(fallIndex, result.log.length - 1);
    }
  },

  'Dice pools do not silently substitute unlogged rolls': async () => {
    globalThis.Roll = class {
      dice = [{ results: [{ result: 12 }] }];
      async evaluate() { return this; }
    };
    await assert.rejects(rollDicePool(0), /at least one/);
    await assert.rejects(rollDicePool(2), /expected number/);
    const pool = await rollDicePool(1);
    assert.equal(pool.next(), 12);
    assert.throws(() => pool.next(), /exhausted/);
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

console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} combat checks passed.`);
process.exit(failed ? 1 : 0);
