import { cureStatuses, isStatusKey } from '../effects/statuses.ts';
import { clearPhaseSkillBuffs } from '../effects/buffs.ts';
import { weaponTags } from '../refineIndex.ts';
import { buildUnitProfile } from '../rules.ts';
import { tokenDocumentDistance } from './apply.ts';
import { availableWholeAction } from './actionState.ts';
import { applyMutualDisables, evaluateSkills } from './skillEffects.ts';
import { isCarried } from './rescueState.ts';
import { assertPerformConfigured } from '../perform.ts';
import type {
  CombatContext, CombatForecast, CombatLogEntry, CombatSide, ForecastSide,
  PostCombatEntry, SkillModifiers, StatusKey, UnitProfile
} from '../../types/hol.ts';

/** Validate an action on the active GM before spending resources or resolving it. */
export function onBeforeAction(token: Token, requester: GameUser, requirePhase = false, allowSpent = false): void {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve actions.');
  if (!token.actor || token.actor.type !== 'unit') throw new Error('The acting token must be a unit.');
  if (!token.actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
  assertPerformConfigured(token.actor);
  if (buildUnitProfile(token.actor, { weaponTags }).currentHP <= 0) throw new Error('A defeated unit cannot act.');
  availableWholeAction(token, requirePhase, true, allowSpent);
}

function terrainActive(profile: UnitProfile): boolean {
  if (profile.ignoresTerrain) return false;
  const terrain = profile.terrain;
  return !!(terrain?.avoid || terrain?.def || terrain?.hpStart);
}

/** Evaluate passive combat skills once for both the forecast and resolution. */
export function onBeforeCombat(
  attacker: UnitProfile, defender: UnitProfile, distance: number, turn: number, context: CombatContext
): { attacker: SkillModifiers; defender: SkillModifiers } {
  const shared = { distance, turn, ...context };
  const attackerMods = evaluateSkills(attacker, {
    ...shared, self: attacker, foe: defender, role: 'attacker',
    selfTerrainActive: context.attackerTerrainActive ?? terrainActive(attacker),
    rescuing: context.attackerRescuing
  });
  const defenderMods = evaluateSkills(defender, {
    ...shared, self: defender, foe: attacker, role: 'defender',
    selfTerrainActive: context.defenderTerrainActive ?? terrainActive(defender),
    rescuing: context.defenderRescuing
  });
  if (context.attackerStrategies?.includes('gamble')) {
    attackerMods.hit += 5;
    attackerMods.criticalOnly = true;
    attackerMods.active.push('Gamble');
  }
  if (context.attackerStrategies?.includes('deep-bite')) attackerMods.active.push('Deep Bite');
  if (context.attackerStrategies?.includes('bane')) {
    attackerMods.hit += context.strategyParameters?.bane ?? 1;
    attackerMods.active.push('Bane');
  }
  if (context.attackerStrategies?.includes('curved-shot')) {
    attackerMods.maxRange += context.strategyParameters?.curvedShot?.boost ?? 1;
    attackerMods.active.push('Curved Shot');
  }
  if (context.attackerStrategies?.includes('subdue')) attackerMods.active.push('Subdue');
  if (context.attackerStrategies?.includes('triangle-attack')) attackerMods.active.push('Triangle Attack (GM approval)');
  if (context.attackerPerformance?.stalwart) attackerMods.denyFoeFollowup = true;
  if (context.defenderPerformance?.stalwart) defenderMods.denyFoeFollowup = true;
  applyMutualDisables(attackerMods, defenderMods);
  return { attacker: attackerMods, defender: defenderMods };
}

/** Resolve the accuracy roll immediately before one strike. */
export function onBeforeStrike(profile: ForecastSide, rng: () => number): {
  value: number; dice: number[]; total: number; hit: boolean; crit: boolean;
} {
  if (profile.automaticHit && profile.automaticCrit) return { value: 0, dice: [], total: profile.hit, hit: true, crit: true };
  const first = rng();
  const dice = [first];
  if (profile.mode !== 'normal') dice.push(rng());
  const value = profile.mode === 'advantage' ? Math.max(...dice)
    : profile.mode === 'disadvantage' ? Math.min(...dice) : first;
  const total = value + profile.hit;
  const hitsAvoid = profile.automaticHit || total > profile.avoid;
  const crit = !!hitsAvoid && (profile.automaticCrit || profile.canCrit && total > profile.critAvoidTarget);
  return { value, dice, total, hit: hitsAvoid && (!profile.mods.criticalOnly || crit), crit };
}

/** Apply existing strike and defensive modifiers before HP is reduced. */
export function onIncomingDamage(profile: ForecastSide, foe: ForecastSide, targetHp: number, crit: boolean, sourceHp = 0, sourceMaxHp = 0): number {
  const multiplier = crit && !profile.critNegatedByFoe ? profile.critMultiplier : 1;
  const bonus = profile.vengeance ? Math.floor(Math.max(0, sourceMaxHp - sourceHp) / 2) : 0;
  let damage = (profile.halvesRemainingHP ? Math.max(0, Math.floor(targetHp / 2)) : (profile.damage + bonus) * multiplier)
    * (profile.techniqueMultiplier ?? 1);
  const floor = foe.mods?.minDamage ?? 0;
  if (floor) damage = Math.max(floor, damage);
  if (profile.tags.has('limit:noLethal')) damage = Math.min(damage, Math.max(0, targetHp - 1));
  return damage;
}

function statusesFromTags(tags: Set<string>): StatusKey[] {
  const aliases: Record<string, string> = { shock: 'shocked', break: 'broken' };
  const statuses = new Set<StatusKey>();
  for (const tag of tags) {
    if (!tag.startsWith('status:')) continue;
    const raw = tag.slice(7);
    const key = aliases[raw] ?? raw;
    if (isStatusKey(key)) statuses.add(key);
  }
  return [...statuses];
}

/** Apply post-combat skill and weapon effects and calculate earned Charge. */
export function onAfterCombat(
  forecast: CombatForecast, hp: Record<CombatSide, number>, log: CombatLogEntry[]
): { postCombat: PostCombatEntry[]; chargeGained: Record<CombatSide, number> } {
  const postCombat: PostCombatEntry[] = [];
  for (const side of ['attacker', 'defender'] as CombatSide[]) {
    const foe: CombatSide = side === 'attacker' ? 'defender' : 'attacker';
    const profile = forecast[side];
    if (!profile.canAct) continue;
    if (log.some(entry => entry.combatEnded) && !log.some(entry => entry.side === side && !entry.combatEnded)) continue;

    if (profile.postCombatDamage && hp[foe] > 0) {
      hp[foe] = Math.max(0, hp[foe] - profile.postCombatDamage);
      postCombat.push({ side, target: foe, type: 'damage', amount: profile.postCombatDamage });
    }
    const inflicted = new Set<StatusKey>();
    for (const tags of profile.tagGroups) {
      if (profile.weaponGroup === 'staff' || hp[foe] <= 0
        || (tags.has('requires:initiator') && side !== 'attacker')
        || (tags.has('requires:hit') && !log.some(entry => entry.side === side && entry.hit))) continue;
      for (const status of statusesFromTags(tags)) {
        if (inflicted.has(status)) continue;
        inflicted.add(status);
        postCombat.push({ side, target: foe, type: 'status', status });
      }
    }
  }
  return {
    postCombat,
    chargeGained: {
      attacker: forecast.attacker.canAct && !forecast.defender.mods.denyChargeToFoe
        ? 1 + forecast.attacker.mods.bonusCharge : 0,
      defender: forecast.attacker.canAct && !forecast.attacker.mods.denyChargeToFoe
        ? 1 + forecast.defender.mods.bonusCharge : 0
    }
  };
}

export function alliedTypes(a: string, b: string): boolean {
  if (a === b) return true;
  const partners = new Set(['player', 'partner']);
  return partners.has(a.toLowerCase()) && partners.has(b.toLowerCase());
}

interface PhaseUnit {
  actor: Actor;
  token: TokenDocument;
  type: string;
}

export async function onPhaseEnd(combat: Combat, actors: Iterable<Actor>, type: string): Promise<void> {
  for (const actor of actors) await clearPhaseSkillBuffs(actor, combat.id, 'phaseEnd', type);
}

/** Run positive phase-start skills before status countdown and negative effects. */
export async function onPhaseStart(
  combat: Combat, assignments: Record<string, string>, type: string
): Promise<{ actor: Actor; source: Actor; text: string }[]> {
  const units: PhaseUnit[] = [];
  for (const entry of combat.combatants) {
    if (entry.actor?.type !== 'unit' || !entry.token || isCarried(entry.token)) continue;
    const assigned = assignments[entry.id];
    if (!assigned) throw new Error('Assign every unit in the encounter to a unit type first.');
    units.push({ actor: entry.actor, token: entry.token, type: assigned });
  }

  const notes: { actor: Actor; source: Actor; text: string }[] = [];
  const processed = new Set<string>();
  for (const source of units.filter(unit => unit.type === type)) {
    if (processed.has(source.actor.uuid)) continue;
    processed.add(source.actor.uuid);
    const profile = buildUnitProfile(source.actor, { weaponTags });
    const has = (key: string): boolean =>
      profile.skillList.some(skill => skill.key === key && skill.type === 'passive');
    const boon = has('boon');
    const vigor = has('vigor');
    const camaraderie = has('camaraderie');
    if (profile.currentHP <= 0 || (!boon && !vigor && !camaraderie)) continue;
    if (units.filter(unit => unit.actor.uuid === source.actor.uuid).length > 1) {
      throw new Error(`${source.actor.name} has multiple linked encounter tokens; phase-start skill position is ambiguous.`);
    }

    const nearby = new Map<string, { actor: Actor; distance: number }>();
    for (const target of units) {
      if (target.actor.uuid === source.actor.uuid || !alliedTypes(source.type, target.type)) continue;
      const distance = tokenDocumentDistance(source.token, target.token);
      if (distance < 1 || distance > 2) continue;
      const previous = nearby.get(target.actor.uuid);
      if (!previous || distance < previous.distance) nearby.set(target.actor.uuid, { actor: target.actor, distance });
    }
    if (camaraderie && nearby.size) {
      const hp = Math.min(profile.totals.hp, profile.currentHP + 5);
      if (hp > profile.currentHP) {
        await source.actor.update({ 'system.resources.hp.value': hp });
        notes.push({ actor: source.actor, source: source.actor, text: `Camaraderie restored ${hp - profile.currentHP} HP` });
      }
    }
    for (const target of nearby.values()) {
      if (target.distance !== 1) continue;
      if (boon) {
        const cured = await cureStatuses(target.actor);
        if (cured.length) notes.push({ actor: target.actor, source: source.actor,
          text: `Boon from ${source.actor.name} cured ${cured.join(', ')}` });
      }
      if (vigor) {
        const targetProfile = buildUnitProfile(target.actor, { weaponTags });
        if (targetProfile.currentHP > 0 && targetProfile.isTransformed && targetProfile.derived.gauge < 4) {
          await target.actor.update({ 'system.gauge': targetProfile.derived.gauge + 1 });
          notes.push({ actor: target.actor, source: source.actor, text: `Vigor from ${source.actor.name} increased Gauge` });
        }
      }
    }
  }
  return notes;
}
