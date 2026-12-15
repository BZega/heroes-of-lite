import type { CombatStrategy, StrategyParameters, UnitProfile } from '../../types/hol.ts';
import { combatArtCost, combatArtsDisabled } from './techniques.ts';

export type { CombatStrategy };

const COSTS: Record<CombatStrategy, number> = { gamble: 1, 'deep-bite': 2,
  bane: 1, 'curved-shot': 1, subdue: 3, 'triangle-attack': 0, galeforce: 4, 'fire-emblem': 4, pickpocket: 3,
  'hit-and-run': 0, lunge: 0, 'knock-back': 0, 'drag-back': 0 };

export function strategyCost(profile: UnitProfile, key: CombatStrategy, parameters: StrategyParameters = {}): number {
  if (key === 'bane') return 1 + (parameters.bane ?? 1);
  if (key === 'curved-shot') return (1 + (parameters.curvedShot?.boost ?? 1)) * (parameters.curvedShot?.attacks ?? 1);
  return combatArtCost(profile, COSTS[key]);
}

export function readStrategyParameters(value: unknown): StrategyParameters {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Strategy options.');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => key !== 'bane' && key !== 'curvedShot')) throw new Error('Invalid Strategy options.');
  const result: StrategyParameters = {};
  if (data.bane !== undefined) {
    if (!Number.isInteger(data.bane) || Number(data.bane) < 1 || Number(data.bane) > 5) throw new Error('Bane requires X from 1 to 5.');
    result.bane = Number(data.bane);
  }
  if (data.curvedShot !== undefined) {
    if (!data.curvedShot || typeof data.curvedShot !== 'object') throw new Error('Invalid Curved Shot options.');
    const curved = data.curvedShot as Record<string, unknown>;
    if (!Number.isInteger(curved.boost) || Number(curved.boost) < 1 || Number(curved.boost) > 5
      || !Number.isInteger(curved.attacks) || Number(curved.attacks) < 1 || Number(curved.attacks) > 4) {
      throw new Error('Curved Shot requires X from 1 to 5 and 1 to 4 prepaid strikes.');
    }
    result.curvedShot = { boost: Number(curved.boost), attacks: Number(curved.attacks) };
  }
  return result;
}

export function availableCombatStrategies(profile: UnitProfile, foe?: UnitProfile): { key: CombatStrategy; name: string; cost: number }[] {
  if (combatArtsDisabled(profile, foe)) return [];
  return (Object.keys(COSTS) as CombatStrategy[]).flatMap(key => {
    if (key === 'bane' && profile.equipped?.group !== 'dagger'
      || key === 'curved-shot' && profile.equipped?.group !== 'bow') return [];
    const skill = profile.skillList.find(item => item.key === key && item.type === 'strategy'
      && (COSTS[key] === 0 || item.tags.includes('combatArt')));
    return skill ? [{ key, name: skill.name, cost: strategyCost(profile, key) }] : [];
  });
}

/** Revalidate selected strategies and their total cost on the active GM. */
export function validateCombatStrategies(profile: UnitProfile, choices: string[], foe?: UnitProfile, options: StrategyParameters = {}): {
  strategies: CombatStrategy[]; cost: number;
} {
  if (new Set(choices).size !== choices.length) throw new Error('A Strategy cannot be selected more than once.');
  const parameters = readStrategyParameters(options);
  if (parameters.bane !== undefined && !choices.includes('bane')
    || parameters.curvedShot !== undefined && !choices.includes('curved-shot')) throw new Error('Options require their selected Strategy.');
  const available = availableCombatStrategies(profile, foe);
  const selected = choices.map(key => {
    const skill = available.find(item => item.key === key);
    if (!skill) throw new Error('A selected Strategy is unavailable or not automated.');
    return skill;
  });
  const cost = selected.reduce((total, skill) => total + strategyCost(profile, skill.key, parameters), 0);
  if (profile.derived.charge < cost) throw new Error('Not enough Charge for the selected Strategies.');
  return { strategies: selected.map(skill => skill.key), cost };
}
