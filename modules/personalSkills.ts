import { SYSTEM_ID } from './constants.ts';
import { slugForSkill } from './skills.ts';
import { phaseState } from './combat/phaseState.ts';
import { bonusChanges } from './effects/buffs.ts';
import type { UnitProfile } from '../types/hol.ts';

/** Only slotted skills count, not items merely carried in inventory. */
export function hasPersonal(actor: Actor, key: string): boolean {
  return ((actor.system.skills ?? []) as (string | null)[]).some(id => {
    const skill = id ? actor.items.get(id) : null;
    if (!skill || skill.type !== 'skill' || slugForSkill(skill) !== key) return false;
    const boss = actor.flags?.[SYSTEM_ID]?.boss as {
      markers?: number; skillThresholds?: Record<string, number>;
    } | undefined;
    const threshold = id ? boss?.skillThresholds?.[id] : undefined;
    return threshold === undefined || Number(boss?.markers) <= threshold;
  });
}

export function itemMagnitude(actor: Actor): number {
  return hasPersonal(actor, 'resourceful') ? 2 : 1;
}

export function personalStatBonuses(skills: ReadonlySet<string>, hp: number, maxHP: number): {
  atk: number; def: number; res: number;
} {
  const active = skills.has('tactically-minded') && maxHP > 0 && hp <= maxHP / 2;
  return active ? { atk: -2, def: 2, res: 2 } : { atk: 0, def: 0, res: 0 };
}

export function isLivingActor(actor: Actor): boolean {
  return Number(actor.system.resources?.hp?.value) > 0 || !!actor.flags?.[SYSTEM_ID]?.deferredKO;
}

export function isLivingProfile(profile: { currentHP: number; deferredKO?: boolean }): boolean {
  return profile.currentHP > 0 || !!profile.deferredKO;
}

export interface PersonalStrikeContext {
  self: UnitProfile;
  foe: UnitProfile;
  adjacentAllies: number;
  foeCanCounter: boolean;
}

/** Might is separate from damage so that triangle calculations include Figurehead. */
export function personalStrikeBonuses({ self, foe, adjacentAllies, foeCanCounter }: PersonalStrikeContext): {
  might: number; attack: number; hit: number; damageDealt: number; damageTaken: number;
} {
  const fullFoe = foe.totals.hp > 0 && foe.currentHP >= foe.totals.hp;
  const chivalry = self.skills.has('chivalry') && fullFoe;
  return {
    might: self.skills.has('figurehead') && adjacentAllies >= 2 ? self.nonCombatStats.charisma : 0,
    attack: self.skills.has('opportunist') && !foeCanCounter ? 4 : 0,
    hit: Number(self.skills.has('hunters-boon') && foe.currentHP < foe.totals.hp / 2)
      + 2 * Number(self.skills.has('in-extremis') && self.currentHP <= self.totals.hp / 4),
    damageDealt: chivalry ? 2 : 0,
    damageTaken: chivalry ? -2 : 0
  };
}

export function personalCombatBonuses(self: UnitProfile, foe: UnitProfile, facts: {
  adjacentAllies: number; foeCanCounter: boolean;
}): { might: number; attack: number; hit: number; damageDealt: number; damageTaken: number; forceDisadvantage: boolean } {
  return { ...personalStrikeBonuses({ self, foe, ...facts }),
    forceDisadvantage: heritorTriangleAdvantage(self, foe.equipped?.tags ?? new Set<string>()) };
}

/** Returns the attacker's triangle against the heritor, without granting effectiveness. */
export function heritorTriangleAdvantage(defender: UnitProfile, weaponTags: ReadonlySet<string>): boolean {
  return (defender.skills.has('heritor-of-feathers') && weaponTags.has('effective:winged'))
    || (defender.skills.has('heritor-of-furs') && weaponTags.has('effective:furred'))
    || (defender.skills.has('heritor-of-scales') && weaponTags.has('effective:scaled'));
}

export function shiningArmorApplies(rescuer: UnitProfile, passenger: UnitProfile | null): boolean {
  return !!passenger && rescuer.skills.has('shining-armor') && passenger.totals.hp > 0
    && passenger.currentHP <= passenger.totals.hp / 4;
}

export function personalTurnHealing(profile: UnitProfile, adjacentAllies: readonly UnitProfile[]): number {
  return 2 * Number(profile.skills.has('forager') && profile.terrainKey === 'forest')
    + 2 * Number(profile.skills.has('animal-friend')
      && adjacentAllies.some(ally => ally.traits.some(trait => trait.toLowerCase() === 'furred')));
}

