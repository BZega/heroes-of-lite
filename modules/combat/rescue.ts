import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { queueTokenTerrain } from '../automation/terrain.ts';
import { tokenDocumentDistance } from './apply.ts';
import { onBeforeAction, alliedTypes } from './skillLifecycle.ts';
import { halfActionsUsed, spendHalfAction, spendWholeAction } from './actionState.ts';
import { phaseRound, phaseState, unitPhase } from './phaseState.ts';
import { carriedUnit, isCarried, rescueState } from './rescueState.ts';
import { withTurnLock } from './turnLock.ts';
import type { CombatContext } from '../../types/hol.ts';
import { adjacentPoints, landingError } from './placement.ts';

export type RescueAction = 'rescue' | 'drop' | 'take';
const placements = new WeakMap<TokenDocument, Point>();

export function rescueTurnKey(token: TokenDocument): string {
  const combat = game.combat;
  if (!combat || (combat.scene && combat.scene.id !== token.parent?.id)) return '';
  return `${combat.id}:${phaseRound(combat)}:${phaseState(combat)?.index ?? -1}`;
}

export function rescueCombatContext(attacker: TokenDocument, defender: TokenDocument): CombatContext {
  const penalty = (token: TokenDocument): boolean => {
    const passenger = carriedUnit(token);
    if (!passenger) return false;
    const profile = buildUnitProfile(token.actor!, { weaponTags });
    const held = buildUnitProfile(passenger.actor!, { weaponTags });
    return !profile.skills.has('savior')
      && !(profile.skills.has('shining-armor') && held.currentHP <= held.totals.hp / 4);
  };
  return { attackerRescuing: !!carriedUnit(attacker), defenderRescuing: !!carriedUnit(defender),
    attackerRescuePenalty: penalty(attacker), defenderRescuePenalty: penalty(defender) };
}

export function isRescuePlacement(token: TokenDocument, position: Point): boolean {
  const approved = placements.get(token);
  return !!approved && approved.x === position.x && approved.y === position.y && !!game.users.activeGM?.isSelf;
}

function sameScene(a: TokenDocument, b: TokenDocument): Scene {
  if (!a.parent || a.parent.id !== b.parent?.id) throw new Error('Both units must be on the same scene.');
  return a.parent;
}

function requireCapacity(carrier: TokenDocument, passenger: TokenDocument): void {
  if (!carrier.actor || passenger.actor?.type !== 'unit' || carrier.actor.uuid === passenger.actor.uuid) {
    throw new Error('Choose a different unit to rescue.');
  }
  const a = buildUnitProfile(carrier.actor, { weaponTags });
  const b = buildUnitProfile(passenger.actor, { weaponTags });
  if (a.derived.aid <= b.derived.con) throw new Error(`Aid ${a.derived.aid} must be greater than ${passenger.name}'s Con ${b.derived.con}.`);
  if (rescueState(passenger).carrying) throw new Error('A unit carrying someone cannot itself be rescued.');
}

function allied(a: TokenDocument, b: TokenDocument): boolean {
  const first = unitPhase(game.combat, a);
  const second = unitPhase(game.combat, b);
  return first && second ? alliedTypes(first.slice(6), second.slice(6)) : a.disposition === b.disposition;
}

function escapeHtml(text: string): string {
  const element = document.createElement('span');
  element.textContent = text;
  return element.innerHTML;
}

async function announce(carrier: TokenDocument, passenger: TokenDocument, text: string, hidden: boolean, suffix = ''): Promise<void> {
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ token: carrier }),
    content: `<p class="hol-chat-line"><strong>${escapeHtml(carrier.name)}</strong> ${text} <strong>${escapeHtml(passenger.name)}</strong>${suffix}.</p>`,
    ...(hidden ? { whisper: [game.users.activeGM!.id] } : {})
  });
}

async function updateRescueTokens(scene: Scene, updates: Record<string, unknown>[], operation?: Record<string, unknown>): Promise<void> {
  const updated = await scene.updateEmbeddedDocuments('Token', updates, operation);
  if (updated.length !== updates.length) {
    throw new Error('Rescue was interrupted. The GM must check the carrying links and spent actions before retrying.');
  }
}

