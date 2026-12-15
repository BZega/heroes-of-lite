import { WEAPON_GROUP_LABELS } from '../constants.ts';
import { isPersonalSkill, parseAlternatives, readSkillFields, slugForSkill, WEAPON_GROUP_MAP, type SkillCandidate } from '../skills.ts';

const title = (value: string): string => (WEAPON_GROUP_LABELS[value]
  ?? value.replace(/^gm\./, '').replace(/[-_]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b[a-z]/g, letter => letter.toUpperCase()));

const clauseLabel = ({ kind, value }: { kind: string; value: string }): string => {
  switch (kind) {
    case 'level': return `Level ${value} or higher`;
    case 'weapon': return `${title(value)} proficiency`;
    case 'movement': return `${title(value)} movement`;
    case 'skill': return `${title(value)} learned`;
    case 'trait': return `${title(value)} trait`;
    case 'exclusive': return `Cannot also have ${title(value)}`;
    case 'requires': return value === 'combatArt' ? 'At least one Combat Art learned' : `Requires ${title(value)}`;
    case 'gmOnly': return 'GM only';
    case 'gmApproval': return value === 'personal' ? 'GM-approved personal skill' : 'GM approval';
    default: return `Custom requirement: ${kind}${value ? ` (${value})` : ''}`;
  }
};

export function readablePrerequisites(system: Record<string, any>, skill: SkillCandidate = {}): string[] {
  const { prerequisite, typeGroup } = readSkillFields(system);
  const requirements = prerequisite.map(entry => parseAlternatives(entry).map(clauseLabel).join(' OR '));
  const clauses = prerequisite.flatMap(parseAlternatives);
  if (['infantry', 'cavalry', 'flier', 'armor'].includes(typeGroup) && !clauses.some(clause => clause.kind === 'movement')) {
    requirements.unshift(`${title(typeGroup)} movement`);
  }
  const weapons = WEAPON_GROUP_MAP[typeGroup];
  if (weapons && !clauses.some(clause => clause.kind === 'weapon')) {
    requirements.unshift(`${weapons.map(value => title(value)).join(' / ')} proficiency`);
  }
  const hasFiendAccess = prerequisite.some(entry => parseAlternatives(entry).every(clause =>
    clause.kind === 'skill' && clause.value === 'monstrous' || clause.kind === 'weapon' && clause.value === 'curse'
    || clause.kind === 'trait' && clause.value.toLowerCase().includes('fiend')));
  if (typeGroup === 'fiend' && slugForSkill(skill) !== 'monstrous' && !hasFiendAccess) {
    requirements.unshift('Fiendish trait, Monstrous skill, or Curse proficiency');
  }
  if (isPersonalSkill({ ...skill, system }) && !clauses.some(clause => clause.kind === 'gmApproval' && clause.value === 'personal')) {
    requirements.unshift('GM-approved personal skill');
  }
  return requirements;
}

const BONUS_LABELS: Record<string, string> = {
  hp: 'HP', atk: 'Attack', spd: 'Speed', dex: 'Dexterity', def: 'Defense', res: 'Resistance',
  luck: 'Luck', might: 'Weapon Might', hit: 'Hit', avoid: 'Avoid', crit: 'Critical',
  critAvoid: 'Critical Avoid', minRange: 'Minimum range', maxRange: 'Maximum range', mov: 'Movement', movement: 'Movement'
};

export function readableBonuses(bonuses: Record<string, unknown> = {}): { label: string; value: string }[] {
  return Object.entries(bonuses).flatMap(([key, raw]) => {
    const value = Number(raw);
    return Number.isFinite(value) && value !== 0
      ? [{ label: BONUS_LABELS[key] ?? title(key), value: `${value > 0 ? '+' : ''}${value}` }] : [];
  });
}

const TIMING: Record<string, string> = {
  action: 'Use as a whole action.',
  passive: 'Applies while its written conditions are met.',
  strategy: 'Declare before initiating combat. Movement Strategies resolve after combat.',
  technique: 'Declare before the accuracy roll for an individual strike.',
  reflex: 'Declare before an opponent strikes, subject to the written effect.'
};

/** Presentation only: learning checks continue to use the canonical prerequisite parser. */
export function itemPresentation(type: string, system: Record<string, any>, skill?: SkillCandidate): Record<string, unknown> {
  const price = system.costG == null ? 'Not priced in the rules' : `${system.costG} Gold`;
  const requirements = type === 'skill' ? readablePrerequisites(system, skill) : [];
  const groups = (system.appliesToWeaponGroups ?? []) as string[];
  const facts = type === 'skill' ? [
    { label: 'Skill type', value: title(system.type ?? 'passive') },
    { label: 'Charge cost', value: `${Number(system.requiredCharge) || 0}${system.tags?.includes('variable:X') ? ' + X' : ''}` },
    { label: 'Access group', value: system.typeGroup === 'all-access' ? 'All units' : title(system.typeGroup || 'all-access') }
  ] : type === 'refine' ? [
    { label: 'Attribute category', value: title(system.category ?? 'basic') }, { label: 'Price', value: price }
  ] : type === 'consumable' ? [
    { label: 'Target / range', value: system.range === '1' ? 'Adjacent unit (1 space)' : system.range || 'See effect' },
    { label: 'Remaining uses', value: system.uses === 0 ? 'Spent (0)' : String(system.uses ?? 1) },
    { label: 'Price', value: price }
  ] : [
    { label: 'Weapon proficiency', value: title(system.weaponGroup || 'Unspecified') },
    { label: 'Damage type', value: title(system.damageType || 'physical') },
    { label: 'Might', value: String(system.might ?? 0) },
    { label: 'Range', value: `${system.range?.min ?? 1}-${system.range?.max ?? 1} spaces` },
    { label: 'Price', value: price }
  ];
  return {
    itemFacts: facts, requirements, skillTiming: TIMING[system.type],
    hasLevelRequirement: type === 'skill' && readSkillFields(system).prerequisite.some(entry =>
      parseAlternatives(entry).some(clause => clause.kind === 'level')),
    compatibleGroups: groups.map(group => WEAPON_GROUP_LABELS[group] ?? title(group)),
    bonusRows: readableBonuses(type === 'consumable' ? system.temporaryStatBonuses : system.statBonuses)
  };
}
