import { SYSTEM_ID } from '../constants.ts';
import { advanceStatusPhase, statusEffects, statusFlags } from '../effects/statuses.ts';
import { clearPhaseSkillBuffs } from '../effects/buffs.ts';
import { resetMapCharge, runNegativePhaseStart, runPositivePhaseStart } from './actions.ts';
import { phaseState } from './phaseState.ts';
import { withTurnLock } from './turnLock.ts';
import { onPhaseEnd, onPhaseStart } from './skillLifecycle.ts';
import type { PhaseState } from './phaseState.ts';
import { isCarried } from './rescueState.ts';
import { expireDeferredKO, expireKnockouts } from '../optionalRules.ts';
import { expireBossStagger } from './bosses.ts';
import { advanceUtilityPhase } from '../mapObjects/utilityItems.ts';
import { lockEncounterSupports } from '../automation/supports.ts';

function requireGM(combat: Combat | null): asserts combat is Combat {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can manage phases.');
  if (!combat) throw new Error('Create an encounter first.');
}

function escapeHtml(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

function units(combat: Combat): Combatant[] {
  return Array.from(combat.combatants).filter(entry => entry.actor?.type === 'unit' && entry.token);
}

/** Define the ordered unit types for an encounter before its first phase. */
export async function configureUnitTypes(combat: Combat, types: string[]): Promise<void> {
  return withTurnLock(() => configureUnitTypesLocked(combat, types));
}

async function configureUnitTypesLocked(combat: Combat, types: string[]): Promise<void> {
  requireGM(combat);
  const existing = phaseState(combat);
  if (existing && existing.index >= 0) throw new Error('Unit types cannot be changed after phases begin.');
  const cleaned = types.map(type => type.trim());
  if (cleaned.length < 2 || cleaned.length > 50 || cleaned.some(type => !type || type.length > 64)
    || new Set(cleaned.map(type => type.toLowerCase())).size !== cleaned.length) {
    throw new Error('Enter 2–50 distinct, non-empty unit type names of at most 64 characters.');
  }
  const assignments = existing?.assignments ?? {};
  if (Object.values(assignments).some(type => !cleaned.includes(type))) {
    throw new Error('Reassign units before removing or renaming their unit type.');
  }
  await combat.setFlag(SYSTEM_ID, 'phases', {
    types: cleaned, assignments, index: -1, round: 0, activationRequired: true
  });
}

/** Assign combatants to a configured type without changing their disposition. */
export async function assignUnitType(combat: Combat, ids: string[], type: string): Promise<void> {
  return withTurnLock(() => assignUnitTypeLocked(combat, ids, type));
}

async function assignUnitTypeLocked(combat: Combat, ids: string[], type: string): Promise<void> {
  requireGM(combat);
  const state = phaseState(combat);
  if (!state || !state.types.includes(type)) throw new Error('Configure that unit type first.');
  if (state.blocked) throw new Error('Resolve the interrupted phase before changing assignments.');
  const validIds = new Set(units(combat).map(entry => entry.id));
  if (!ids.length || ids.some(id => !validIds.has(id))) throw new Error('Select encounter units to assign.');
  if (state.index >= 0 && ids.some(id => state.assignments[id] && state.assignments[id] !== type)) {
    throw new Error('Assigned unit types cannot be changed after phases begin.');
  }
  const assignments = { ...state.assignments };
  for (const id of ids) assignments[id] = type;
  await combat.setFlag(SYSTEM_ID, 'phases', { ...state, assignments });
}

/** Advance all units of one type together, with the rules' phase-start ordering. */
export async function advanceUnitPhase(combat: Combat): Promise<void> {
  return withTurnLock(() => advanceUnitPhaseLocked(combat));
}

async function advanceUnitPhaseLocked(combat: Combat): Promise<void> {
  requireGM(combat);
  const state = phaseState(combat);
  if (!state || !state.types.length) throw new Error('Configure unit types first.');
  if (state.blocked) throw new Error('The previous phase was interrupted; resolve it before advancing.');
  const combatants = units(combat);
  if (!combatants.length || combatants.some(entry => !state.types.includes(state.assignments[entry.id] ?? ''))) {
    throw new Error('Assign every unit in the encounter to a unit type first.');
  }
  const actors = new Map<string, Actor>();
  const actorTypes = new Map<string, string>();
  for (const entry of combatants) {
    const actor = entry.actor!;
    const type = state.assignments[entry.id]!;
    if (actorTypes.has(actor.uuid) && actorTypes.get(actor.uuid) !== type) {
      throw new Error('Linked copies of the same unit cannot belong to different unit types.');
    }
    actors.set(actor.uuid, actor);
    actorTypes.set(actor.uuid, type);
  }
  if (state.index < 0 && Array.from(actors.values()).some(actor =>
    statusEffects(actor).some(effect => statusFlags(effect)?.phaseOwner != null)
  )) {
    throw new Error('Clear phase-owned statuses before starting custom phases, then reapply them after the first phase begins.');
  }

  const occupied = new Set(combatants.filter(entry => !isCarried(entry.token!)).map(entry => state.assignments[entry.id]!));
  if (!occupied.size) throw new Error('No units are currently on the battlefield.');
  let index = state.index;
  let round = state.index < 0 ? 1 : state.round;
  do {
    index = (index + 1) % state.types.length;
    if (index === 0 && state.index >= 0) round += 1;
  } while (!occupied.has(state.types[index]!));
  const next: PhaseState = { ...state, index, round, activationRequired: true };
  const type = state.types[index]!;
  const members = Array.from(actors.entries())
    .filter(([id]) => actorTypes.get(id) === type && combatants.some(entry =>
      entry.actor?.uuid === id && !isCarried(entry.token!))).map(([, actor]) => actor);
  const notes = new Map<string, { entries: string[]; hidden: boolean }>();
  const isHidden = (actor: Actor): boolean => combatants.some(entry =>
    entry.actor?.uuid === actor.uuid && (entry.hidden || entry.token?.hidden));
  const record = (actor: Actor, entries: string[], source = actor): void => {
    if (!entries.length) return;
    const previous = notes.get(actor.uuid);
    notes.set(actor.uuid, { entries: [...(previous?.entries ?? []), ...entries],
      hidden: !!previous?.hidden || isHidden(actor) || isHidden(source) });
  };

  if (state.index < 0) await lockEncounterSupports(combat);
  await combat.setFlag(SYSTEM_ID, 'phases', { ...next, blocked: true });
  if (state.index < 0) await resetMapCharge(combat);
  await expireKnockouts(combat, type, round);
  for (const actor of actors.values()) await expireDeferredKO(actor, combat, type, round);
  if (state.index >= 0) {
    await onPhaseEnd(combat, actors.values(), state.types[state.index]!, state.round);
    await expireBossStagger(combat, actors.values(), state.types[state.index]!, state.round);
  }
  for (const actor of actors.values()) await clearPhaseSkillBuffs(actor, combat.id, 'phaseStart', type);
  for (const actor of members) record(actor, await runPositivePhaseStart(actor, combat));
  const skillNotes = await onPhaseStart(combat, state.assignments, type);
  for (const note of skillNotes) record(note.actor, [note.text], note.source);
  for (const actor of actors.values()) {
    const expired = await advanceStatusPhase(actor, `phase:${type}`);
    if (expired.length) record(actor, [`recovered from ${expired.join(', ')}`]);
  }
  for (const actor of members) record(actor, await runNegativePhaseStart(actor, combat));
  await advanceUtilityPhase(combat, type);
  for (const [id, note] of notes) {
    const actor = actors.get(id)!;
    await ChatMessage.create({
      content: `<p class="hol-chat-line"><strong>${escapeHtml(actor.name)}</strong>: ${note.entries.map(escapeHtml).join('; ')}.</p>`,
      ...(note.hidden ? { whisper: [game.users.activeGM!.id] } : {})
    });
  }
  await combat.setFlag(SYSTEM_ID, 'phases', { ...next, blocked: false });
}

/** A GM acknowledges that an interrupted phase was resolved manually. */
export async function resumeUnitPhases(combat: Combat): Promise<void> {
  return withTurnLock(() => resumeUnitPhasesLocked(combat));
}

async function resumeUnitPhasesLocked(combat: Combat): Promise<void> {
  requireGM(combat);
  const state = phaseState(combat);
  if (!state?.blocked) throw new Error('There is no interrupted phase to resume.');
  await combat.setFlag(SYSTEM_ID, 'phases', { ...state, blocked: false });
}

export async function promptUnitTypes(combat: Combat | null = game.combat): Promise<void> {
  requireGM(combat);
  const initial = phaseState(combat)?.types.join('\n') ?? 'Player\nPartner\nEnemy\nOther';
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Encounter Unit Types' },
    content: `<p>Enter one unit type per line, in phase order.</p><textarea name="types" rows="6">${escapeHtml(initial)}</textarea>`,
    ok: { label: 'Save', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('types') as HTMLTextAreaElement).value }
  });
  if (typeof value !== 'string') return;
  await configureUnitTypes(combat, value.split(/\r?\n/).filter(line => line.trim()));
  ui.notifications?.info('Unit types saved. Select tokens and assign their type.');
}

export async function promptAssignUnitType(): Promise<void> {
  const combat = game.combat;
  requireGM(combat);
  const state = phaseState(combat);
  if (!state) throw new Error('Configure unit types first.');
  const selected = canvas?.tokens?.controlled ?? [];
  const ids = units(combat).filter(entry => selected.some(token => token.document.uuid === entry.token?.uuid))
    .map(entry => entry.id);
  if (!ids.length) throw new Error('Select one or more units in the encounter.');
  const options = state.types.map((type, i) => `<option value="${i}">${escapeHtml(type)}</option>`).join('');
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Assign Unit Type' },
    content: `<p>Assign ${ids.length} selected unit(s).</p><select name="type">${options}</select>`,
    ok: { label: 'Assign', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('type') as HTMLSelectElement).value }
  });
  if (typeof value !== 'string') return;
  const type = state.types[Number(value)];
  if (!type) throw new Error('Select a valid unit type.');
  await assignUnitType(combat, ids, type);
  ui.notifications?.info(`Assigned ${ids.length} unit(s) to ${type}.`);
}
