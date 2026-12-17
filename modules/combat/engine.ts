/**
 * Combat resolution for Heroes of Lite (rules p.22-24).
 *
 * `buildForecast` is pure: it takes two unit profiles and produces the Fire Emblem
 * style preview numbers. `resolveCombat` then rolls that forecast out strike by strike.
 */

import { triangleRelation, EFFECTIVE_TAGS, matchesTurnParity } from '../rules.ts';
import { onAfterCombat, onBeforeCombat, onBeforeStrike, onIncomingDamage } from './skillLifecycle.ts';
import { availableCombatTechniques, validateTechniqueSelections } from './techniques.ts';
import { readStrategyParameters, strategyCost } from './strategies.ts';
import { heritorTriangleAdvantage, personalCombatBonuses, personalStatBonuses } from '../personalSkills.ts';
import type { DeferredKOState } from '../personalSkills.ts';
import type {
  AccuracyMode, CombatContext, CombatForecast, CombatLogEntry, CombatResult,
  CombatSide, CombatState, ForecastSide, SkillModifiers,
  CombatTechnique, StatBlock, StatKey, StrikeOrderEntry, TriangleRelation, UnitProfile
} from '../../types/hol.ts';

export type { AccuracyMode };

/** A d20 roll needs to beat Avoid outright; ties go to the defender (rules p.23). */
export function requiredRoll(hit: number, avoid: number): number {
  return avoid - hit + 1;
}

/** Probability that a d20 meets or beats `needed`, honouring advantage/disadvantage. */
export function rollChance(needed: number, mode: AccuracyMode = 'normal'): number {
  const single = Math.min(1, Math.max(0, (21 - needed) / 20));
  if (mode === 'advantage') return 1 - (1 - single) ** 2;
  if (mode === 'disadvantage') return single ** 2;
  return single;
}

/**
 * Advantage comes from out-ranging the foe's Avoid; disadvantage from trailing it
 * by 8 or more. Having both cancels out (rules p.23).
 */
export function accuracyMode(
  hit: number,
  avoid: number,
  { forceAdvantage = false, forceDisadvantage = false } = {}
): AccuracyMode {
  const advantage = forceAdvantage || hit > avoid;
  const disadvantage = forceDisadvantage || hit <= avoid - 8;
  if (advantage && disadvantage) return 'normal';
  if (advantage) return 'advantage';
  if (disadvantage) return 'disadvantage';
  return 'normal';
}

/** Slaying refines triple Might against the matching Trait, and do not stack. */
export function effectiveMultiplier(tags: Set<string>, defenderTraits: Iterable<string>): number {
  const traits = new Set(defenderTraits);
  for (const [tag, trait] of Object.entries(EFFECTIVE_TAGS)) {
    if (tags.has(tag) && traits.has(trait)) return 3;
  }
  return 1;
}

function numericTag(tags: Set<string>, prefix: string): number | null {
  for (const tag of tags) {
    if (tag.startsWith(prefix)) {
      const value = Number(tag.slice(prefix.length));
      if (Number.isFinite(value)) return value;
    }
  }
  return null;
}

/** Maps a Shield skill's immunity onto the refine tag it negates. */
const IMMUNITY_TAGS: Record<string, string> = {
  scalerending: 'effective:scaled',
  furflaying: 'effective:furred',
  wingclipping: 'effective:winged',
  fiendslaying: 'effective:fiendish'
};

interface SideOptions {
  adjacentAllies?: number;
  foeCanCounter?: boolean;
  isInitiator: boolean;
  mods: SkillModifiers;
  foeMods: SkillModifiers;
  turn: number;
  rescuePenalty: boolean;
  foeRescuePenalty: boolean;
  techniques?: CombatTechnique[];
  guaranteed?: boolean;
  nonlethal?: boolean;
  advantage?: boolean;
  disadvantage?: boolean;
}

