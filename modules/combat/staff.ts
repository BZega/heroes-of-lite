import { SYSTEM_ID } from '../constants.ts';
import { applyStatus, cureStatuses } from '../effects/statuses.ts';
import { syncRefineEffects } from '../effects/buffs.ts';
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
import { availableCombatTechniques, combatArtCost, combatArtsDisabled } from './techniques.ts';
import { assertPerformConfigured } from '../perform.ts';

type StaffEffectKey = 'heal' | 'restore' | 'berserk' | 'broken' | 'shocked' | 'silenced' | 'cease-conflict';
type StaffTechnique = 'revitalize' | 'heavenly-light';
type StaffStrategy = 'imbue' | 'multitask';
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
  technique?: StaffTechnique;
  strategy?: StaffStrategy;
  cost: number;
}

function alliedTo(source: TokenDocument, target: TokenDocument): boolean {
  const first = unitPhase(game.combat, source), second = unitPhase(game.combat, target);
  return first || second ? !!first && !!second && alliedTypes(first.slice(6), second.slice(6))
    : !!source.disposition && source.disposition === target.disposition;
}

function healingTechniques(profile: UnitProfile, effect: string): { key: StaffTechnique; name: string; cost: number }[] {
  if (combatArtsDisabled(profile)) return [];
  const key = effect === 'heal' ? 'heavenly-light' : effect === 'restore' ? 'revitalize' : null;
  return profile.skillList.flatMap(skill => skill.key === key && skill.type === 'technique' && skill.tags.includes('combatArt')
    ? [{ key, name: skill.name, cost: combatArtCost(profile, 3) }] : []);
}

function staffStrategies(profile: UnitProfile, effect: string): { key: StaffStrategy; name: string; cost: number }[] {
  if (combatArtsDisabled(profile)) return [];
  const key = effect === 'heal' ? 'imbue' : effect === 'restore' ? 'multitask' : null;
  return profile.skillList.flatMap(skill => skill.key === key && skill.type === 'strategy' && skill.tags.includes('combatArt')
    ? [{ key, name: skill.name, cost: combatArtCost(profile, 2) }] : []);
}

export function validateStaffEffect(token: Token, target: Token, key: string, requester: GameUser, technique?: string, strategy?: string): StaffPlan {
  if (isCarried(token.document) || isCarried(target.document)) throw new Error('A carried unit is not on the battlefield.');
  const actor = token.actor;
  const targetActor = target.actor;
  if (!actor || !targetActor || targetActor.type !== 'unit' || actor.uuid === targetActor.uuid) {
    throw new Error('Target a different unit.');
  }
  assertPerformConfigured(actor);
  assertPerformConfigured(targetActor);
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
  const cease = availableCombatTechniques(profile, targetProfile).find(option => option.key === 'cease-conflict');
  const effect = key === 'cease-conflict' && cease
    ? { key: 'cease-conflict' as const, name: cease.name, range: profile.equipped!.range.max, hostile: true }
    : staffEffects(weapon).find(entry => entry.key === key);
  if (!effect) throw new Error('That staff effect is not available or is not automated.');
  if (key !== 'cease-conflict' && weaponRefines(weapon).some(refine =>
    refine.tags.has('damage:5') && (refine.tags.has('target:any') || refine.tags.has('target:self')))) {
    throw new Error('Harmful and Sacrificial staff effects require manual resolution.');
  }
  const distance = tokenDocumentDistance(token.document, target.document);
  const minRange = key === 'cease-conflict' ? profile.equipped!.range.min : 1;
  if (distance < minRange || distance > effect.range) throw new Error(`${effect.name} requires range ${minRange}-${effect.range}.`);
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
  const selected = healingTechniques(profile, key).find(option => option.key === technique);
  if (technique && !selected) throw new Error('That Technique is not learned or cannot be used with this staff effect.');
  const selectedStrategy = staffStrategies(profile, key).find(option => option.key === strategy);
  if (strategy && !selectedStrategy) throw new Error('That Strategy is not learned or cannot be used with this staff effect.');
  const cost = (key === 'cease-conflict' ? cease!.cost : selected?.cost ?? 0) + (selectedStrategy?.cost ?? 0);
  if (cost > profile.derived.charge) throw new Error('Not enough Charge for the selected staff Combat Arts.');
  return { token, target, profile, targetProfile, effect, technique: selected?.key, strategy: selectedStrategy?.key, cost };
}