/** A Peacebringer never suppresses its own damage; repeated auras do not stack. */
export function peacebringerPenalty(sources: readonly { self: boolean; distance: number; skills: ReadonlySet<string> }[]): number {
  return sources.some(source => !source.self && source.distance >= 1 && source.distance <= 2
    && source.skills.has('peacebringer')) ? -2 : 0;
}

export interface DeferredKOState { encounterId: string; phase: string; round: number }
type PersonalClock = DeferredKOState;

export function hunterGraspActive(actor: Actor): boolean {
  return !!actor.flags?.[SYSTEM_ID]?.huntersGrasp;
}

/** The target suffers the penalty through the end of its next turn. */
export async function applyHuntersGrasp(source: Actor, target: Actor, combat: Combat, targetPhase: string): Promise<void> {
  if (!hasPersonal(source, 'hunters-grasp')) return;
  const state = phaseState(combat);
  if (!state || state.index < 0 || !state.types.includes(targetPhase)) throw new Error("Hunter's Grasp requires configured encounter phases.");
  const round = state.round + Number(state.types.indexOf(targetPhase) <= state.index);
  const clock: PersonalClock = { encounterId: combat.id, phase: targetPhase, round };
  await target.setFlag(SYSTEM_ID, 'huntersGrasp', clock);
}

export async function expireHuntersGrasp(actor: Actor, combat: Combat, phase: string, round: number): Promise<void> {
  const clock = actor.flags?.[SYSTEM_ID]?.huntersGrasp as PersonalClock | undefined;
  if (clock?.encounterId === combat.id && clock.phase === phase && clock.round <= round) {
    await actor.setFlag(SYSTEM_ID, 'huntersGrasp', null);
  }
}

/** Grant one non-stacking Fancy Footwork effect until the source's next phase starts. */
export async function applyFancyFootwork(source: Actor, target: Actor, skill: Item, combat: Combat, sourcePhase: string): Promise<void> {
  const previous = target.effects.filter(effect => {
    const buff = effect.flags?.[SYSTEM_ID]?.buff as Record<string, unknown> | undefined;
    return buff?.kind === 'phaseSkill' && buff.key === 'personal:fancy-footwork';
  });
  const data = {
    name: 'Fancy Footwork', img: skill.img, origin: skill.uuid,
    changes: bonusChanges({ atk: 2, spd: 2 }),
    flags: { [SYSTEM_ID]: { buff: { kind: 'phaseSkill', key: 'personal:fancy-footwork',
      sourceUuid: source.uuid, encounterId: combat.id, phaseOwner: sourcePhase, expires: 'phaseStart' } } }
  };
  await target.createEmbeddedDocuments('ActiveEffect', [data]);
  if (previous.length) await target.deleteEmbeddedDocuments('ActiveEffect', previous.map(effect => effect.id));
}

export function readDeferredKOState(value: unknown): DeferredKOState | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Partial<DeferredKOState>;
  return typeof data.encounterId === 'string' && typeof data.phase === 'string' && Number.isInteger(data.round)
    ? data as DeferredKOState : null;
}

export function deferredKOClock(actor: Actor): DeferredKOState | null {
  return readDeferredKOState(actor.flags?.[SYSTEM_ID]?.deferredKO);
}

/** Compute the next start of the unit's own configured phase. */
export function nextPersonalTurn(actor: Actor, combat: Combat | null | undefined): DeferredKOState | null {
  const state = phaseState(combat);
  if (!combat || !state || state.index < 0) return null;
  const entries = combat.combatants.filter(entry => entry.actor?.uuid === actor.uuid);
  if (entries.length !== 1) return null;
  const phase = state.assignments[entries[0]!.id];
  if (!phase || !state.types.includes(phase)) return null;
  return { encounterId: combat.id, phase, round: state.round + Number(state.types.indexOf(phase) <= state.index) };
}

/** Review a pending knockout without mutating the actor or its actual HP. */
export async function reviewForACause(actor: Actor): Promise<DeferredKOState | null> {
  if (actor.type !== 'unit' || Number(actor.system.resources?.hp?.value) <= 0
    || Number((actor.flags?.[SYSTEM_ID]?.boss as { markers?: number } | undefined)?.markers ?? 0) > 0
    || !hasPersonal(actor, 'for-a-cause')) return null;
  const clock = nextPersonalTurn(actor, game.combat);
  if (!clock) return null;
  const name = String(actor.name ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  if (!await foundry.applications.api.DialogV2.confirm({
    window: { title: 'For a Cause' },
    content: `<p>Attempt a Charisma check to defer ${name}'s KO?</p>`
  })) return null;
  const { rollNonCombatCheck } = await import('./checks.ts');
  const result = await rollNonCombatCheck(actor, 'charisma', 18);
  return result.total >= 18 ? clock : null;
}
