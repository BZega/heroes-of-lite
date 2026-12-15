import { SYSTEM_ID } from '../constants.ts';
import { applyStatus, cureStatuses } from '../effects/statuses.ts';
import { getRefine, weaponRefines, weaponTags } from '../refineIndex.ts';
import { buildUnitProfile } from '../rules.ts';
import { canEquipWeapon } from '../skills.ts';
import { rollDicePool, tokenDocumentDistance } from './apply.ts';
import { reviewDivineDice } from '../optionalRules.ts';
import { accuracyMode } from './engine.ts';
import { unitPhase } from './phaseState.ts';
import { alliedTypes } from './skillLifecycle.ts';
import type { UnitProfile } from '../../types/hol.ts';
import { isCarried } from './rescueState.ts';
import { rescueCombatContext } from './rescue.ts';

type StaffEffectKey = 'heal' | 'restore' | 'berserk' | 'broken' | 'shocked' | 'silenced';
interface StaffEffect {
  key: StaffEffectKey;
  name: string;
  range: number;
  hostile: boolean;
}

const DEBILITATING: { key: StaffEffectKey; name: string; tag: string }[] = [
  { key: 'berserk', name: 'Berserk', tag: 'status:berserk' },
  { key: 'broken', name: 'Break', tag: 'status:broken' },
  { key: 'shocked', name: 'Shock', tag: 'status:shocked' },
  { key: 'silenced', name: 'Silence', tag: 'status:silenced' }
];

export function staffEffects(weapon: Item): StaffEffect[] {
  if (weapon.system.weaponGroup !== 'staff') return [];
  const refines = weaponRefines(weapon);
  const physic = getRefine('refine.physic');
  const extended = !!physic && refines.includes(physic);
  const effects: StaffEffect[] = [{ key: 'heal', name: 'Heal', range: extended ? 7 : 1, hostile: false }];
  if (refines.some(refine => refine.tags.has('statusCure:all'))) {
    effects.push({ key: 'restore', name: 'Restore', range: extended ? 7 : 1, hostile: false });
  }
  for (const effect of DEBILITATING) {
    if (refines.some(refine => refine.tags.has(effect.tag) && refine.tags.has('target:enemy'))) {
      effects.push({ key: effect.key, name: effect.name, range: extended ? 7 : 2, hostile: true });
    }
  }
  return effects;
}

interface StaffPlan {
  token: Token;
  target: Token;
  profile: UnitProfile;
  targetProfile: UnitProfile;
  effect: StaffEffect;
}

export function validateStaffEffect(token: Token, target: Token, key: string, requester: GameUser): StaffPlan {
  if (isCarried(token.document) || isCarried(target.document)) throw new Error('A carried unit is not on the battlefield.');
  const actor = token.actor;
  const targetActor = target.actor;
  if (!actor || !targetActor || targetActor.type !== 'unit' || actor.uuid === targetActor.uuid) {
    throw new Error('Target a different unit.');
  }
  if (!requester.isGM && !Array.from(requester.targets).some(entry => entry.document.uuid === target.document.uuid)) {
    throw new Error('Target the unit before using a staff effect.');
  }
  const profile = buildUnitProfile(actor, { weaponTags });
  const targetProfile = buildUnitProfile(targetActor, { weaponTags });
  const weapon = profile.equipped && actor.items.get(profile.equipped.id);
  if (!weapon || weapon.system.weaponGroup !== 'staff' || !canEquipWeapon(actor, weapon)) {
    throw new Error('Equip a proficient staff first.');
  }
  if (profile.status.blocksMagic) throw new Error('Silenced units cannot use Staff Effects.');
  if (targetProfile.currentHP <= 0) throw new Error('The target is defeated.');
  const effect = staffEffects(weapon).find(entry => entry.key === key);
  if (!effect) throw new Error('That staff effect is not available or is not automated.');
  if (weaponRefines(weapon).some(refine =>
    refine.tags.has('damage:5') && (refine.tags.has('target:any') || refine.tags.has('target:self')))) {
    throw new Error('Harmful and Sacrificial staff effects require manual resolution.');
  }
  const distance = tokenDocumentDistance(token.document, target.document);
  if (distance < 1 || distance > effect.range) throw new Error(`${effect.name} requires range 1-${effect.range}.`);
  const sourcePhase = unitPhase(game.combat, token.document);
  const targetPhase = unitPhase(game.combat, target.document);
  let allied: boolean;
  if (sourcePhase || targetPhase) {
    if (!sourcePhase || !targetPhase) throw new Error('Both units must be assigned to encounter phases.');
    allied = alliedTypes(sourcePhase.slice(6), targetPhase.slice(6));
  } else {
    const source = token.document.disposition;
    const destination = target.document.disposition;
    if (!source || !destination) throw new Error('Set both units to friendly or hostile dispositions.');
    allied = source === destination;
  }
  if (effect.hostile === allied) throw new Error(effect.hostile ? 'Target an enemy.' : 'Target an ally.');
  return { token, target, profile, targetProfile, effect };
}