function escapeText(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

export async function applyStaffEffect(plan: StaffPlan): Promise<void> {
  const { token, target, profile, targetProfile, effect, technique, strategy, cost } = plan;
  const actor = token.actor!;
  const targetActor = target.actor!;
  let result: string;
  let roll: Roll | null = null;
  let trigger = false;
  if (effect.key === 'heal') {
    const bonus = Array.from(profile.equipped!.tags).reduce((sum, tag) => {
      const match = /^healBonus:(\d+)$/.exec(tag);
      return sum + (match ? Number(match[1]) : 0);
    }, 0);
    const amount = Math.max(0, profile.derived.power + bonus + (strategy === 'imbue' ? 5 : 0));
    const hp = Math.min(targetProfile.totals.hp, targetProfile.currentHP + amount);
    const healed = hp - targetProfile.currentHP;
    await targetActor.update({ 'system.resources.hp.value': hp });
    if (profile.skills.has('live-to-serve')) {
      await actor.update({ 'system.resources.hp.value': Math.min(profile.totals.hp, profile.currentHP + healed) });
    }
    result = `restores ${healed} HP`;
    trigger = healed > 0;
  } else if (effect.key === 'restore') {
    const cured = await cureStatuses(targetActor);
    result = cured.length ? `cures ${cured.join(', ')}` : 'cures no statuses';
    trigger = cured.length > 0;
  } else if (effect.key === 'cease-conflict') {
    await targetActor.update({ 'system.inventory.equipped': '' });
    await syncRefineEffects(targetActor, null, []);
    result = 'unequips their weapon and immediately ends combat';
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
  if (strategy === 'multitask') {
    const hp = Math.min(targetProfile.totals.hp, targetProfile.currentHP + 5);
    await targetActor.update({ 'system.resources.hp.value': hp });
    result += `; Multitask restores ${hp - targetProfile.currentHP} HP`;
  }
  const affected: string[] = [];
  let hiddenAffected = false;
  const seen = new Set([actor.uuid, targetActor.uuid]);
  if (technique && trigger) {
    for (const other of token.document.parent?.tokens ?? []) {
      const ally = other.actor;
      if (!ally || ally.type !== 'unit' || seen.has(ally.uuid) || isCarried(other) || !alliedTo(token.document, other)) continue;
      seen.add(ally.uuid);
      const allyProfile = buildUnitProfile(ally, { weaponTags });
      if (allyProfile.currentHP <= 0) continue;
      if (technique === 'heavenly-light') {
        const hp = Math.min(allyProfile.totals.hp, allyProfile.currentHP + 10);
        const healed = hp - allyProfile.currentHP;
        if (!healed) continue;
        await ally.update({ 'system.resources.hp.value': hp });
        affected.push(`${other.name}: restores ${healed} HP`);
        hiddenAffected ||= !!other.hidden;
      } else {
        const cured = await cureStatuses(ally);
        if (cured.length) {
          affected.push(`${other.name}: cures ${cured.join(', ')}`);
          hiddenAffected ||= !!other.hidden;
        }
      }
    }
  }
  await actor.update({ 'system.charge': profile.derived.charge - cost + 1 });
  const techniqueName = technique ? healingTechniques(profile, effect.key).find(option => option.key === technique)!.name : '';
  const artNames = [strategy ? staffStrategies(profile, effect.key).find(option => option.key === strategy)!.name : '', techniqueName].filter(Boolean);
  const extra = artNames.length ? `<p>${escapeText(artNames.join(' + '))} (${cost} Charge)${
    technique ? `: ${escapeText(affected.join('; ') || 'no additional allies affected')}` : ''}.</p>` : '';
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ token: token.document }),
    content: `<p><strong>${escapeText(token.name)}</strong> uses ${escapeText(effect.name)} on <strong>${escapeText(target.name)}</strong>: ${escapeText(result)}.</p>${extra}`,
    rolls: roll ? [roll] : [],
    sound: roll ? CONFIG.sounds.dice : undefined,
    ...(token.document.hidden || target.document.hidden || hiddenAffected ? { whisper: [game.users.activeGM!.id] } : {}),
    flags: { [SYSTEM_ID]: { staffEffect: true } }
  });
}

