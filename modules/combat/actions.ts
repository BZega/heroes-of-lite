/**
 * Non-attack actions a unit can take on its phase (rules p.22-25).
 */

import { buildUnitProfile, matchesTurnParity, SHIFTER_TRAITS, terrainEffectsFor } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { canEquipWeapon } from '../skills.ts';
import { clearStatusesOnKO, cureStatuses } from '../effects/statuses.ts';
import { applyTonic, tonicEffectData } from '../effects/buffs.ts';
import { phaseRound, phaseState } from './phaseState.ts';
import { availableWholeAction, halfActionsUsed } from './actionState.ts';
import { assertRescueAvailable } from './rescueState.ts';
import { keyKind } from '../mapObjects/interactions.ts';
import { itemMagnitude, isLivingProfile } from '../personalSkills.ts';
import { canRecoverHP, divisionHealingBlocked } from './bosses.ts';
import { startTempleBlessings } from '../temple.ts';

const announce = (token: Token, flavor: string): Promise<ChatMessage> => ChatMessage.create({
  speaker: ChatMessage.getSpeaker({ token: token.document }),
  content: `<p class="hol-chat-line">${flavor}</p>`
});

const escapeText = (value: string): string => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const healingAmount = /(?:restores?|regains?) (?:all )?(\d+)?\s*(?:missing )?HP/i;
const healingAll = /all (?:missing )?HP/i;
const cureAll = /removes all statuses/i;
const curePoison = /removes poisoned/i;

export async function resetMapCharge(combat: Combat): Promise<void> {
  await startTempleBlessings(combat);
  const scene = combat.scene ?? combat.combatants.find(entry => !!entry.token?.parent)?.token?.parent;
  if (scene?.flags?.['heroes-of-lite']?.combatHistory != null) {
    await scene.setFlag('heroes-of-lite', 'combatHistory', {});
  }
  const seen = new Set<string>();
  for (const entry of combat.combatants) {
    const actor = entry.actor;
    if (!actor || actor.type !== 'unit' || seen.has(actor.uuid)) continue;
    seen.add(actor.uuid);
    if (actor.system.charge) await actor.update({ 'system.charge': 0 });
  }
}

/** Validate the self-use effects currently implemented before spending an action. */
export function validateAutomatedConsumable(token: Token, itemId: string): void {
  const actor = token.actor;
  const item = actor?.items.get(itemId);
  if (!actor || !item || item.type !== 'consumable'
    || !Array.isArray(actor.system.inventory?.items) || !actor.system.inventory.items.includes(itemId)) {
    throw new Error('That consumable is not in this unit\'s inventory.');
  }
  const uses = Number(item.system?.uses);
  if (!Number.isInteger(uses) || uses <= 0) throw new Error(`${item.name} has no valid uses remaining.`);
  if (typeof item.system?.range !== 'string' || item.system.range.trim().toLowerCase() !== 'self') {
    throw new Error('Only self-use consumables are automated; resolve this item manually.');
  }
  const effect = typeof item.system.effect === 'string' ? item.system.effect : '';
  if ((healingAmount.test(effect) || healingAll.test(effect)) && !canRecoverHP(actor)
    && buildUnitProfile(actor, { weaponTags }).currentHP < buildUnitProfile(actor, { weaponTags }).totals.hp) {
    throw new Error('This unit cannot recover HP while defeated or linked to an on-field Divide copy.');
  }
  if (!healingAmount.exec(effect)?.[1] && !healingAll.test(effect)
    && !cureAll.test(effect) && !curePoison.test(effect) && !tonicEffectData(item)) {
    throw new Error('This consumable effect is not automated; resolve it manually.');
  }
}

/**
 * Spend one use of a consumable, applying healing, status cures and temporary
 * stat bonuses. Only one stat-boosting consumable may be active at a time (p.25).
 */
