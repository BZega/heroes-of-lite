import type { CombatStrategy, UnitProfile } from '../../types/hol.ts';
import { combatArtCost } from './techniques.ts';

export type { CombatStrategy };

const COSTS: Record<CombatStrategy, number> = { gamble: 1, 'deep-bite': 2,
  'hit-and-run': 0, lunge: 0, 'knock-back': 0, 'drag-back': 0 };

export function availableCombatStrategies(profile: UnitProfile, foe?: UnitProfile): { key: CombatStrategy; name: string; cost: number }[] {
  if ([profile, foe].some(unit => unit?.skillList.some(skill => skill.type === 'passive' && skill.key === 'nihil'))) return [];
  return (Object.keys(COSTS) as CombatStrategy[]).flatMap(key => {
    const skill = profile.skillList.find(item => item.key === key && item.type === 'strategy'
      && (COSTS[key] === 0 || item.tags.includes('combatArt')));
    return skill ? [{ key, name: skill.name, cost: combatArtCost(profile, COSTS[key]) }] : [];
  });
}

/** Revalidate selected strategies and their total cost on the active GM. */
export function validateCombatStrategies(profile: UnitProfile, choices: string[], foe?: UnitProfile): {
  strategies: CombatStrategy[]; cost: number;
} {
  if (new Set(choices).size !== choices.length) throw new Error('A Strategy cannot be selected more than once.');
  const available = availableCombatStrategies(profile, foe);
  const selected = choices.map(key => {
    const skill = available.find(item => item.key === key);
    if (!skill) throw new Error('A selected Strategy is unavailable or not automated.');
    return skill;
  });
  const cost = selected.reduce((total, skill) => total + skill.cost, 0);
  if (profile.derived.charge < cost) throw new Error('Not enough Charge for the selected Strategies.');
  return { strategies: selected.map(skill => skill.key), cost };
}
