import { SYSTEM_ID } from '../constants.ts';
import { applyPhaseSkillBuff } from '../effects/buffs.ts';
import { clearStatusesOnKO } from '../effects/statuses.ts';
import { weaponTags } from '../refineIndex.ts';
import { buildUnitProfile } from '../rules.ts';
import { tokenDistance, tokenDocumentDistance } from './apply.ts';
import { alliedTypes } from './skillLifecycle.ts';
import { phaseState, unitPhase } from './phaseState.ts';
import type { BonusMap } from '../effects/buffs.ts';
import { isCarried } from './rescueState.ts';
import { ACTION_MOVEMENTS, applySkillMovement, planActionMovement } from './skillMovement.ts';
import type { SkillMovementPlan } from './skillMovement.ts';
import { combatArtCost } from './techniques.ts';
import { refreshableUnit, refreshUnit } from './actionState.ts';
import { applyPerformance } from './performance.ts';
import { readPerformStats } from '../perform.ts';
import { applyFancyFootwork, isLivingProfile } from '../personalSkills.ts';
import { canRecoverHP } from './bosses.ts';

const RALLIES: Record<string, BonusMap> = {
  'rally-offenses': { atk: 3, hit: 1 },
  'rally-reflexes': { spd: 3, avoid: 1 },
  'rally-defenses': { def: 2, res: 2 },
  'rally-movement': { mov: 1 }
};

export function skillKey(item: Item): string {
  return String(item.flags?.[SYSTEM_ID]?.['skillKey'] ?? item.flags?.[SYSTEM_ID]?.['sourceId']
    ?? item.name.toLowerCase().replace(/\s+/g, '-')).replace(/^skill\./, '');
}

export function actionSkillCharge(actor: Actor, skill: Item): number {
  const key = skillKey(skill);
  const base = key === 'bliss' ? 1 : key === 'alert-stance' ? 3
    : key === 'dark-spikes' || key === 'gm.upheaval' ? 4 : 0;
  const profile = buildUnitProfile(actor, { weaponTags });
  return combatArtCost(profile, base);
}

export function supportedActionSkills(actor: Actor): { id: string; name: string; rally: boolean; target: boolean; cost: number }[] {
  return (Array.isArray(actor.system.skills) ? actor.system.skills : [])
    .map((id: string) => actor.items.get(id))
    .filter((item: Item | undefined): item is Item => !!item && item.type === 'skill' && item.system.type === 'action')
    .filter((item: Item) => Object.hasOwn(RALLIES, skillKey(item))
      || ['perform', 'bliss', 'alert-stance', 'dark-spikes', 'gm.upheaval', 'gm.self-destruct', ...ACTION_MOVEMENTS].includes(skillKey(item)))
    .map((item: Item) => ({
      id: item.id, name: item.name, rally: Object.hasOwn(RALLIES, skillKey(item)),
      target: Object.hasOwn(RALLIES, skillKey(item)) || ['perform', 'bliss'].includes(skillKey(item)) || ACTION_MOVEMENTS.some(key => key === skillKey(item)),
      cost: actionSkillCharge(actor, item)
    }));
}

export interface ActionSkillPlan {
  actor: Actor;
  target: Actor;
  skills: Item[];
  charge: number;
  encounterId: string;
  phaseOwner: string;
  damageTargets: Actor[];
  sourceToken: TokenDocument;
  targetToken?: TokenDocument;
  selfDestructDamage: number;
  movement?: SkillMovementPlan;
}

