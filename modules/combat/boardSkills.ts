import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { tokenDocumentDistance } from './apply.ts';
import { unitPhase } from './phaseState.ts';
import { alliedTypes } from './skillLifecycle.ts';
import { isCarried } from './rescueState.ts';
import { isLivingProfile, peacebringerPenalty } from '../personalSkills.ts';
import { divisionHealingBlocked } from './bosses.ts';
import type { BoardSkillBenefits, CombatContext, StatKey, UnitProfile } from '../../types/hol.ts';

function allied(source: TokenDocument, target: TokenDocument): boolean | null {
  const first = unitPhase(game.combat, source), second = unitPhase(game.combat, target);
  if (first || second) return first && second ? alliedTypes(first.slice(6), second.slice(6)) : null;
  if (!source.disposition || !target.disposition) return null;
  return source.disposition === target.disposition;
}

function history(scene: Scene): Record<string, string[]> {
  const value = scene.flags?.[SYSTEM_ID]?.combatHistory;
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) {
    throw new Error('Invalid combat history. The GM must reset the map before continuing.');
  }
  return value as Record<string, string[]>;
}

/** Query live documents, not just visible placeables; hidden units still have mechanical effects. */
export function boardSkillBenefits(token: TokenDocument, foe?: TokenDocument, combat = true): BoardSkillBenefits | undefined {
  const scene = token.parent;
  if (!scene?.tokens || token.actor?.type !== 'unit') return undefined;
  const units = Array.from(scene.tokens).flatMap(source => {
    if (source.actor?.type !== 'unit' || isCarried(source)) return [];
    const profile = buildUnitProfile(source.actor, { weaponTags });
    return isLivingProfile(profile) ? [{ source, profile, distance: tokenDocumentDistance(token, source) }] : [];
  });
  const result: BoardSkillBenefits = { stats: {}, hit: 0, avoid: 0, active: [], magicSealed: false,
    rematch: !!foe && !!history(scene)[token.id]?.includes(foe.id),
    alliesWithin: range => units.filter(({ source, distance }) =>
      source.id !== token.id && distance <= range && allied(token, source)).length };
  const applied = new Set<string>();
  const peacebringer = combat ? peacebringerPenalty(units.map(({ source, profile, distance }) =>
    ({ self: source.id === token.id, distance, skills: profile.skills }))) : 0;
  if (peacebringer) {
    result.damageDealt = peacebringer;
    result.active.push('Peacebringer');
  }
  for (const { source, profile, distance } of units) {
    for (const skill of profile.skillList) {
      if (skill.type !== 'passive') continue;
      const aura = skill.tags.find(tag => tag.startsWith('aura:'));
      if (!aura) continue;
      const enemy = aura === 'aura:adjacentEnemies';
      const radius = aura === 'aura:adjacent' || enemy ? 1 : Number(/^aura:radius:(\d+)$/.exec(aura)?.[1]);
      const disable = skill.tags.find(tag => tag.startsWith('disable:weaponGroup:'));
      if (disable && distance <= radius && disable.slice('disable:weaponGroup:'.length).split('|')
        .includes(token.actor?.items.get(token.actor.system.inventory?.equipped)?.system.weaponGroup)) {
        result.magicSealed = true;
        if (!result.active.includes(skill.name)) result.active.push(skill.name);
      }
      if (source.id === token.id || applied.has(skill.key)) continue;
      if (!Number.isFinite(radius) || distance < 1 || distance > radius
        || (enemy ? !combat || allied(token, source) !== false : !allied(token, source))) continue;
      let granted = false;
      for (const tag of skill.tags) {
        const grant = /^grant:(atk|spd|dex|def|res|luck|hp|hit|avoid):([+-]?\d+)$/.exec(tag);
        if (!grant) continue;
        const amount = Number(grant[2]);
        if (grant[1] === 'hit') result.hit += amount;
        else if (grant[1] === 'avoid') result.avoid += amount;
        else {
          const key = grant[1] as StatKey;
          result.stats[key] = (result.stats[key] ?? 0) + amount;
        }
        granted = true;
      }
      if (granted) { applied.add(skill.key); result.active.push(skill.name); }
    }
  }
  if (units.find(unit => unit.source.id === token.id)?.profile.status.keys.includes('shocked')) result.avoid = 0;
  return result;
}

export function applyBoardBenefits(profile: UnitProfile, benefits?: BoardSkillBenefits): UnitProfile {
  if (!benefits) return profile;
  const totals = { ...profile.totals };
  for (const key of Object.keys(benefits.stats) as StatKey[]) totals[key] += benefits.stats[key] ?? 0;
  const power = profile.derived.power + (benefits.stats.atk ?? 0);
  const shocked = profile.status.keys?.includes('shocked');
  return { ...profile, totals, derived: { ...profile.derived, power, tri: Math.floor(power / 5),
    hit: profile.derived.hit + benefits.hit, avoid: shocked ? 0 : profile.derived.avoid + benefits.avoid,
    critAvoid: shocked ? 15 : profile.derived.critAvoid + benefits.avoid } };
}

export function boardCombatContext(attacker: TokenDocument, defender: TokenDocument): CombatContext {
  return { attackerBoard: boardSkillBenefits(attacker, defender), defenderBoard: boardSkillBenefits(defender, attacker),
    attackerHealingBlocked: !!attacker.actor && divisionHealingBlocked(attacker.actor),
    defenderHealingBlocked: !!defender.actor && divisionHealingBlocked(defender.actor) };
}

export async function recordCombatHistory(attacker: TokenDocument, defender: TokenDocument): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM may record combat history.');
  const scene = attacker.parent;
  if (!scene?.tokens || scene.id !== defender.parent?.id || defender.actor?.type !== 'unit') return;
  const previous = history(scene);
  await scene.setFlag(SYSTEM_ID, 'combatHistory', { ...previous,
    [attacker.id]: [...new Set([...(previous[attacker.id] ?? []), defender.id])],
    [defender.id]: [...new Set([...(previous[defender.id] ?? []), attacker.id])] });
}

export function boardSkillSnapshot(token: TokenDocument): string {
  const scene = token.parent;
  if (!scene?.tokens) return '';
  return JSON.stringify({ history: scene.flags?.[SYSTEM_ID]?.combatHistory,
    phases: game.combat?.flags?.[SYSTEM_ID]?.phases,
    tokens: Array.from(scene.tokens).map(source => ({ id: source.id, x: source.x, y: source.y,
      width: source.width, height: source.height, disposition: source.disposition, flags: source.flags,
      actor: source.actor?.uuid, system: source.actor?.system, actorFlags: source.actor?.flags, effects: source.actor?.effects })),
    tiles: Array.from(scene.tiles ?? []).map(tile => ({ id: tile.id, x: tile.x, y: tile.y, width: tile.width,
      height: tile.height, flags: tile.flags, hidden: tile.hidden })) });
}
