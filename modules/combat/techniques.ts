import type { CombatForecast, CombatSide, CombatTechnique, StrikeTechniqueSelection, TechniqueOption, UnitProfile } from '../../types/hol.ts';

const COSTS: Record<CombatTechnique, number> = {
  'sorcery-blade': 2, 'cease-conflict': 2,
  knightkneeler: 3, helmsplitter: 3, grounder: 3, 'bane-of-monsters': 3,
  astra: 3, sol: 3, luna: 3, 'dragon-fang': 3, 'finesse-blade': 3,
  ignis: 3, glacies: 3, vengeance: 3, eclipse: 4, aether: 4
};

export function isCombatTechnique(key: string): key is CombatTechnique {
  return Object.hasOwn(COSTS, key);
}

export function combatArtCost(profile: UnitProfile, base: number): number {
  return base >= 3 && profile.skillList.some(skill => skill.type === 'passive' && skill.key === 'quickened-pulse')
    ? base - 1 : base;
}

export function techniqueCost(profile: UnitProfile, key: CombatTechnique): number {
  return combatArtCost(profile, COSTS[key]);
}

export function combatArtsDisabled(...units: (UnitProfile | undefined)[]): boolean {
  return units.some(unit => unit?.skillList.some(skill => skill.type === 'passive'
    && (skill.key === 'parity' || skill.key === 'nihil')));
}

export function availableCombatTechniques(profile: UnitProfile, foe: UnitProfile): TechniqueOption[] {
  if (combatArtsDisabled(profile, foe)) return [];
  return profile.skillList.flatMap(skill => skill.type === 'technique' && isCombatTechnique(skill.key)
    && skill.tags.includes('combatArt') && (skill.key !== 'cease-conflict' || foe.level <= profile.level)
    ? [{ key: skill.key, name: skill.name, cost: techniqueCost(profile, skill.key) }] : []);
}

export function techniqueReservations(
  attacker: UnitProfile, defender: UnitProfile, selections: StrikeTechniqueSelection[], strategyCost = 0
): Record<CombatSide, number> {
  const reserved = { attacker: strategyCost, defender: 0 };
  for (const selection of selections) {
    const profile = selection.side === 'attacker' ? attacker : defender;
    reserved[selection.side] += selection.skills.reduce((sum, key) => sum + techniqueCost(profile, key), 0);
  }
  return reserved;
}

export function validateTechniqueSelections(
  attacker: UnitProfile, defender: UnitProfile, forecast: CombatForecast,
  selections: StrikeTechniqueSelection[], strategyCost = 0
): Record<CombatSide, number> {
  const seen = new Set<string>();
  for (const selection of selections) {
    const id = `${selection.side}:${selection.strike}`;
    if (!['attacker', 'defender'].includes(selection.side) || !Number.isInteger(selection.strike)
      || selection.strike < 0 || selection.strike >= forecast[selection.side].attackCount || seen.has(id)) {
      throw new Error('The strike order changed or a strike was selected twice. Review the Technique selections.');
    }
    seen.add(id);
    if (!selection.skills.length || new Set(selection.skills).size !== selection.skills.length) {
      throw new Error('Choose different Techniques when stacking Combat Arts on one strike.');
    }
    if (selection.skills.includes('cease-conflict') && selection.skills.length > 1) {
      throw new Error('Cease Conflict immediately ends combat; select it without other Techniques on that strike.');
    }
    const profile = selection.side === 'attacker' ? attacker : defender;
    const foe = selection.side === 'attacker' ? defender : attacker;
    const options = availableCombatTechniques(profile, foe);
    if (selection.skills.some(key => !options.some(option => option.key === key))) {
      throw new Error('A selected Technique is not equipped, is unavailable, or is prevented by Nihil.');
    }
  }
  const reserved = techniqueReservations(attacker, defender, selections, strategyCost);
  if (reserved.attacker > attacker.derived.charge || reserved.defender > defender.derived.charge) {
    throw new Error('Not enough Charge for the selected Combat Arts. Release a reservation or choose another Technique.');
  }
  return reserved;
}