/** Build one side's attacking profile against the other. */
function buildSide(profile: UnitProfile, foeProfile: UnitProfile, { isInitiator, mods, foeMods, turn, rescuePenalty, foeRescuePenalty, techniques = [],
  guaranteed = false, nonlethal = false, advantage = false, disadvantage = false,
  adjacentAllies = 0, foeCanCounter = true }: SideOptions): ForecastSide {
  const weapon = profile.equipped;
  const tags = new Set(weapon?.tags ?? []);
  if (nonlethal) tags.add('limit:noLethal');
  const attributes: Partial<Record<CombatTechnique, string>> = { knightkneeler: 'effective:furred',
    helmsplitter: 'effective:scaled', grounder: 'effective:winged', 'bane-of-monsters': 'effective:fiendish' };
  for (const technique of techniques) if (attributes[technique]) tags.add(attributes[technique]!);
  const tagGroups = weapon?.tagGroups ?? [tags];
  const armed = !!weapon;

  // Skill stat grants sit on top of the profile totals and ignore stat caps (p.15).
  const addStats = (base: StatBlock, bonuses: Record<StatKey, number>): StatBlock => {
    const out = { ...base };
    for (const key of Object.keys(out) as StatKey[]) out[key] = base[key] + (bonuses[key] ?? 0);
    return out;
  };
  const totals = addStats(profile.totals, mods.stats);
  const foeTotals = addStats(foeProfile.totals, foeMods.stats);
  const personal = personalCombatBonuses(profile, foeProfile, { adjacentAllies, foeCanCounter });
  const foePersonal = personalCombatBonuses(foeProfile, profile, { adjacentAllies: 0, foeCanCounter: true });
  totals.atk += personal.attack;

  let triangle: TriangleRelation = triangleRelation(weapon?.group ?? '', foeProfile.equipped?.group ?? '', tags);
  const foeWeak = heritorTriangleAdvantage(foeProfile, tags);
  if (personal.forceDisadvantage && foeWeak) triangle = 'neutral';
  else if (personal.forceDisadvantage) triangle = 'disadvantage';
  else if (foeWeak) triangle = 'advantage';
  // Cancel Affinity switches the triangle off for both combatants (p.33).
  if (mods.cancelTriangle || foeMods.cancelTriangle) triangle = 'neutral';

  // Shields deny effectiveness against the matching slaying attribute.
  const immune = [...foeMods.immuneEffective].some(kind => {
    const tag = IMMUNITY_TAGS[kind];
    return !!tag && tags.has(tag);
  });
  const multiplier = armed && !immune ? effectiveMultiplier(tags, foeProfile.traits) : 1;

  // A staff brings only the user's Attack to a counterattack unless they have
  // Wrathful Staff, which lets it be used like any other weapon (rules p.10/p.37).
  const wrathfulStaff = mods.staffInitiate || (profile.skills?.has('wrathful-staff') ?? false);
  const staffCounter = weapon?.group === 'staff' && !isInitiator && !wrathfulStaff;
  const damageType = staffCounter ? 'physical' : weapon?.damageType ?? 'physical';
  const might = !armed || staffCounter ? 0 : (weapon!.might + personal.might) * multiplier;

  const siege = weapon?.group === 'siege';
  let power = (siege ? 0 : totals.atk) + might + profile.powerBonus;
  const tri = Math.floor(power / 5);
  if (triangle === 'advantage') power += tri;
  if (triangle === 'disadvantage') power -= tri;

  // Blessed Strike targets the softer of Def/Res; Sorcery Blade forces Res.
  const mitigationStat: StatKey = techniques.includes('sorcery-blade') ? 'res' : mods.damageUsesLowerDefRes
    ? (foeTotals.def <= foeTotals.res ? 'def' : 'res')
    : mods.damageVsRes || damageType === 'magical' ? 'res' : 'def';
  const mitigation = techniques.includes('eclipse') ? 0
    : techniques.includes('luna') || techniques.includes('aether') ? Math.floor(foeTotals[mitigationStat] / 2)
    : foeTotals[mitigationStat];

  const typedReduction = damageType === 'magical'
    ? foeMods.magicalDamageTaken
    : foeMods.physicalDamageTaken;
  const reduction = foeMods.damageTaken + typedReduction;
  const bonusStats: Partial<Record<CombatTechnique, StatKey>> = { 'dragon-fang': 'atk', 'finesse-blade': 'dex', ignis: 'def', glacies: 'res' };
  const bonus = techniques.reduce((sum, key) => sum + (bonusStats[key] ? Math.floor(totals[bonusStats[key]!] / 2) : 0), 0);
  const baseDamage = Math.max(1, power - mitigation + mods.bonusDamage + bonus + reduction
    + personal.damageDealt + foePersonal.damageTaken);

  const hit = profile.derived.hit + mods.hit + personal.hit
    + (triangle === 'advantage' ? 2 : triangle === 'disadvantage' ? -2 : 0);
  const shocked = foeProfile.status.keys?.includes('shocked');
  const avoid = shocked ? 0 : foeProfile.derived.avoid + foeMods.avoid;

  // Triangle Adept converts the triangle into full Advantage / Disadvantage (p.33).
  const statusRollLower = foeProfile.skills.has('monstrous') && [...tags].some(tag => tag.startsWith('status:'));
  const mode = statusRollLower ? 'normal' : accuracyMode(hit, avoid, {
    forceAdvantage: advantage || foeRescuePenalty || (mods.amplifyTriangle && triangle === 'advantage'),
    forceDisadvantage: disadvantage || rescuePenalty || (mods.amplifyTriangle && triangle === 'disadvantage')
  });

  // A Killer refine or Wrath lowers the *opponent's* Critical Avoid.
  const critAvoidTarget = (shocked ? 15 : foeProfile.derived.critAvoid + foeMods.avoid)
    + (numericTag(tags, 'mod:enemyCritAvoid:') ?? 0)
    + mods.enemyCritAvoid;
  const canCrit = !tags.has('limit:noCrit');

  const range = staffCounter ? { min: 1, max: 1 } : weapon?.range ?? { min: 1, max: 1 };
  const effectiveRange = { min: range.min, max: range.max + mods.maxRange };

  const hitNeeded = requiredRoll(hit, avoid);
  const critNeeded = requiredRoll(hit, critAvoidTarget);

  return {
    forACause: profile.skills.has('for-a-cause'),
    deferredKO: profile.deferredKO,
    statusRollLower,
    damageMultiplier: foeProfile.skills.has('anathema')
      ? weapon?.group === 'light' ? 2 : weapon?.group === 'anima' || weapon?.group === 'dark' ? 0.5 : 1 : 1,
    armed,
    weaponName: weapon?.name ?? 'Unarmed',
    weaponGroup: weapon?.group ?? '',
    damageType,
    range: effectiveRange,
    tags,
    tagGroups,
    mods,
    totals,
    triangle,
    effective: multiplier > 1,
    effectiveNegated: immune,
    power,
    tri,
    damage: baseDamage,
    mitigationStat,
    hit,
    avoid,
    critAvoidTarget,
    mode,
    hitNeeded,
    hitChance: guaranteed ? 1 : mods.criticalOnly
      ? canCrit ? rollChance(Math.max(hitNeeded, critNeeded), mode) : 0 : rollChance(hitNeeded, mode),
    automaticHit: guaranteed,
    automaticCrit: guaranteed,
    canCrit,
    critMultiplier: numericTag(tags, 'critMultiplier:') ?? 2,
    critNeeded,
    critChance: guaranteed ? 1 : canCrit ? rollChance(mods.criticalOnly ? Math.max(hitNeeded, critNeeded) : critNeeded, mode) : 0,
    staffCounter,
    wrathfulStaff,
    // Fortune strips the multiplier from incoming critical hits (p.33).
    critNegatedByFoe: foeMods.immuneCritMultiplier,
    lifesteal: foeMods.reverseLifesteal ? -(numericTag(tags, 'lifesteal:') ?? 0) : (numericTag(tags, 'lifesteal:') ?? 0),
    postCombatDamage: tagGroups.reduce((total, group) => total + (matchesTurnParity(group, turn)
      ? numericTag(group, 'effect:postCombatDamage:') ?? 0 : 0), 0) + mods.postCombatDamage,
    halvesRemainingHP: tags.has('effect:replaceDamage:halveRemainingHP'),
    activeSkills: mods.active,
    techniqueMultiplier: techniques.includes('astra') ? 2 : 1,
    techniqueHeals: Number(techniques.includes('sol')) + Number(techniques.includes('aether')),
    vengeance: techniques.includes('vengeance'),

    // Settled once both sides are known.
    canAct: false,
    strikesPerAttack: 1,
    attackCount: 0
  };
}