export async function useConsumable(token: Token, itemId: string, targetToken?: Token | null): Promise<void> {
  const actor = token.actor;
  const item = actor?.items.get(itemId);
  if (!actor || !item || item.type !== 'consumable') throw new Error('Choose a carried consumable.');
  if (keyKind(item)) throw new Error('Use Interact or the key\'s Use button to choose a locked door or chest.');
  validateAutomatedConsumable(token, itemId);

  const details = item.system ?? {};
  const uses = Number(details.uses ?? 0);
  if (uses <= 0) {
    ui.notifications?.warn(`${item.name} has no uses remaining.`);
    return;
  }

  const target = details.range === 'Self' ? token : (targetToken ?? token);
  const targetActor = target.actor;
  if (!targetActor) return;

  const profile = buildUnitProfile(targetActor, { weaponTags });
  const multiplier = itemMagnitude(actor);
  const update: Record<string, unknown> = {};
  const effects: string[] = [];

  const healMatch = healingAmount.exec(details.effect ?? '');
  const healsAll = healingAll.test(details.effect ?? '');
  if (healsAll) {
    update['system.resources.hp.value'] = profile.totals.hp;
    effects.push('fully healed');
  } else if (healMatch?.[1]) {
    const healed = Math.min(profile.totals.hp, profile.currentHP + Number(healMatch[1]) * multiplier);
    update['system.resources.hp.value'] = healed;
    effects.push(`restored ${healed - profile.currentHP} HP`);
  }

  if (cureAll.test(details.effect ?? '')) {
    const cured = await cureStatuses(targetActor);
    effects.push(cured.length ? `cured ${cured.join(', ')}` : 'no statuses to cure');
  } else if (curePoison.test(details.effect ?? '')) {
    const cured = await cureStatuses(targetActor, { keys: ['poisoned'] });
    effects.push(cured.length ? 'cured poison' : 'no poison to cure');
  }

  const tonicApplied = await applyTonic(targetActor, item, multiplier);
  if (tonicApplied) {
    const bonuses = Object.entries(details.temporaryStatBonuses ?? {}).filter(([, value]) => Number(value));
    effects.push(bonuses.map(([key, value]) => `${key.toUpperCase()} +${Number(value) * multiplier}`).join(', '));
  }

  if (Object.keys(update).length) await targetActor.update(update);
  await item.update({ 'system.uses': uses - 1 });

  await announce(token, `uses <strong>${escapeText(item.name)}</strong> on ${escapeText(target.name)}: ${effects.join('; ') || 'no mechanical effect'}. (${uses - 1} use${uses - 1 === 1 ? '' : 's'} left)`);
}

export function hasTransformationWeapon(actor: Actor): boolean {
  return ((actor.system.inventory?.weapons ?? []) as string[]).some(id => {
    const item = actor.items.get(id);
    return item?.type === 'weapon' && Object.hasOwn(SHIFTER_TRAITS, item.system?.weaponGroup ?? '');
  });
}

export function validateTransform(token: Token): void {
  assertRescueAvailable(token.document);
  const actor = token.actor;
  if (!actor) throw new Error('The acting token has no unit.');
  const profile = buildUnitProfile(actor, { weaponTags });
  if (!isLivingProfile(profile)) throw new Error('A defeated unit cannot act.');
  const combat = game.combat;
  const round = phaseRound(combat);
  const inCombat = !!combat && round > 0 && combat.combatants.some(combatant =>
    combatant.token?.uuid === token.document.uuid
  );
  if (inCombat && actor.system.transformedThisPhase) {
    throw new Error('A unit can only transform or untransform once per phase.');
  }
  if (!profile.isTransformed) {
    const weapon = profile.equipped && actor.items.get(profile.equipped.id);
    if (!profile.isShifter || !weapon || !canEquipWeapon(actor, weapon)) {
      throw new Error('Equip a proficient Strike, Talon, or Breath weapon before transforming.');
    }
  }
  if ((phaseState(combat)?.index ?? -1) >= 0) {
    availableWholeAction(token, true);
    if (halfActionsUsed(token)) throw new Error('Transform before using any actions.');
  }
}

/** Untransforming retains Gauge until a phase is spent resting (rules p.11). */
export async function toggleTransform(token: Token): Promise<void> {
  validateTransform(token);
  const actor = token.actor!;
  const profile = buildUnitProfile(actor, { weaponTags });
  const combat = game.combat;
  const round = phaseRound(combat);
  const inCombat = !!combat && round > 0 && combat.combatants.some(combatant =>
    combatant.token?.uuid === token.document.uuid
  );

  const transforming = !profile.isTransformed;
  const gauge = transforming
    ? Math.max(1, Math.min(4, Number(actor.system.restingGauge ?? 4)))
    : profile.derived.gauge;
  await actor.update({
    'system.gauge': transforming ? gauge : 0,
    'system.restingGauge': gauge,
    'system.gaugeRestPending': !transforming,
    'system.gaugeRestEncounter': !transforming && inCombat ? combat.id : '',
    'system.gaugeRestRound': !transforming && inCombat ? round : 0,
    'system.transformedThisPhase': inCombat
  });
  await announce(token, transforming
    ? `transforms. <strong>Gauge ${gauge}</strong>.`
    : 'returns to their untransformed state.');
}

export async function waitAction(token: Token): Promise<void> {
  await announce(token, 'waits.');
}

