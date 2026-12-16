import { SYSTEM_ID } from '../constants.ts';

export interface PhaseState {
  types: string[];
  assignments: Record<string, string>;
  index: number;
  round: number;
  blocked?: boolean;
  activationRequired?: boolean;
}

export const REQUIRED_PHASES = ['Player', 'Enemy'] as const;

/** A unit any non-GM user owns belongs to the players. */
export function isPlayerUnit(actor: Actor | null | undefined): boolean {
  return actor?.type === 'unit' && game.users.contents.some(user => !user.isGM && actor.testUserPermission(user, 'OWNER'));
}

export function phaseState(combat: Combat | null | undefined): PhaseState | null {
  const value = combat?.flags?.[SYSTEM_ID]?.['phases'];
  if (!value || typeof value !== 'object') return null;
  const state = value as Partial<PhaseState>;
  if (!Array.isArray(state.types) || !state.types.every(type => typeof type === 'string')
    || !state.assignments || typeof state.assignments !== 'object' || Array.isArray(state.assignments)
    || !Object.values(state.assignments).every(type => typeof type === 'string')
    || !Number.isInteger(state.index) || !Number.isInteger(state.round)
    || (state.index ?? -2) < -1 || (state.index ?? -1) >= state.types.length
    || (state.round ?? -1) < 0 || ((state.index ?? -1) >= 0 && (state.round ?? 0) < 1)
    || (state.activationRequired !== undefined && typeof state.activationRequired !== 'boolean')) {
    throw new Error('Invalid encounter phase configuration.');
  }
  return state as PhaseState;
}

/** Custom phases use their own round counter, independently of Foundry's initiative order. */
export function phaseRound(combat: Combat | null | undefined): number {
  const state = phaseState(combat);
  return state && state.index >= 0 ? state.round : (combat?.round ?? 0);
}

/** A combatant awaiting a phase assignment, such as a just-joined player unit, has no phase yet. */
export function unitPhase(combat: Combat | null | undefined, token: TokenDocument): string | null {
  const state = phaseState(combat);
  if (!state || state.index < 0 || !combat) return null;
  const combatant = combat.combatants.find(entry => entry.token?.uuid === token.uuid);
  const type = combatant ? state.assignments[combatant.id] : undefined;
  if (!combatant || !type) return null;
  if (!state.types.includes(type)) throw new Error('The unit has an invalid configured phase.');
  return `phase:${type}`;
}