export interface ForecastArgs {
  attacker: UnitProfile;
  defender: UnitProfile;
  /** Tiles between the combatants. */
  distance?: number;
  /** Current combat turn, for parity skills. */
  turn?: number;
  context?: CombatContext;
}

/** Produce the full combat preview between two units. */
export function buildForecast({ attacker, defender, distance = 1, turn = 1, context = {} }: ForecastArgs): CombatForecast {
  const strategies = context.attackerStrategies ?? [];
  const parameters = readStrategyParameters(context.strategyParameters);
  const cost = strategies.reduce((sum, key) => sum + strategyCost(attacker, key, parameters), 0);
  const { attacker: attackerMods, defender: defenderMods } =
    onBeforeCombat(attacker, defender, distance, turn, context);
  const subdue = strategies.includes('subdue'), triangleAttack = strategies.includes('triangle-attack');
  const sideOptions = (side: CombatSide, strike = 0): SideOptions => {
    const initiator = side === 'attacker';
    const benefits = initiator ? context.attackerPerformance : context.defenderPerformance;
    const foeBenefits = initiator ? context.defenderPerformance : context.attackerPerformance;
    const foe = initiator ? defender : attacker;
    const selfMods = initiator ? attackerMods : defenderMods;
    const foeMods = initiator ? defenderMods : attackerMods;
    const foeBoard = initiator ? context.defenderBoard : context.attackerBoard;
    const foeStaffCounter = foe.equipped?.group === 'staff' && !foeMods.staffInitiate && !foe.skills.has('wrathful-staff');
    const foeRange = foeStaffCounter ? { min: 1, max: 1 } : foe.equipped?.range;
    const foeCanCounter = !!foe.equipped && !foe.status.blocksCounter && !foeBoard?.magicSealed
      && !foeMods.disableCounterSelf && !selfMods.disableCounterFoe
      && !(foe.status.blocksMagic && foe.equipped.damageType === 'magical')
      && !!foeRange && (foeMods.counterAtAnyRange || distance >= foeRange.min && distance <= foeRange.max + foeMods.maxRange);
    return {
      adjacentAllies: (initiator ? context.attackerBoard : context.defenderBoard)?.alliesWithin(1) ?? context.alliesWithin?.(1) ?? 0,
      foeCanCounter,
      isInitiator: initiator, mods: initiator ? attackerMods : defenderMods,
      foeMods: initiator ? defenderMods : attackerMods, turn,
      rescuePenalty: initiator
        ? context.attackerRescuePenalty ?? (!!context.attackerRescuing && !attacker.skills.has('savior'))
        : context.defenderRescuePenalty ?? (!!context.defenderRescuing && !defender.skills.has('savior')),
      foeRescuePenalty: initiator
        ? context.defenderRescuePenalty ?? (!!context.defenderRescuing && !defender.skills.has('savior'))
        : context.attackerRescuePenalty ?? (!!context.attackerRescuing && !attacker.skills.has('savior')),
      guaranteed: initiator && (subdue || triangleAttack && strike === 0), nonlethal: initiator && subdue,
      advantage: strike === 0 && !!benefits?.focused, disadvantage: strike === 0 && !!foeBenefits?.fortunate
    };
  };

  const a = buildSide(attacker, defender, sideOptions('attacker'));
  const d = buildSide(defender, attacker, sideOptions('defender'));
  a.barrier = context.attackerBarrier;
  d.barrier = context.defenderBarrier;
  a.healingBlocked = context.attackerHealingBlocked;
  d.healingBlocked = context.defenderHealingBlocked;
  if (attackerMods.criticalOnly && !a.automaticCrit) {
    a.critChance = a.canCrit ? rollChance(Math.max(a.hitNeeded, a.critNeeded), a.mode) : 0;
    a.hitChance = a.critChance;
  }
  if (context.attackerStrategies?.includes('deep-bite')) a.postCombatDamage *= 2;

  const inAttackerRange = distance >= a.range.min && distance <= a.range.max;
  // Staves cannot initiate combat without Wrathful Staff (rules p.10).
  a.canAct = !attacker.mapObject && (!defender.mapObject || defender.mapObject === 'wall')
    && a.armed && (attacker.currentHP > 0 || !!attacker.deferredKO) && (defender.currentHP > 0 || !!defender.deferredKO) && inAttackerRange
    && (a.weaponGroup !== 'siege' || !!attacker.usingSiege)
    && !context.attackerBlocked
    && !context.attackerBoard?.magicSealed
    && !(attacker.status.blocksMagic && attacker.equipped?.damageType === 'magical')
    && (a.weaponGroup !== 'staff' || a.wrathfulStaff);

  // Distant Counter lets the defender answer from any range (rules p.65).
  const defenderInRange = defenderMods.counterAtAnyRange
    || (distance >= d.range.min && distance <= d.range.max);
  d.canAct = d.armed
    && !defenderMods.disableCounterSelf && !attackerMods.disableCounterFoe
    && d.weaponGroup !== 'siege'
    && !context.defenderBoard?.magicSealed
    && defenderInRange
    && !defender.status.blocksCounter
    && !(defender.status.blocksMagic && defender.equipped?.damageType === 'magical')
    && (defender.currentHP > 0 || !!defender.deferredKO)
    && !context.defenderBlocked;

  const spdDiff = a.totals.spd - d.totals.spd;
  const followUpBlocked = attackerMods.denyFollowupBoth || defenderMods.denyFollowupBoth;

  const attackerFollowUp = a.canAct && !followUpBlocked && !defenderMods.denyFoeFollowup
    && !subdue && !triangleAttack
    && !a.tags.has('limit:noFollowUp')
    && a.weaponGroup !== 'siege'
    && (spdDiff >= 4 || (attackerMods.guaranteedFollowup && d.canAct));
  const defenderFollowUp = d.canAct && !followUpBlocked && !attackerMods.denyFoeFollowup
    && !d.tags.has('limit:noFollowUp')
    && d.weaponGroup !== 'siege'
    && (-spdDiff >= 4 || defenderMods.guaranteedFollowup);

  // Brave doubles each of the initiator's attacks (rules, Brave refine).
  a.strikesPerAttack = a.tags.has('effect:brave') ? 2 : 1;
  d.strikesPerAttack = 1;

  const order: StrikeOrderEntry[] = [];
  const push = (side: CombatSide, count: number, label: string): void => {
    for (let i = 0; i < count; i++) order.push({ side, label });
  };

  // Vantage lets the defender strike before the initiator (rules p.33).
  const vantage = d.canAct && defenderMods.attackFirst;
  if (vantage) push('defender', 1, 'Vantage');

  if (a.canAct) push('attacker', a.strikesPerAttack, 'Attack');

  // Desperation moves the initiator's follow-up ahead of the counter (rules p.33).
  const desperation = attackerFollowUp && attackerMods.followupBeforeCounter;
  if (desperation) push('attacker', a.strikesPerAttack, 'Follow-up');

  if (d.canAct && !vantage) push('defender', 1, 'Counter');
  if (attackerFollowUp && !desperation) push('attacker', a.strikesPerAttack, 'Follow-up');
  if (defenderFollowUp) push('defender', 1, 'Follow-up');
  if (strategies.includes('curved-shot') && a.canAct) {
    const prepaid = context.strategyParameters?.curvedShot?.attacks ?? 1;
    if (prepaid > order.filter(entry => entry.side === 'attacker').length) {
      throw new Error('Curved Shot cannot prepay more strikes than this unit can make.');
    }
    let remaining = prepaid;
    for (let index = 0; index < order.length;) {
      if (order[index]!.side === 'attacker' && remaining-- <= 0) order.splice(index, 1);
      else index++;
    }
  }

  a.attackCount = order.filter(entry => entry.side === 'attacker').length;
  d.attackCount = order.filter(entry => entry.side === 'defender').length;

  const forecast: CombatForecast = {
    markers: { attacker: attacker.markers ?? 0, defender: defender.markers ?? 0 },
    distance,
    turn,
    spdDiff,
    attackerFollowUp,
    defenderFollowUp,
    vantage,
    desperation,
    attacker: a,
    defender: d,
    order
  };
  {
    if (context.techniques?.length) validateTechniqueSelections(attacker, defender, forecast, context.techniques, cost);
    const indices = { attacker: 0, defender: 0 };
    for (const entry of order) {
      const index = indices[entry.side]++;
      const selected = context.techniques?.find(choice => choice.side === entry.side && choice.strike === index);
      const initiator = entry.side === 'attacker';
      const self = initiator ? attacker : defender, foe = initiator ? defender : attacker;
      if (selected) entry.techniques = selected.skills.map(key => availableCombatTechniques(self, foe).find(option => option.key === key)!);
      const base = forecast[entry.side];
      if (!selected && !triangleAttack && !context.attackerPerformance && !context.defenderPerformance) continue;
      entry.profile = { ...buildSide(self, foe, {
        ...sideOptions(entry.side, index), techniques: selected?.skills
      }), canAct: base.canAct, barrier: base.barrier };
    }
  }
  const liveProfile = (original: UnitProfile, currentHP: number): UnitProfile => {
    const was = personalStatBonuses(original.skills, original.currentHP, original.totals.hp);
    const now = personalStatBonuses(original.skills, currentHP, original.totals.hp);
    return { ...original, currentHP, totals: { ...original.totals,
      atk: original.totals.atk + now.atk - was.atk,
      def: original.totals.def + now.def - was.def,
      res: original.totals.res + now.res - was.res } };
  };
  forecast.rebuildStrike = (side, strike, hp) => {
    const foe = side === 'attacker' ? 'defender' : 'attacker';
    const selfProfile = liveProfile(side === 'attacker' ? attacker : defender, hp[side]);
    const foeProfile = liveProfile(side === 'attacker' ? defender : attacker, hp[foe]);
    const ordinal = order.slice(0, strike).filter(entry => entry.side === side).length;
    const entry = order[strike]!;
    return { ...buildSide(selfProfile, foeProfile, { ...sideOptions(side, ordinal),
      techniques: entry.techniques?.map(option => option.key) }),
    canAct: forecast[side].canAct, barrier: forecast[side].barrier, healingBlocked: forecast[side].healingBlocked };
  };
  return forecast;
}

