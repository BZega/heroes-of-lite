import { SYSTEM_ID } from '../constants.ts';
import { phaseRound } from './phaseState.ts';

export interface RescueState {
  carrying?: string;
  carriedBy?: string;
  previousHidden?: boolean;
}

export function rescueState(token: TokenDocument): RescueState {
  const value = token.flags?.[SYSTEM_ID]?.rescue;
  if (value == null) return {};
  if (typeof value !== 'object') throw new Error('Invalid rescue state; the GM must correct the token flag.');
  const data = value as Record<string, unknown>;
  if ((data.carrying !== undefined && (typeof data.carrying !== 'string' || !data.carrying))
    || (data.carriedBy !== undefined && (typeof data.carriedBy !== 'string' || !data.carriedBy))
    || (data.previousHidden !== undefined && typeof data.previousHidden !== 'boolean')
    || (data.carrying && data.carriedBy)) throw new Error('Invalid rescue state; the GM must correct the token flag.');
  return data as RescueState;
}

export function isCarried(token: TokenDocument): boolean {
  return !!rescueState(token).carriedBy;
}

export function carriedUnit(token: TokenDocument): TokenDocument | null {
  const id = rescueState(token).carrying;
  if (!id) return null;
  const passenger = Array.from(token.parent?.tokens ?? []).find(entry => entry.id === id);
  if (!passenger || rescueState(passenger).carriedBy !== token.id) {
    throw new Error('The carried unit is missing or its rescue link is inconsistent. The GM must correct it.');
  }
  return passenger;
}

export function rescueRecovery(token: TokenDocument, combat: Combat | null = game.combat): boolean {
  const value = token.flags?.[SYSTEM_ID]?.rescueRecovery;
  if (value == null) return false;
  if (typeof value !== 'object') throw new Error('Invalid rescue recovery state; the GM must correct it.');
  const data = value as Record<string, unknown>;
  if (typeof data.encounterId !== 'string' || !Number.isInteger(data.round)) {
    throw new Error('Invalid rescue recovery state; the GM must correct it.');
  }
  return !!combat && combat.id === data.encounterId && phaseRound(combat) <= Number(data.round);
}

export function assertRescueAvailable(token: TokenDocument): void {
  if (isCarried(token)) throw new Error('A rescued unit cannot move or act while being carried.');
  if (rescueRecovery(token)) throw new Error('A dropped unit cannot move or act until the next turn.');
}
