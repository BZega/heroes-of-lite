import { combatArtCost, combatArtsDisabled } from './techniques.ts';
import type { ReactionOutcome, ReactionWindow } from './engine.ts';
import type { CombatForecast, CombatSide, UnitProfile } from '../../types/hol.ts';

export type ReflexKey = 'beastly-ward' | 'guardian' | 'pavise' | 'aegis' | 'counter' | 'countermagic' | 'miracle';
export interface ReflexOption { key: ReflexKey; name: string; cost: number }
export interface ReflexUnit {
  id: string;
  name: string;
  profile: UnitProfile;
  side?: CombatSide;
  protects: CombatSide[];
  hp: number;
  remaining: number;
  spent: number;
}
export type ChooseReflex = (unit: ReflexUnit, options: ReflexOption[], reason: string) => Promise<string | null>;

const COSTS: Record<ReflexKey, number> = {
  'beastly-ward': 1, guardian: 1, pavise: 2, aegis: 2, counter: 2, countermagic: 2, miracle: 4
};

function options(unit: ReflexUnit, keys: ReflexKey[], used: Set<string>): ReflexOption[] {
  if (unit.hp <= 0 && !unit.profile.deferredKO || combatArtsDisabled(unit.profile)) return [];
  return unit.profile.skillList.flatMap(skill => {
    const key = keys.find(key => key === skill.key);
    if (key === 'miracle' && unit.hp <= 0) return [];
    if (skill.type !== 'reflex' || !skill.tags.includes('combatArt') || !key
      || used.has(skill.key)) return [];
    const cost = combatArtCost(unit.profile, COSTS[key]);
    return cost <= unit.remaining ? [{ key, name: skill.name, cost }] : [];
  });
}

/** Reactions affect one incoming strike, never the rest of the exchange. */
export async function reactToStrike(
  window: ReactionWindow, forecast: CombatForecast, units: ReflexUnit[], choose: ChooseReflex
): Promise<ReactionOutcome | undefined> {
  if (window.stage !== 'before' && window.stage !== 'hit'
    || combatArtsDisabled(...units.filter(unit => unit.side).map(unit => unit.profile))) return;
  for (const unit of units) if (unit.side) unit.hp = window.hp[unit.side];
  const target = units.find(unit => unit.side === window.target);
  if (!target || target.hp <= 0 && !target.profile.deferredKO) return;
  const notes: string[] = [];
  const outcome: ReactionOutcome = { notes, chargeSpent: 0 };
  const activate = async (unit: ReflexUnit, keys: ReflexKey[], reason: string, apply: (key: ReflexKey) => void): Promise<void> => {
    const used = new Set<string>();
    while (true) {
      const available = options(unit, keys, used);
      if (!available.length) return;
      const choice = await choose(unit, available, reason);
      if (!choice) return;
      const selected = options(unit, keys, used).find(option => option.key === choice);
      if (!selected) throw new Error('That Reflex is no longer available or affordable.');
      used.add(choice);
      unit.remaining -= selected.cost;
      unit.spent += selected.cost;
      if (unit.side === window.target) outcome.chargeSpent = (outcome.chargeSpent ?? 0) + selected.cost;
      notes.push(`${unit.name}: ${selected.name} (${selected.cost} Charge)`);
      apply(selected.key);
    }
  };
  if (window.stage === 'before') {
    const keys: ReflexKey[] = forecast.distance === 1 ? ['pavise', 'counter']
      : forecast.distance >= 2 ? ['aegis', 'countermagic'] : [];
    await activate(target, keys, 'Before the incoming accuracy roll.', key => {
      if (key === 'pavise' || key === 'aegis') outcome.halve = true;
      else outcome.reflect = true;
    });
    return outcome;
  }
  let damage = window.damage;
  if (damage <= 0) return;
  const protectors = units.filter(unit => !unit.side && unit.protects.includes(window.target) && unit.hp > 0);
  for (const unit of protectors) {
    if (damage <= 0) break;
    await activate(unit, ['beastly-ward'], `${target.name} was hit for ${damage} damage.`, () => { damage = Math.floor(damage / 2); });
  }
  let recipient = target;
  for (const unit of protectors) {
    if (damage <= 0) break;
    await activate(unit, ['guardian'], `${target.name} would take ${damage} damage, after their defenses.`, () => { recipient = unit; });
    if (recipient !== target) break;
  }
  if (damage >= recipient.hp && damage > 0) {
    await activate(recipient, ['miracle'], `${damage} damage would defeat ${recipient.name} (${recipient.hp} HP).`,
      () => { damage = Math.max(0, recipient.hp - 1); });
  }
  outcome.damage = recipient === target ? damage : 0;
  outcome.damageTaken = Math.min(recipient.hp, damage);
  if (recipient !== target) {
    outcome.redirected = true;
    recipient.hp = Math.max(0, recipient.hp - damage);
    notes.push(`${recipient.name} takes ${damage} damage instead (${recipient.hp} HP remaining)`);
  }
  return outcome;
}