function validDrop(carrier: TokenDocument, passenger: TokenDocument, point: Point): boolean {
  const scene = sameScene(carrier, passenger);
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const size = scene.grid.size;
  if (size <= 0 || (scene.grid.type !== undefined && scene.grid.type !== 1)) throw new Error('Rescue placement requires a square-grid scene.');
  const at = { x: point.x, y: point.y, width: passenger.width, height: passenger.height };
  if (tokenDocumentDistance(carrier, { ...at, parent: scene }) !== 1) return false;
  if ([point.x - carrier.x, point.y - carrier.y].some(delta => Math.abs(delta / size - Math.round(delta / size)) > 1e-6)) return false;
  if (landingError(passenger, point)) return false;
  const destination = { x: point.x + passenger.width * size / 2, y: point.y + passenger.height * size / 2 };
  return !carrier.object?.checkCollision(destination, { type: 'move', mode: 'any' });
}

export function rescueDropSpaces(carrier: TokenDocument): Point[] {
  const passenger = carriedUnit(carrier);
  if (!passenger || !carrier.parent) return [];
  return adjacentPoints(carrier, passenger).filter(point => validDrop(carrier, passenger, point));
}

async function release(carrier: TokenDocument, point: Point, automatic: boolean): Promise<void> {
  const passenger = carriedUnit(carrier);
  if (!passenger || !carrier.parent) throw new Error('This unit is not carrying anyone.');
  const previous = rescueState(passenger);
  const combat = game.combat && (!game.combat.scene || game.combat.scene.id === carrier.parent.id) ? game.combat : null;
  const state = phaseState(combat);
  const round = combat ? phaseRound(combat) : 0;
  const entry = combat?.combatants.find(member => member.token?.uuid === passenger.uuid);
  // Keep the combatant document, identity, assignment and ordering throughout rescue.
  if (entry && combat && round > 0) {
    await entry.update({
      [`flags.${SYSTEM_ID}.wholeAction`]: { round, type: state?.assignments[entry.id] ?? 'legacy' },
      [`flags.${SYSTEM_ID}.endedTurn`]: { round, type: state?.assignments[entry.id] ?? 'legacy' }
    });
  }
  placements.set(passenger, point);
  try {
    await updateRescueTokens(carrier.parent, [
      { _id: carrier.id, [`flags.${SYSTEM_ID}.rescue`]: null },
      { _id: passenger.id, x: point.x, y: point.y, elevation: carrier.elevation,
        hidden: previous.previousHidden ?? false, [`flags.${SYSTEM_ID}.rescue`]: null,
        [`flags.${SYSTEM_ID}.rescueRecovery`]: entry && combat && round > 0 ? { encounterId: combat.id, round } : null }
    ], { movement: false });
  } finally { placements.delete(passenger); }
  await queueTokenTerrain(passenger);
  await announce(carrier, passenger, automatic ? 'fell and automatically dropped' : 'dropped', !!carrier.hidden || !!previous.previousHidden);
}

export function validateRescueAction(token: Token, target: Token | null, action: RescueAction, position?: Point): TokenDocument {
  const carrier = token.document;
  if (action === 'drop') {
    const passenger = carriedUnit(carrier);
    if (!passenger) throw new Error('This unit is not carrying anyone.');
    if (!position || !validDrop(carrier, passenger, position)) throw new Error('Choose a free, passable adjacent square to drop the unit.');
    return passenger;
  }
  if (!target || target.actor?.type !== 'unit' || target.document.uuid === carrier.uuid) {
    throw new Error(action === 'take' ? 'Target an adjacent ally carrying a unit.' : 'Target an adjacent unit to rescue.');
  }
  sameScene(carrier, target.document);
  if (isCarried(carrier) || isCarried(target.document)) throw new Error('A carried unit is not on the battlefield.');
  if (carriedUnit(carrier)) throw new Error('This unit is already carrying someone.');
  if (tokenDocumentDistance(carrier, target.document) !== 1) throw new Error('The target must be adjacent.');
  let passenger = target.document;
  if (action === 'take') {
    if (!allied(carrier, target.document)) throw new Error('Take requires an allied carrier.');
    const carried = carriedUnit(target.document);
    if (!carried) throw new Error('The targeted ally is not carrying anyone.');
    passenger = carried;
    if ((phaseState(game.combat)?.index ?? -1) >= 0 && halfActionsUsed(token) >= 2) throw new Error('No half actions remain.');
  }
  requireCapacity(carrier, passenger);
  const combat = game.combat;
  if (combat && phaseRound(combat) > 0 && !combat.combatants.some(entry => entry.token?.uuid === passenger.uuid)) {
    throw new Error('Add the rescued unit to this encounter first.');
  }
  if ((phaseState(combat)?.index ?? -1) >= 0 && !unitPhase(combat, passenger)) {
    throw new Error('Assign the rescued unit to an encounter phase first.');
  }
  return passenger;
}