/** Validate every choice against the active GM's current documents before spending. */
export function validateActionSkills(token: Token, target: Token | null, ids: string[], requester: GameUser): ActionSkillPlan {
  const actor = token.actor;
  const combat = game.combat;
  const phase = phaseState(combat);
  if (!actor || !combat || !phase || phase.index < 0) throw new Error('Start configured encounter phases before using action skills.');
  if (!ids.length || ids.length > 4 || new Set(ids).size !== ids.length) throw new Error('Select valid action skills.');
  const available = new Set(supportedActionSkills(actor).map(skill => skill.id));
  if (ids.some(id => !available.has(id))) throw new Error('That action skill is not equipped or is not automated.');
  const skills = ids.map(id => actor.items.get(id)!);
  const keys = skills.map(skillKey);
  if (new Set(keys).size !== keys.length) throw new Error('A Rally skill cannot be selected more than once.');
  if (skills.length > 1 && keys.some(key => !Object.hasOwn(RALLIES, key))) {
    throw new Error('Only Rally skills may be combined in one action.');
  }

  const key = keys[0]!;
  if ((key === 'gm.upheaval' || key === 'gm.self-destruct') && !requester.isGM) {
    throw new Error('This is a GM-only skill.');
  }
  const movement = ACTION_MOVEMENTS.some(value => value === key);
  const needsTarget = Object.hasOwn(RALLIES, key) || key === 'bliss' || key === 'perform' || movement;
  let targetActor = actor;
  if (needsTarget) {
    if (!target?.actor || target.actor.type !== 'unit' || target.actor.uuid === actor.uuid) {
      throw new Error('Target a different adjacent ally.');
    }
    if (isCarried(target.document)) throw new Error('A carried unit is not on the battlefield.');
    if (!requester.isGM && !Array.from(requester.targets).some(entry => entry.id === target.id)) {
      throw new Error('Target the ally before using the action skill.');
    }
    const sourcePhase = unitPhase(combat, token.document);
    const targetPhase = unitPhase(combat, target.document);
    if (!sourcePhase || !targetPhase || !alliedTypes(sourcePhase.slice(6), targetPhase.slice(6))) {
      throw new Error('The target must be an allied encounter unit.');
    }
    if (tokenDistance(token, target) !== 1) throw new Error('The ally must be adjacent.');
    if (!isLivingProfile(buildUnitProfile(target.actor, { weaponTags }))) throw new Error('The ally is defeated.');
    targetActor = target.actor;
    if (key === 'perform') {
      readPerformStats(actor.flags?.[SYSTEM_ID]?.performStats);
      if (buildUnitProfile(targetActor, { weaponTags }).skills.has('perform')) throw new Error('Perform cannot refresh another performer.');
      refreshableUnit(target.document);
    }
  } else if (target) {
    throw new Error('This skill does not use a targeted unit.');
  }

  const damageTargets: Actor[] = [];
  if (key === 'dark-spikes' || key === 'gm.upheaval' || key === 'gm.self-destruct') {
    const scene = token.document.parent;
    if (!scene) throw new Error('The acting unit must be on a scene.');
    const sourcePhase = unitPhase(combat, token.document);
    if (!sourcePhase) throw new Error('The acting unit must be in this encounter.');
    const seen = new Set<string>(key === 'gm.self-destruct' ? [actor.uuid] : []);
    for (const document of scene.tokens) {
      if (document.actor?.type !== 'unit' || isCarried(document)) continue;
      if (document.uuid === token.document.uuid) continue;
      if (key !== 'gm.self-destruct') {
        const targetPhase = unitPhase(combat, document);
        if (!targetPhase) throw new Error('Assign every unit on the scene to an encounter phase before using this skill.');
        if (alliedTypes(sourcePhase.slice(6), targetPhase.slice(6))) continue;
      }
      if (key !== 'gm.upheaval' && tokenDocumentDistance(token.document, document) > 2) continue;
      if (seen.has(document.actor.uuid)) throw new Error('Multiple linked tokens make area damage ambiguous.');
      seen.add(document.actor.uuid);
      if (isLivingProfile(buildUnitProfile(document.actor, { weaponTags }))) damageTargets.push(document.actor);
    }
  }

  const profile = buildUnitProfile(actor, { weaponTags });
  const charge = actionSkillCharge(actor, skills[0]!);
  if (profile.derived.charge < charge) throw new Error('Not enough Charge to use this skill.');
  return { actor, target: targetActor, skills, charge, damageTargets,
    ...(movement ? { movement: planActionMovement(token.document, target!.document, key) } : {}),
    sourceToken: token.document, selfDestructDamage: Math.max(0, profile.totals.atk),
    ...(needsTarget ? { targetToken: target!.document } : {}),
    encounterId: combat.id, phaseOwner: phase.types[phase.index]! };
}