/** Apply positive terrain effects before statuses expire and negative effects run. */
export async function runPositivePhaseStart(actor: Actor, combat: Combat | null = game.combat ?? null): Promise<string[]> {
  const profile = buildUnitProfile(actor, { weaponTags });
  const notes: string[] = [];
  let currentHP = profile.currentHP;
  const healingAllowed = canRecoverHP(actor, profile);
  const terrain = terrainEffectsFor(profile.terrainKey, profile.skills, profile.ignoresTerrain);
  if (healingAllowed && profile.terrainHpStart > 0) {
    const hp = Math.min(profile.totals.hp, profile.currentHP + profile.terrainHpStart);
    if (hp !== profile.currentHP) {
      await actor.update({ 'system.resources.hp.value': hp });
      notes.push(`${profile.terrain.label} +${hp - profile.currentHP} HP`);
      currentHP = hp;
    }
  }
  if (isLivingProfile(profile) && terrain.cureStatus) {
    const cured = await cureStatuses(actor);
    if (cured.length) notes.push(`${profile.terrain.label} cured ${cured.join(', ')}`);
  }
  const round = phaseRound(combat);
  if (healingAllowed && round > 0 && profile.equipped) {
    for (const tags of profile.equipped.tagGroups) {
      if (!tags.has('timing:turnStart') || !matchesTurnParity(tags, round)) continue;
      for (const tag of tags) {
        const match = /^effect:heal:(\d+)$/.exec(tag);
        if (!match) continue;
        const hp = Math.max(currentHP, Math.min(profile.totals.hp, currentHP + Number(match[1])));
        if (hp !== currentHP) {
          await actor.update({ 'system.resources.hp.value': hp });
          notes.push(`${profile.equipped.name} +${hp - currentHP} HP`);
          currentHP = hp;
        }
      }
    }
  }
  return notes;
}

/** Apply negative terrain and status effects and update transformation Gauge. */
export async function runNegativePhaseStart(actor: Actor, combat: Combat | null = game.combat ?? null): Promise<string[]> {
  const profile = buildUnitProfile(actor, { weaponTags });
  const update: Record<string, unknown> = {};
  const notes: string[] = [];
  const round = phaseRound(combat);

  let hp = profile.currentHP;
  if (actor.system.transformedThisPhase) update['system.transformedThisPhase'] = false;

  if (profile.terrainHpStart < 0) {
    const next = Math.max(0, hp + profile.terrainHpStart);
    if (next !== hp) notes.push(`${profile.terrain.label} ${next - hp} HP`);
    hp = next;
  }

  // Poison can take a unit all the way to 0 (rules p.29), unlike terrain damage.
  if (profile.status.hpStart) {
    const next = Math.max(0, hp + profile.status.hpStart);
    if (next !== hp) notes.push(`${profile.status.label} ${next - hp} HP`);
    hp = next;
  }

  if (profile.isTransformed) {
    const gauge = Math.max(1, profile.derived.gauge - 1);
    if (gauge !== profile.derived.gauge) {
      update['system.gauge'] = gauge;
      notes.push(`Gauge ${gauge}`);
    }
  } else if (profile.derived.gauge === 0 && actor.system.gaugeRestPending && combat && round > 0) {
    if (actor.system.gaugeRestEncounter === combat.id && actor.system.gaugeRestRound > 0
      && round > actor.system.gaugeRestRound) {
      update['system.restingGauge'] = 4;
      update['system.gaugeRestPending'] = false;
      update['system.gaugeRestEncounter'] = '';
      update['system.gaugeRestRound'] = 0;
      notes.push('Gauge rested');
    } else if (actor.system.gaugeRestEncounter !== combat.id || !actor.system.gaugeRestRound) {
      update['system.gaugeRestEncounter'] = combat.id;
      update['system.gaugeRestRound'] = round;
    }
  }

  if (hp !== profile.currentHP) update['system.resources.hp.value'] = hp;
  if (Object.keys(update).length) await actor.update(update);

  if (hp <= 0 && !isLivingProfile(buildUnitProfile(actor, { weaponTags }))) {
    const shed = await clearStatusesOnKO(actor);
    if (shed.length) notes.push(`knocked out, shedding ${shed.join(', ')}`);
    else if (profile.currentHP > 0) notes.push('knocked out');
  }

  return notes;
}

/** Legacy per-combatant phase bookkeeping. */
export async function runPhaseStart(actor: Actor, combat: Combat | null = game.combat ?? null): Promise<string[]> {
  return [...await runPositivePhaseStart(actor, combat), ...await runNegativePhaseStart(actor, combat)];
}
