import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { phaseState, unitPhase } from './phaseState.ts';
import { assertRescueAvailable, isCarried, rescueRecovery } from './rescueState.ts';
import { assertBossCanAct } from './bosses.ts';
import { isLivingActor } from '../personalSkills.ts';

export function spentWholeAction(combatant: Combatant, round: number, type: string): boolean {
  return phaseFlag(combatant, 'wholeAction', round, type);
}

export function endedTurn(combatant: Combatant, round: number, type: string): boolean {
  return phaseFlag(combatant, 'endedTurn', round, type);
}

export function movementResetBlocked(combatant: Combatant, round: number, type: string): boolean {
  return phaseFlag(combatant, 'movementResetBlocked', round, type);
}

function phaseFlag(combatant: Combatant, key: 'wholeAction' | 'endedTurn' | 'movementResetBlocked', round: number, type: string): boolean {
  const previous = combatant.flags?.[SYSTEM_ID]?.[key];
  if (previous === undefined) return false;
  if (!previous || typeof previous !== 'object'
    || !Number.isInteger((previous as Record<string, unknown>).round)
    || typeof (previous as Record<string, unknown>).type !== 'string') {
    throw new Error(`Invalid ${key} state; the GM must correct it.`);
  }
  return (previous as Record<string, unknown>).round === round
    && (previous as Record<string, unknown>).type === type;
}

/** A finished, defeated, or previous-phase activation is no longer active. */
export function activeUnit(combat: Combat): Combatant | null {
  const state = phaseState(combat);
  if (!state || state.index < 0) return null;
  const value = combat.flags?.[SYSTEM_ID]?.['activeUnit'];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object'
    || typeof (value as Record<string, unknown>).id !== 'string'
    || !Number.isInteger((value as Record<string, unknown>).round)
    || typeof (value as Record<string, unknown>).type !== 'string') {
    throw new Error('Invalid active unit state; the GM must correct it.');
  }
  const data = value as { id: string; round: number; type: string };
  const type = state.types[state.index]!;
  if (data.round !== state.round || data.type !== type) return null;
  const combatant = combat.combatants.find(entry => entry.id === data.id);
  if (!combatant || !combatant.actor || (combatant.token && (isCarried(combatant.token) || rescueRecovery(combatant.token, combat)))
    || !isLivingActor(combatant.actor)
    || state.assignments[combatant.id] !== type
    || endedTurn(combatant, state.round, type)) return null;
  return combatant;
}

/** Check a whole action in a configured encounter, or leave legacy combat unchanged. */
export function availableWholeAction(
  token: Token, requirePhase = false, requireActive = true, allowSpent = false
): Combatant | null {
  assertRescueAvailable(token.document);
  if (token.actor) assertBossCanAct(token.actor);
  const combat = game.combat;
  const state = phaseState(combat);
  if (!combat || !state || state.index < 0) {
    if (state?.activationRequired && state.index < 0) {
      throw new Error('Start encounter phases before acting.');
    }
    if (requirePhase) throw new Error('Start configured encounter phases before using Wait.');
    return null;
  }
  if (state.blocked) throw new Error('The phase is interrupted and must be resolved by the GM.');
  const type = state.types[state.index]!;
  if (unitPhase(combat, token.document) !== `phase:${type}`) {
    throw new Error('This unit cannot act outside its unit type phase.');
  }
  const combatant = combat.combatants.find(entry => entry.token?.uuid === token.document.uuid);
  if (!combatant) throw new Error('The unit is not in this encounter.');
  if (endedTurn(combatant, state.round, type)) throw new Error('This unit has already ended its turn this phase.');
  if (!allowSpent && spentWholeAction(combatant, state.round, type)) {
    throw new Error('This unit has already spent its whole action this phase.');
  }
  if (requireActive && state.activationRequired && activeUnit(combat)?.id !== combatant.id) {
    throw new Error('Activate this unit in the combat tracker before acting.');
  }
  return combatant;
}