export async function applyActionSkills(plan: ActionSkillPlan): Promise<void> {
  const { actor, target, skills, charge, damageTargets, sourceToken, selfDestructDamage, encounterId, phaseOwner } = plan;
  const key = skillKey(skills[0]!);
  if (key === 'perform') {
    await refreshUnit(plan.targetToken!);
    await applyPerformance(actor, target, encounterId, phaseOwner);
  } else if (plan.movement) {
    await applySkillMovement(sourceToken, plan.movement);
  } else if (key === 'bliss') {
    const transferred = Number(actor.system.charge) - charge;
    await target.update({ 'system.charge': Number(target.system.charge) + transferred });
    await actor.update({ 'system.charge': 0 });
  } else if (key === 'dark-spikes' || key === 'gm.upheaval' || key === 'gm.self-destruct') {
    const damage = key === 'dark-spikes' ? 10 : key === 'gm.upheaval' ? 5 : selfDestructDamage;
    for (const victim of damageTargets) {
      const hp = Math.max(0, buildUnitProfile(victim, { weaponTags }).currentHP - damage);
      await victim.update({ 'system.resources.hp.value': hp });
      if (hp === 0) await clearStatusesOnKO(victim);
    }
    if (charge) await actor.update({ 'system.charge': Number(actor.system.charge) - charge });
  } else {
    for (const skill of skills) {
      const bonuses = skillKey(skill) === 'alert-stance' ? { avoid: 5 } : RALLIES[skillKey(skill)]!;
      await applyPhaseSkillBuff(target, actor, skill, bonuses, encounterId, phaseOwner);
    }
    if (charge) await actor.update({ 'system.charge': Number(actor.system.charge) - charge });
  }
  if (key === 'perform' || Object.hasOwn(RALLIES, key)) {
    const profile = buildUnitProfile(actor, { weaponTags });
    const pitch = profile.skills.has('perfect-pitch');
    const fancy = profile.skills.has('fancy-footwork')
      ? actor.items.find(item => item.type === 'skill' && skillKey(item) === 'fancy-footwork') : undefined;
    const seen = new Set([actor.uuid]);
    for (const token of sourceToken.parent?.tokens ?? []) {
      const ally = token.actor;
      if (!ally || ally.type !== 'unit' || seen.has(ally.uuid) || isCarried(token)) continue;
      const phase = unitPhase(game.combat, token);
      if (!phase || !alliedTypes(phaseOwner, phase.slice(6))) continue;
      const distance = tokenDocumentDistance(sourceToken, token);
      const allyProfile = buildUnitProfile(ally, { weaponTags });
      if (distance > 2 || !isLivingProfile(allyProfile)) continue;
      seen.add(ally.uuid);
      if (pitch && canRecoverHP(ally, allyProfile)) {
        await ally.update({ 'system.resources.hp.value': Math.min(allyProfile.totals.hp, allyProfile.currentHP + 5) });
      }
      if (fancy && distance === 1) await applyFancyFootwork(actor, ally, fancy, game.combat!, phaseOwner);
    }
  }
  const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const names = skills.map(skill => escape(skill.name)).join(', ');
  const subject = target === actor ? '' : ` on ${escape(target.name)}`;
  await ChatMessage.create({
    content: `<p><strong>${escape(actor.name)}</strong> used ${names}${subject}${charge ? ` (${charge} Charge)` : ''}.</p>`
  });
  if (key === 'gm.self-destruct') await sourceToken.delete();
}