/** Choose an available staff effect; ordinary staff combat remains a separate choice. */
export async function promptStaffEffect(token: Token, target: Token, allowCombat = false): Promise<boolean> {
  const actor = token.actor;
  const id = actor?.system.inventory?.equipped;
  const weapon = id ? actor?.items.get(id) : null;
  if (!weapon || weapon.system.weaponGroup !== 'staff') throw new Error('Equip a staff first.');
  const profile = buildUnitProfile(actor!, { weaponTags });
  const foe = target.actor && buildUnitProfile(target.actor, { weaponTags });
  const cease = foe && availableCombatTechniques(profile, foe).find(option => option.key === 'cease-conflict');
  const options = staffEffects(weapon).map(effect =>
    `<option value="${effect.key}">${effect.name} (range 1-${effect.range})</option>`).join('');
  const disarm = cease ? `<option value="cease-conflict">Cease Conflict (${cease.cost} Charge)</option>` : '';
  const combat = allowCombat ? '<option value="combat">Initiate combat</option>' : '';
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Staff Effects' },
    content: `<p>Choose an effect for the targeted unit. Rescue and Warp require manual resolution.</p><select name="effect">${options}${disarm}${combat}</select>`,
    ok: { label: 'Use', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('effect') as HTMLSelectElement).value }
  });
  if (choice === null || choice === undefined) return false;
  if (choice === 'combat' && allowCombat) return true;
  if (typeof choice !== 'string' || !(choice === 'cease-conflict' && cease) && !staffEffects(weapon).some(effect => effect.key === choice)) {
    throw new Error('Select an available staff effect.');
  }
  let technique: string | undefined, strategy: string | undefined;
  const techniques = healingTechniques(profile, choice);
  const strategies = staffStrategies(profile, choice);
  if (techniques.length || strategies.length) {
    const select = (name: string, label: string, options: { key: string; name: string; cost: number }[]): string =>
      `<label>${label}<select name="${name}"><option value="" data-cost="0">None</option>${options.map(option =>
        `<option value="${option.key}" data-cost="${option.cost}" ${option.cost > profile.derived.charge ? 'disabled' : ''}>${escapeText(option.name)} (${option.cost} Charge)</option>`
      ).join('')}</select></label>`;
    const targetProfile = target.actor && buildUnitProfile(target.actor, { weaponTags });
    const selection = await foundry.applications.api.DialogV2.prompt({
      window: { title: 'Staff Combat Arts' },
      content: `<p>${escapeText(target.name)}: ${targetProfile?.currentHP} / ${targetProfile?.totals.hp} HP.</p>
        <p>Reserve Charge before using the staff; the 1 Charge earned afterward cannot fund these Arts.</p>
        ${select('strategy', 'Strategy', strategies)}${select('technique', 'Technique', techniques)}
        <output data-charge aria-live="polite">${profile.derived.charge} Charge remaining</output>`,
      render: (_event: Event, dialog: { element: HTMLElement }) => {
        const selects = Array.from(dialog.element.querySelectorAll<HTMLSelectElement>('select'));
        const update = (): void => {
          const used = selects.reduce((sum, input) => sum + Number(input.selectedOptions[0]?.dataset['cost'] ?? 0), 0);
          const output = dialog.element.querySelector('[data-charge]')!;
          output.textContent = `${profile.derived.charge - used} Charge remaining`;
          for (const input of selects) for (const option of Array.from(input.options)) {
            option.disabled = Number(option.dataset['cost'] ?? 0) > profile.derived.charge - used
              + Number(input.selectedOptions[0]?.dataset['cost'] ?? 0);
          }
        };
        for (const input of selects) input.addEventListener('change', update);
        update();
      },
      ok: { label: 'Use staff', callback: (_event: Event, button: HTMLButtonElement) => ({
        technique: (button.form?.elements.namedItem('technique') as HTMLSelectElement).value,
        strategy: (button.form?.elements.namedItem('strategy') as HTMLSelectElement).value
      }) }
    });
    if (selection === null || selection === undefined) return false;
    if (typeof selection !== 'object' || !('technique' in selection) || !('strategy' in selection)
      || typeof selection.technique !== 'string' || typeof selection.strategy !== 'string') {
      throw new Error('Select valid staff Combat Arts.');
    }
    technique = selection.technique || undefined;
    strategy = selection.strategy || undefined;
  }
  validateStaffEffect(token, target, choice, game.user, technique, strategy);
  const { requestStaffEffect } = await import('./authority.ts');
  await requestStaffEffect(token, target, choice, technique, strategy);
  return false;
}