export async function finishUnitTurn(token: Token): Promise<void> {
  const combatant = availableWholeAction(token, true, true, true)!;
  const state = phaseState(game.combat)!;
  const phase = { round: state.round, type: state.types[state.index] };
  await combatant.update({
    [`flags.${SYSTEM_ID}.wholeAction`]: phase,
    [`flags.${SYSTEM_ID}.endedTurn`]: phase
  });
}

export async function spendWholeAction(token: Token, requirePhase = false): Promise<void> {
  const combatant = availableWholeAction(token, requirePhase);
  if (!combatant) return;
  const state = phaseState(game.combat)!;
  await combatant.setFlag(SYSTEM_ID, 'wholeAction', { round: state.round, type: state.types[state.index] });
}

export function halfActionsUsed(token: Token, allowSpent = false): number {
  const combatant = availableWholeAction(token, true, true, allowSpent)!;
  const state = phaseState(game.combat)!;
  return recordedHalfActions(combatant, state.round, state.types[state.index]!);
}

export function recordedHalfActions(combatant: Combatant, round: number, type: string): number {
  const value = combatant.flags?.[SYSTEM_ID]?.['halfActions'];
  if (value === undefined) return 0;
  if (!value || typeof value !== 'object') throw new Error('Invalid half action state; the GM must correct it.');
  const data = value as Record<string, unknown>;
  if (!Number.isInteger(data.round) || typeof data.type !== 'string'
    || !Number.isInteger(data.count) || Number(data.count) < 0 || Number(data.count) > 2) {
    throw new Error('Invalid half action state; the GM must correct it.');
  }
  return data.round === round && data.type === type ? Number(data.count) : 0;
}

export async function spendHalfAction(token: Token): Promise<void> {
  const used = halfActionsUsed(token);
  if (used >= 2) throw new Error('This unit has already spent its actions this phase.');
  const combatant = availableWholeAction(token, true)!;
  const state = phaseState(game.combat)!;
  const phase = { round: state.round, type: state.types[state.index] };
  const changes: Record<string, unknown> = {
    [`flags.${SYSTEM_ID}.halfActions`]: { ...phase, count: used + 1 }
  };
  if (used + 1 === 2) changes[`flags.${SYSTEM_ID}.wholeAction`] = phase;
  await combatant.update(changes);
}

export function refreshableUnit(token: TokenDocument): Combatant {
  assertRescueAvailable(token);
  const combat = game.combat;
  const state = phaseState(combat);
  const combatant = combat?.combatants.find(entry => entry.token?.uuid === token.uuid);
  if (!combat || !state || state.index < 0 || state.blocked || !combatant || !state.assignments[combatant.id]) {
    throw new Error('Refreshing requires a deployed unit in a running, configured encounter.');
  }
  if (!token.actor || !isLivingActor(token.actor)) throw new Error('A defeated unit cannot be refreshed.');
  return combatant;
}

export async function refreshUnit(token: TokenDocument, keepActive = false): Promise<void> {
  const combatant = refreshableUnit(token);
  const combat = game.combat!;
  const state = phaseState(combat)!;
  const reset = { round: 0, type: '' };
  await combatant.update({
    [`flags.${SYSTEM_ID}.wholeAction`]: reset, [`flags.${SYSTEM_ID}.endedTurn`]: reset,
    [`flags.${SYSTEM_ID}.movementResetBlocked`]: reset,
    [`flags.${SYSTEM_ID}.halfActions`]: { ...reset, count: 0 }
  });
  await token.setFlag(SYSTEM_ID, 'movement', {
    encounterId: combat.id, round: state.round, type: state.assignments[combatant.id], used: 0, canterUsed: 0
  });
  const active = combat.flags?.[SYSTEM_ID]?.activeUnit;
  if (!keepActive && active && typeof active === 'object' && 'id' in active && active.id === combatant.id) {
    await combat.setFlag(SYSTEM_ID, 'activeUnit', null);
  }
}
