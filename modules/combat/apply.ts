/**
 * Writes combat results back onto actors and reports them to chat.
 */

import { SYSTEM_ID, chatTemplate } from '../constants.ts';
import { STATUS_DEFS, applyStatus, clearStatusesOnKO } from '../effects/statuses.ts';
import { unitPhase } from './phaseState.ts';
import { syncRefineEffects } from '../effects/buffs.ts';
import { syncObjectWalls } from '../mapObjects/objects.ts';
import { readBossState } from './bosses.ts';
import { isLivingActor } from '../personalSkills.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { rollBreakdownHTML } from '../diceDisplay.ts';
import type { CombatForecast, CombatResult, CombatSide, UnitProfile } from '../../types/hol.ts';

/** Grid distance between two tokens, measured in tiles. */
export function tokenDistance(a: Token, b: Token): number {
  const grid = a?.scene?.grid ?? canvas?.grid;
  const size = grid?.size ?? 100;
  return measureTokenDistance(a.document, b.document, size);
}

/** Distance on the tokens' scene, even when the GM is viewing a different scene. */
type PositionedToken = Pick<TokenDocument, 'parent' | 'x' | 'y' | 'width' | 'height'>;

export function tokenDocumentDistance(a: PositionedToken, b: PositionedToken): number {
  if (!a.parent || !b.parent) throw new Error('Encounter tokens must belong to a scene to evaluate skill range.');
  if (a.parent.id !== b.parent.id) return Number.POSITIVE_INFINITY;
  const grid = a.parent.grid;
  if (!grid || !Number.isFinite(grid.size) || grid.size <= 0) {
    throw new Error('The scene grid is required to evaluate skill range.');
  }
  if ([a.x, a.y, a.width, a.height, b.x, b.y, b.width, b.height].some(value => !Number.isFinite(value))
    || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    throw new Error('Valid token positions and sizes are required to evaluate skill range.');
  }
  return measureTokenDistance(a, b, grid.size);
}

function measureTokenDistance(a: Omit<PositionedToken, 'parent'>, b: Omit<PositionedToken, 'parent'>, size: number): number {
  const ax = a.x / size;
  const ay = a.y / size;
  const bx = b.x / size;
  const by = b.y / size;

  // Fire Emblem measures in orthogonal steps, so use Manhattan distance between
  // the nearest occupied squares rather than Euclidean range.
  const aw = a.width ?? 1;
  const ah = a.height ?? 1;
  const bw = b.width ?? 1;
  const bh = b.height ?? 1;

  const dx = Math.max(0, Math.max(ax - (bx + bw - 1), bx - (ax + aw - 1)));
  const dy = Math.max(0, Math.max(ay - (by + bh - 1), by - (ay + ah - 1)));
  return Math.round(dx + dy);
}

export interface ApplyCombatArgs {
  attackerToken: Token;
  defenderToken: Token;
  forecast: CombatForecast;
  profiles?: Partial<Record<CombatSide, UnitProfile>>;
  result: CombatResult;
  /** The pooled roll, so the dice land in Foundry's log. */
  roll?: Roll | null;
}

/** Apply HP, status, and Charge changes, then post the combat card. */
export async function applyCombatResult(
  { attackerToken, defenderToken, forecast, profiles = {}, result, roll = null }: ApplyCombatArgs
): Promise<void> {
  const tokens: Record<CombatSide, Token> = { attacker: attackerToken, defender: defenderToken };
  for (const side of ['attacker', 'defender'] as CombatSide[]) {
    const spent = result.chargeSpent?.[side] ?? 0;
    if (!Number.isInteger(spent) || spent < 0 || spent > Number(tokens[side].actor?.system.charge ?? 0)) {
      throw new Error('Charge changed during combat resolution. The GM must check the exchange before applying its results.');
    }
  }

  for (const side of ['attacker', 'defender'] as CombatSide[]) {
    const actor = tokens[side].actor;
    if (!actor) continue;

    if (actor.type === 'mapObject') {
      await actor.update({ 'system.resources.hp.value': result.hp[side] });
      await syncObjectWalls(tokens[side].document);
      continue;
    }
    const update: Record<string, unknown> = { 'system.resources.hp.value': result.hp[side] };
    if (result.deferredKO?.[side]) update[`flags.${SYSTEM_ID}.deferredKO`] = result.deferredKO[side];
    else if (result.forACauseReviewed?.includes(side)) update[`flags.${SYSTEM_ID}.deferredKO`] = null;
    const spentMarkers = result.markersSpent?.[side] ?? 0;
    if (spentMarkers) {
      const state = readBossState(actor);
      if (!state || state.markers < spentMarkers) throw new Error('Boss markers changed during combat; the GM must check the exchange.');
      update[`flags.${SYSTEM_ID}.boss.markers`] = state.markers - spentMarkers;
      const next = actor.clone({ flags: { [SYSTEM_ID]: { boss: { ...state, markers: state.markers - spentMarkers } } } });
      result.hp[side] = buildUnitProfile(next, { weaponTags }).totals.hp;
      update['system.resources.hp.value'] = result.hp[side];
    }
    const charge = result.chargeGained[side];
    const spent = result.chargeSpent?.[side] ?? 0;
    if (charge || spent) update['system.charge'] = Number(actor.system.charge ?? 0) - spent + charge;
    if (result.unequipped === side) update['system.inventory.equipped'] = '';

    await actor.update(update, { holForACauseReviewed: result.forACauseReviewed?.includes(side) ?? false,
      holMarkerReset: spentMarkers > 0 });
    result.defeated[side] = !isLivingActor(actor);
    if (result.unequipped === side) await syncRefineEffects(actor, null, []);
    if (result.hp[side] <= 0 || spentMarkers || result.forACauseReviewed?.includes(side)) await clearStatusesOnKO(actor);

    // Statuses land after the exchange (rules p.29) and are owned by whoever
    // inflicted them, so their phase is the one that counts them down.
    for (const inflicted of result.postCombat.filter(entry => entry.target === side && entry.type === 'status')) {
      if (!inflicted.status) continue;
      const sourceSide: CombatSide = side === 'attacker' ? 'defender' : 'attacker';
      await applyStatus(actor, inflicted.status, {
        source: tokens[sourceSide].actor,
        phaseOwner: unitPhase(game.combat, tokens[sourceSide].document)
          ?? tokens[sourceSide].document?.disposition ?? null,
        profile: profiles[side] ?? null
      });
    }

    // A unit at 0 HP sheds every status, Injured included (rules p.29).
  }

  await postCombatCard({ attackerToken, defenderToken, forecast, result, roll });
}