/**
 * Roll out a forecast.
 * @param rng Injectable d20 source, used by the tests.
 */
export function resolveCombat(
  forecast: CombatForecast,
  state: CombatState,
  rng: () => number = () => Math.ceil(Math.random() * 20)
): CombatResult {
  const steps = combatSteps(forecast, state, rng);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export interface ReactionWindow {
  stage: 'before' | 'accuracy' | 'hit' | 'knockout';
  side: CombatSide;
  target: CombatSide;
  strike: number;
  damage: number;
  hp: Record<CombatSide, number>;
  dice?: number[];
}

export interface ReactionOutcome {
  deferredKO?: DeferredKOState | null;
  redirected?: boolean;
  halve?: boolean;
  reflect?: boolean;
  damage?: number;
  damageTaken?: number;
  chargeSpent?: number;
  notes?: string[];
  dice?: number[];
}

/** Yield at reaction boundaries without rerolling or replaying an accepted Reflex. */
export function* combatSteps(
  forecast: CombatForecast, state: CombatState, rng: () => number
): Generator<ReactionWindow, CombatResult, ReactionOutcome | undefined> {
  const hp: Record<CombatSide, number> = { attacker: state.attacker.hp, defender: state.defender.hp };
  const maxHp: Record<CombatSide, number> = { attacker: state.attacker.maxHp, defender: state.defender.maxHp };
  const log: CombatLogEntry[] = [];
  const chargeSpent = { attacker: 0, defender: 0 };
  const markersSpent = { attacker: 0, defender: 0 };
  const deferred = new Set<CombatSide>((['attacker', 'defender'] as CombatSide[]).filter(side => forecast[side].deferredKO));
  const deferredKO: Partial<Record<CombatSide, DeferredKOState>> = {};
  const forACauseReviewed: CombatSide[] = [];
  let unequipped: CombatSide | undefined;
  const spendMarker = (side: CombatSide): boolean => {
    if (hp[side] > 0 || markersSpent[side] || !(forecast.markers?.[side] ?? 0)) return false;
    markersSpent[side] += 1;
    hp[side] = maxHp[side];
    return true;
  };

  for (const [strike, entry] of forecast.order.entries()) {
    if (hp.attacker <= 0 && !deferred.has('attacker') || hp.defender <= 0 && !deferred.has('defender')) break;

    const side = entry.side;
    const foe = side === 'attacker' ? 'defender' : 'attacker';
    const profile = forecast.rebuildStrike?.(side, strike, hp) ?? entry.profile ?? forecast[side];
    const cost = (entry.techniques ?? []).reduce((sum, option) => sum + option.cost, 0);
    chargeSpent[side] += cost;
    const techniques = entry.techniques?.map(option => option.name);
    if (entry.techniques?.some(option => option.key === 'cease-conflict')) {
      unequipped = foe;
      log.push({ side, label: entry.label, dice: [], roll: 0, total: 0, mode: profile.mode, hit: false,
        crit: false, damage: 0, targetHp: hp[foe], techniques, chargeSpent: cost, combatEnded: true });
      break;
    }

    const beforeReaction = yield { stage: 'before', side, target: foe, strike, damage: 0,
      hp: { ...hp } };
    chargeSpent[foe] += beforeReaction?.chargeSpent ?? 0;
    let accuracy = onBeforeStrike(profile, rng);
    const reviewed = accuracy.dice.length ? yield { stage: 'accuracy', side, target: foe, strike, damage: 0,
      hp: { ...hp }, dice: accuracy.dice } : undefined;
    if (reviewed?.dice) {
      let index = 0;
      accuracy = onBeforeStrike(profile, () => {
        const value = reviewed.dice![index++];
        if (value === undefined) throw new Error('Reviewed accuracy dice are incomplete.');
        return value;
      });
    }
    const { value, dice, total, hit: hitLanded, crit } = accuracy;

    let damage = 0;
    let healed = 0;
    let reflected = 0;
    let backfire = 0;
    let markerSpent: CombatSide | undefined;
    const reflexes = [...(beforeReaction?.notes ?? [])];
    const backfires = profile.tags.has('accuracyCheckBetween:1-6') && total >= 1 && total <= 6;
    if (hitLanded || backfires) {
      const before = hp[foe];
      damage = onIncomingDamage(profile, forecast[foe], hp[foe], crit, hp[side], maxHp[side]);
      if (backfires) {
        backfire = damage;
        hp[side] = Math.max(0, hp[side] - damage);
        damage = 0;
      }
      if (beforeReaction?.halve) damage = Math.floor(damage / 2);
      const reaction = backfires ? undefined : yield { stage: 'hit', side, target: foe, strike, damage,
        hp: { ...hp } };
      chargeSpent[foe] += reaction?.chargeSpent ?? 0;
      reflexes.push(...(reaction?.notes ?? []));
      damage = reaction?.damage ?? damage;
      hp[foe] = Math.max(0, hp[foe] - damage);
      const taken = reaction?.damageTaken ?? Math.min(before, damage);

      if (!backfire && (profile.lifesteal || profile.techniqueHeals)) {
        let amount = Math.trunc((reaction?.redirected ? taken : damage) * (profile.lifesteal / 100))
          + Math.floor(taken / 2) * profile.techniqueHeals * (forecast[foe].mods.reverseLifesteal ? -1 : 1);
        if (amount > 0 && profile.healingBlocked) amount = 0;
        const after = Math.max(0, Math.min(maxHp[side], hp[side] + amount));
        healed = after - hp[side];
        hp[side] = after;
        if (after > 0) {
          deferred.delete(side);
          delete deferredKO[side];
        }
      }
      if (beforeReaction?.reflect && !backfires) {
        reflected = Math.min(before, damage);
        hp[side] = Math.max(0, hp[side] - reflected);
      }
      for (const candidate of ['attacker', 'defender'] as CombatSide[]) {
        if (spendMarker(candidate)) markerSpent ??= candidate;
      }
      if (!markerSpent) for (const candidate of ['attacker', 'defender'] as CombatSide[]) {
        if (hp[candidate] > 0 || deferred.has(candidate) || !forecast[candidate].forACause) continue;
        const decision = yield { stage: 'knockout', side, target: candidate, strike, damage, hp: { ...hp } };
        forACauseReviewed.push(candidate);
        if (decision?.deferredKO) {
          deferred.add(candidate);
          deferredKO[candidate] = decision.deferredKO;
          reflexes.push('For a Cause: knockout delayed');
        }
      }
    }

    log.push({
      side,
      label: entry.label,
      dice,
      roll: value,
      total,
      modifier: profile.hit,
      avoid: profile.avoid,
      mode: profile.mode,
      hit: hitLanded && !backfires,
      statusHit: !backfire && accuracy.statusHit,
      ...(backfire ? { backfire } : {}),
      ...(markerSpent ? { markerSpent, combatEnded: true } : {}),
      crit,
      ...(profile.automaticHit ? { automatic: true } : {}),
      damage,
      targetHp: hp[foe],
      ...(techniques?.length ? { techniques, chargeSpent: cost, healed } : {}),
      ...(reflexes.length ? { reflexes, reflected } : {})
    });
    if (markerSpent) break;
  }

  const { postCombat, chargeGained } = onAfterCombat(forecast, hp, log, (side, amount) => {
    if (markersSpent[side]) return;
    hp[side] = Math.max(0, hp[side] - amount);
    spendMarker(side);
  });
  for (const side of ['attacker', 'defender'] as CombatSide[]) {
    if (!markersSpent[side]) continue;
    hp[side] = maxHp[side];
    for (let index = postCombat.length - 1; index >= 0; index--) {
      if (postCombat[index]!.target === side) postCombat.splice(index, 1);
    }
  }

  return {
    log,
    hp,
    postCombat,
    chargeGained,
    chargeSpent,
    markersSpent,
    deferredKO,
    forACauseReviewed,
    ...(unequipped ? { unequipped } : {}),
    defeated: {
      attacker: hp.attacker <= 0 && !deferred.has('attacker'),
      defender: hp.defender <= 0 && !deferred.has('defender')
    }
  };
}