export async function resolveAuthoritativeRescue(
  token: Token, target: Token | null, action: RescueAction, requester: GameUser, position?: Point, turnKey = rescueTurnKey(token.document)
): Promise<void> {
  return withTurnLock(async () => {
    if (rescueTurnKey(token.document) !== turnKey) throw new Error('The encounter turn changed. Retry the rescue action.');
    onBeforeAction(token, requester);
    if (action !== 'drop' && !requester.isGM && !Array.from(requester.targets).some(entry => entry.document.uuid === target?.document.uuid)) {
      throw new Error('Target the unit before using Rescue or Take.');
    }
    const passenger = validateRescueAction(token, target, action, position);
    if (action === 'take') {
      if ((phaseState(game.combat)?.index ?? -1) >= 0) await spendHalfAction(token);
    } else await spendWholeAction(token);
    if (action === 'drop') {
      await release(token.document, position!, false);
      return;
    }
    const scene = token.document.parent!;
    const hidden = !!token.document.hidden || !!target!.document.hidden
      || (action === 'take' && !!rescueState(passenger).previousHidden);
    const updates: Record<string, unknown>[] = [
      { _id: token.id, [`flags.${SYSTEM_ID}.rescue`]: { carrying: passenger.id } },
      { _id: passenger.id, hidden: true, [`flags.${SYSTEM_ID}.rescue`]: {
        carriedBy: token.id, previousHidden: action === 'take' ? rescueState(passenger).previousHidden ?? false : !!passenger.hidden
      } }
    ];
    if (action === 'take') updates.push({ _id: target!.id, [`flags.${SYSTEM_ID}.rescue`]: null });
    await updateRescueTokens(scene, updates);
    await announce(token.document, passenger, action === 'take' ? 'took' : 'rescued', hidden,
      action === 'take' ? ` from ${escapeHtml(target!.name)}` : '');
  });
}

export async function autoDropRescuedUnit(carrier: TokenDocument): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve automatic drops.');
    if (!carriedUnit(carrier) || !carrier.actor || buildUnitProfile(carrier.actor, { weaponTags }).currentHP > 0) return;
    const point = rescueDropSpaces(carrier)[0];
    if (!point) ui.notifications?.warn(`${carrier.name} has no free adjacent space. The rescued unit is being placed on the fallen rescuer's space.`);
    await release(carrier, point ?? { x: carrier.x, y: carrier.y }, true);
  });
}

export function registerRescueAutomation(): void {
  const report = (error: unknown): void => {
    console.error('HoL | Rescue failed:', error);
    ui.notifications?.error(error instanceof Error ? error.message : 'Rescue failed. See the console.');
  };
  Hooks.on('updateToken', (_token: TokenDocument, changes: Record<string, unknown>) => {
    const flags = changes.flags as DocumentFlags | undefined;
    if (Object.hasOwn(changes, `flags.${SYSTEM_ID}.rescue`) || Object.hasOwn(flags?.[SYSTEM_ID] ?? {}, 'rescue')) {
      void ui.combat?.render({ force: true }).catch(report);
    }
  });
  Hooks.on('updateActor', (actor: Actor) => {
    if (!game.users.activeGM?.isSelf || actor.type !== 'unit' || buildUnitProfile(actor, { weaponTags }).currentHP > 0) return;
    for (const scene of game.scenes) {
      for (const token of scene.tokens) {
        if (token.actor?.uuid === actor.uuid && rescueState(token).carrying) void autoDropRescuedUnit(token).catch(report);
      }
    }
  });
  Hooks.on('canvasReady', () => {
    if (!game.users.activeGM?.isSelf) return;
    for (const token of canvas?.scene?.tokens ?? []) {
      if (rescueState(token).carrying) void autoDropRescuedUnit(token).catch(report);
    }
  });
  Hooks.on('preDeleteToken', (token: TokenDocument) => {
    if (!rescueState(token).carrying && !isCarried(token)) return;
    ui.notifications?.warn('Drop the rescued unit before deleting either token.');
    return false;
  });
}
