import { SYSTEM_ID } from '../constants.ts';
import { phaseState, unitPhase } from './phaseState.ts';

/** Check a whole action in a configured encounter, or leave legacy combat unchanged. */
export function availableWholeAction(token: Token, requirePhase = false): Combatant | null {
  const combat = game.combat;
  const state = phaseState(combat);
  if (!combat || !state || state.index < 0) {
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
  const previous = combatant.flags?.[SYSTEM_ID]?.['wholeAction'];
  if (previous !== undefined) {
    if (!previous || typeof previous !== 'object'
      || !Number.isInteger((previous as Record<string, unknown>).round)
      || typeof (previous as Record<string, unknown>).type !== 'string') {
      throw new Error('Invalid whole action state; the GM must correct it.');
    }
    if ((previous as Record<string, unknown>).round === state.round
      && (previous as Record<string, unknown>).type === type) {
      throw new Error('This unit has already spent its whole action this phase.');
    }
  }
  return combatant;
}

export async function spendWholeAction(token: Token, requirePhase = false): Promise<void> {
  const combatant = availableWholeAction(token, requirePhase);
  if (!combatant) return;
  const state = phaseState(game.combat)!;
  await combatant.setFlag(SYSTEM_ID, 'wholeAction', { round: state.round, type: state.types[state.index] });
}

export function halfActionsUsed(token: Token): number {
  const combatant = availableWholeAction(token, true)!;
  const state = phaseState(game.combat)!;
  const value = combatant.flags?.[SYSTEM_ID]?.['halfActions'];
  if (value === undefined) return 0;
  if (!value || typeof value !== 'object') throw new Error('Invalid half action state; the GM must correct it.');
  const data = value as Record<string, unknown>;
  if (!Number.isInteger(data.round) || typeof data.type !== 'string'
    || !Number.isInteger(data.count) || Number(data.count) < 0 || Number(data.count) > 2) {
    throw new Error('Invalid half action state; the GM must correct it.');
  }
  return data.round === state.round && data.type === state.types[state.index] ? Number(data.count) : 0;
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