function escapeText(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

export async function applyStaffEffect(plan: StaffPlan): Promise<void> {
  const { token, target, profile, targetProfile, effect } = plan;
  const actor = token.actor!;
  const targetActor = target.actor!;
  let result: string;
  let roll: Roll | null = null;
  if (effect.key === 'heal') {
    const bonus = Array.from(profile.equipped!.tags).reduce((sum, tag) => {
      const match = /^healBonus:(\d+)$/.exec(tag);
      return sum + (match ? Number(match[1]) : 0);
    }, 0);
    const amount = Math.max(0, profile.derived.power + bonus);
    const hp = Math.min(targetProfile.totals.hp, targetProfile.currentHP + amount);
    const healed = hp - targetProfile.currentHP;
    await targetActor.update({ 'system.resources.hp.value': hp });
    if (profile.skills.has('live-to-serve')) {
      await actor.update({ 'system.resources.hp.value': Math.min(profile.totals.hp, profile.currentHP + healed) });
    }
    result = `restores ${healed} HP`;
  } else if (effect.key === 'restore') {
    const cured = await cureStatuses(targetActor);
    result = cured.length ? `cures ${cured.join(', ')}` : 'cures no statuses';
  } else {
    const rescue = rescueCombatContext(token.document, target.document);
    const mode = accuracyMode(profile.derived.hit, targetProfile.derived.avoid, {
      forceAdvantage: !!rescue.defenderRescuePenalty, forceDisadvantage: !!rescue.attackerRescuePenalty
    });
    const pool = await rollDicePool(mode === 'normal' ? 1 : 2);
    roll = pool.roll;
    let dice = [pool.next()];
    if (mode !== 'normal') dice.push(pool.next());
    while (true) {
      const replacement = await reviewDivineDice(dice, dice.map((_, index) => `${token.name}: staff accuracy die ${index + 1}`), 'Staff', !!token.document.hidden || !!target.document.hidden);
      if (!replacement) break;
      dice = replacement;
    }
    const value = mode === 'advantage' ? Math.max(...dice) : mode === 'disadvantage' ? Math.min(...dice) : dice[0]!;
    const hit = value + profile.derived.hit > targetProfile.derived.avoid;
    const applied = hit && await applyStatus(targetActor, effect.key, {
      source: actor, phaseOwner: unitPhase(game.combat, token.document) ?? token.document.disposition,
      profile: targetProfile
    });
    result = `rolls ${dice.join('/')} + ${profile.derived.hit} vs ${targetProfile.derived.avoid}: ${
      !hit ? 'miss' : applied ? 'hit' : 'hit; status already present or resisted'}`;
  }
  await actor.update({ 'system.charge': profile.derived.charge + 1 });
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ token: token.document }),
    content: `<p><strong>${escapeText(token.name)}</strong> uses ${escapeText(effect.name)} on <strong>${escapeText(target.name)}</strong>: ${escapeText(result)}.</p>`,
    rolls: roll ? [roll] : [],
    sound: roll ? CONFIG.sounds.dice : undefined,
    ...(token.document.hidden || target.document.hidden ? { whisper: [game.users.activeGM!.id] } : {}),
    flags: { [SYSTEM_ID]: { staffEffect: true } }
  });
}

/** Choose an available staff effect; ordinary staff combat remains a separate choice. */
export async function promptStaffEffect(token: Token, target: Token, allowCombat = false): Promise<boolean> {
  const actor = token.actor;
  const id = actor?.system.inventory?.equipped;
  const weapon = id ? actor?.items.get(id) : null;
  if (!weapon || weapon.system.weaponGroup !== 'staff') throw new Error('Equip a staff first.');
  const options = staffEffects(weapon).map(effect =>
    `<option value="${effect.key}">${effect.name} (range 1-${effect.range})</option>`).join('');
  const combat = allowCombat ? '<option value="combat">Initiate combat</option>' : '';
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Staff Effects' },
    content: `<p>Choose an effect for the targeted unit. Rescue and Warp require manual resolution.</p><select name="effect">${options}${combat}</select>`,
    ok: { label: 'Use', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('effect') as HTMLSelectElement).value }
  });
  if (choice === null || choice === undefined) return false;
  if (choice === 'combat' && allowCombat) return true;
  if (typeof choice !== 'string' || !staffEffects(weapon).some(effect => effect.key === choice)) {
    throw new Error('Select an available staff effect.');
  }
  const { requestStaffEffect } = await import('./authority.ts');
  await requestStaffEffect(token, target, choice);
  return false;
}