async function postCombatCard(
  { attackerToken, defenderToken, forecast, result, roll }: Required<Pick<ApplyCombatArgs, 'attackerToken' | 'defenderToken' | 'forecast' | 'result'>> & { roll: Roll | null }
): Promise<void> {
  const content = await foundry.applications.handlebars.renderTemplate(chatTemplate('combat-result.html'), {
    attacker: {
      name: attackerToken.name,
      img: attackerToken.document?.texture?.src ?? attackerToken.actor?.img,
      weapon: forecast.attacker.weaponName,
      hp: result.hp.attacker,
      markersSpent: result.markersSpent?.attacker ?? 0,
      maxHp: attackerToken.actor?.system?.totals?.hp ?? 0,
      defeated: result.defeated.attacker
    },
    defender: {
      name: defenderToken.name,
      img: defenderToken.document?.texture?.src ?? defenderToken.actor?.img,
      weapon: forecast.defender.weaponName,
      hp: result.hp.defender,
      markersSpent: result.markersSpent?.defender ?? 0,
      defeated: result.defeated.defender
    },
    strikes: result.log.map(entry => ({
      ...entry,
      actorName: entry.side === 'attacker' ? attackerToken.name : defenderToken.name,
      breakdown: entry.dice.length ? rollBreakdownHTML({
        dice: entry.dice, kept: entry.roll, total: entry.total,
        modifier: entry.modifier ?? entry.total - entry.roll,
        ...(entry.avoid !== undefined ? { target: `Avoid ${entry.avoid}` } : {}),
        ...(entry.mode === 'advantage' ? { note: 'Advantage' } : entry.mode === 'disadvantage' ? { note: 'Disadvantage' } : {})
      }) : '',
      modeLabel: entry.mode === 'advantage' ? 'ADV' : entry.mode === 'disadvantage' ? 'DIS' : ''
    })),
    postCombat: result.postCombat.map(entry => ({
      ...entry,
      targetName: entry.target === 'attacker' ? attackerToken.name : defenderToken.name,
      statusLabel: entry.status ? STATUS_DEFS[entry.status]?.label ?? entry.status : ''
    })),
    triangle: forecast.attacker.triangle,
    effective: forecast.attacker.effective,
    attackerSkills: forecast.attacker.activeSkills ?? [],
    defenderSkills: forecast.defender.activeSkills ?? []
  });

  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ token: attackerToken.document }),
    content,
    // Attaching the Roll keeps the dice in Foundry's roll log and lets Dice So Nice animate them.
    rolls: roll ? [roll] : [],
    sound: roll ? CONFIG.sounds.dice : undefined,
    flags: { [SYSTEM_ID]: { combat: true } },
    ...(result.hidden ? { whisper: [game.users.activeGM!.id] } : {})
  });
}

/**
 * Roll every die the exchange needs in one go so the engine can stay synchronous.
 */
export async function rollDicePool(count: number): Promise<{ next: () => number; roll: Roll | null; values: number[] }> {
  if (!Number.isInteger(count) || count <= 0) throw new Error('Combat requires at least one d20.');

  const roll = await new Roll(`${count}d20`).evaluate();
  const values = roll.dice[0]?.results?.map(result => result.result) ?? [];
  if (values.length !== count) throw new Error('The combat dice pool did not return the expected number of dice.');
  let index = 0;
  return {
    values,
    next: (): number => {
      const value = values[index++];
      if (value === undefined) throw new Error('The combat dice pool was exhausted.');
      return value;
    },
    roll
  };
}

/** How many d20s a forecast will consume, accounting for advantage and disadvantage. */
export function diceNeeded(forecast: CombatForecast): number {
  let total = 0;
  for (const entry of forecast.order) {
    if (entry.techniques?.some(option => option.key === 'cease-conflict')) break;
    const profile = entry.profile ?? forecast[entry.side];
    if (profile.statusRollLower) total += 2;
    else if (!profile.automaticHit || !profile.automaticCrit) total += profile.mode === 'normal' ? 1 : 2;
  }
  return total;
}
