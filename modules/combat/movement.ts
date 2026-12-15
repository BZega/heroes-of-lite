import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost, TERRAIN } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { queueTokenTerrain, terrainAtPosition } from '../automation/terrain.ts';
import { activeUnit, availableWholeAction, halfActionsUsed, spentWholeAction } from './actionState.ts';
import { phaseRound, phaseState } from './phaseState.ts';
import { withTurnLock } from './turnLock.ts';
import { requestMovement } from './authority.ts';
import { assertRescueAvailable, rescueState } from './rescueState.ts';
import { isRescuePlacement } from './rescue.ts';
import { isSkillPlacement } from './skillMovement.ts';

interface MovementBudget {
  encounterId: string;
  round: number;
  type: string;
  used: number;
  canterUsed: number;
}

interface ResolvedMovement {
  budget: MovementBudget;
  cost: number;
  destination: MovementWaypoint;
}

const resolved = new WeakMap<TokenDocument, ResolvedMovement>();

export function movementState(token: Token): {
  tracked: boolean; used: number; total: number; remaining: number; reason: string;
  canter: boolean; turnKey: string; budget: MovementBudget | null;
} {
  const profile = buildUnitProfile(token.actor!, { weaponTags, rescuing: !!rescueState(token.document).carrying });
  const combat = game.combat;
  const total = profile.derived.move;
  if (!combat || phaseRound(combat) < 1 || (combat.scene && combat.scene.id !== token.document.parent?.id)) {
    return { tracked: false, used: 0, total, remaining: total, reason: '', canter: false, turnKey: '', budget: null };
  }
  const state = phaseState(combat);
  const combatant = combat.combatants.find(entry => entry.token?.uuid === token.document.uuid);
  const type = state && combatant ? state.assignments[combatant.id] ?? '' : 'legacy';
  const round = phaseRound(combat);
  let budget: MovementBudget = { encounterId: combat.id, round, type, used: 0, canterUsed: 0 };
  const previous = token.document.flags?.[SYSTEM_ID]?.movement;
  if (previous !== undefined) {
    if (!previous || typeof previous !== 'object') throw new Error('Invalid movement budget; the GM must correct the token flag.');
    const data = previous as Partial<MovementBudget>;
    if (typeof data.encounterId !== 'string' || !Number.isInteger(data.round) || typeof data.type !== 'string'
      || !Number.isInteger(data.used) || Number(data.used) < 0
      || !Number.isInteger(data.canterUsed) || Number(data.canterUsed) < 0) {
      throw new Error('Invalid movement budget; the GM must correct the token flag.');
    }
    if (data.encounterId === combat.id && data.round === round && data.type === type) budget = data as MovementBudget;
  }
  let reason = '';
  let canter = false;
  try {
    assertRescueAvailable(token.document);
    if (!combatant) throw new Error('Add this unit to the encounter before moving.');
    if (profile.currentHP <= 0) throw new Error('A defeated unit cannot move.');
    if (profile.status.blocksMove) throw new Error('This unit cannot move while Shocked.');
    if (state) {
      availableWholeAction(token, false, true, true);
      if (spentWholeAction(combatant, round, type)) {
        if (!profile.skills.has('canter')) throw new Error('Movement ends when this unit spends its actions.');
        canter = true;
      } else if (halfActionsUsed(token, true) > 0) {
        throw new Error('Finish moving before using actions.');
      }
      if (state.activationRequired && activeUnit(combat)?.id !== combatant.id) throw new Error('Activate this unit before moving.');
    } else if (combat.combatant?.id !== combatant.id) {
      throw new Error('This unit cannot move outside its turn.');
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : 'Movement availability could not be determined.';
  }
  const allowance = canter ? 2 : total;
  const used = canter ? budget.canterUsed : budget.used;
  const remaining = profile.status.blocksMove ? 0 : Math.max(0, allowance - used);
  return { tracked: true, used, total: allowance, remaining, reason, canter,
    turnKey: `${combat.id}:${round}:${type}`, budget };
}

/** Walk every crossed square, including intermediate squares on long ruler segments. */
export function movementCost(token: TokenDocument, path: MovementWaypoint[], snapped = true): number {
  if (path.length < 2 || path.length > 2048 || path.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
    throw new Error('Invalid movement path.');
  }
  const scene = token.parent;
  const size = scene?.grid.size ?? 0;
  if (size <= 0 || (scene?.grid.type !== undefined && scene.grid.type !== 1)) {
    throw new Error('Movement automation requires a square-grid scene.');
  }
  const profile = buildUnitProfile(token.actor!, { weaponTags });
  const costAt = (x: number, y: number): number => {
    const key = terrainAtPosition(scene, { x: (x + 0.5 - token.width / 2) * size,
      y: (y + 0.5 - token.height / 2) * size }, token);
    const result = terrainMoveCost(key, profile);
    if (!result.passable) throw new Error(`${token.name} cannot cross ${TERRAIN[key]!.label}.`);
    return result.cost;
  };
  let cost = 0;
  let spaces = 0;
  for (let i = 1; i < path.length; i++) {
    const from = path[i - 1]!;
    const to = path[i]!;
    if (snapped && (![to.x - from.x, to.y - from.y].every(delta => Math.abs(delta / size - Math.round(delta / size)) < 1e-6))) {
      throw new Error('Use grid-snapped movement during combat.');
    }
    const sx = from.x / size + token.width / 2;
    const sy = from.y / size + token.height / 2;
    const ex = to.x / size + token.width / 2;
    const ey = to.y / size + token.height / 2;
    let x = Math.floor(sx);
    let y = Math.floor(sy);
    const endX = Math.floor(ex);
    const endY = Math.floor(ey);
    const dx = Math.sign(ex - sx);
    const dy = Math.sign(ey - sy);
    const stepX = dx ? 1 / Math.abs(ex - sx) : Infinity;
    const stepY = dy ? 1 / Math.abs(ey - sy) : Infinity;
    let tx = dx ? (dx > 0 ? x + 1 - sx : sx - x) * stepX : Infinity;
    let ty = dy ? (dy > 0 ? y + 1 - sy : sy - y) * stepY : Infinity;
    while (x !== endX || y !== endY) {
      if (++spaces > 10000) throw new Error('The movement path is too long.');
      const crossX = x !== endX && (y === endY || tx <= ty + 1e-9);
      const crossY = y !== endY && (x === endX || ty <= tx + 1e-9);
      if (crossX && crossY) {
        costAt(x + dx, y);
        costAt(x, y + dy);
      }
      if (crossX) { x += dx; tx += stepX; }
      if (crossY) { y += dy; ty += stepY; }
      cost += costAt(x, y) + Number(crossX && crossY);
    }
  }
  return cost;
}

function validateMovement(token: Token, path: MovementWaypoint[]): { cost: number; budget: MovementBudget | null; turnKey: string } {
  assertRescueAvailable(token.document);
  const state = movementState(token);
  if (state.tracked && state.reason) throw new Error(state.reason);
  const first = path[0];
  if (!first || first.x !== token.document.x || first.y !== token.document.y) {
    throw new Error('The unit has moved since this request. Retry from its current position.');
  }
  const cost = movementCost(token.document, path, state.tracked);
  if (state.tracked && cost > state.remaining) {
    throw new Error(`Not enough movement: this path costs ${cost}, with ${state.remaining} remaining (${state.used}/${state.total} used).`);
  }
  const budget = state.budget ? { ...state.budget,
    [state.canter ? 'canterUsed' : 'used']: state.used + cost } : null;
  return { cost, budget, turnKey: state.turnKey };
}

export async function resolveAuthoritativeMovement(
  token: Token, path: MovementWaypoint[], turnKey: string, requester: GameUser
): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve movement.');
    if (token.actor?.type !== 'unit' || !token.actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
    const move = validateMovement(token, path);
    if (!move.budget || move.turnKey !== turnKey) throw new Error('The encounter turn changed. Retry the movement.');
    resolved.set(token.document, { cost: move.cost, budget: move.budget, destination: path[path.length - 1]! });
    try {
      if (!await token.document.move(path)) throw new Error('Foundry rejected the movement; no movement was spent.');
      await queueTokenTerrain(token.document);
    } finally {
      resolved.delete(token.document);
    }
  });
}

function reportFailure(error: unknown): void {
  console.error('HoL | Movement failed:', error);
  ui.notifications?.warn(error instanceof Error ? error.message : 'Movement failed. See the console.');
}

function tokenObject(document: TokenDocument): Token {
  const token = canvas?.tokens?.placeables.find(entry => entry.document.uuid === document.uuid);
  if (!token) throw new Error('The moving unit must be on the active scene.');
  return token;
}

export function registerMovementAutomation(): void {
  Hooks.on('preMoveToken', (document: TokenDocument, movement: TokenMovementData) => {
    if (document.actor?.type !== 'unit') return;
    if (isRescuePlacement(document, movement.destination) || isSkillPlacement(document, movement.destination)) return;
    const path = [movement.origin, ...movement.passed.waypoints, movement.destination]
      .filter((point, index, points) => !index || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y);
    if (path.length < 2) return;
    try {
      const token = tokenObject(document);
      const move = validateMovement(token, path);
      const approved = resolved.get(document);
      if (approved && game.users.activeGM?.isSelf) {
        const end = path[path.length - 1]!;
        if (move.cost !== approved.cost || end.x !== approved.destination.x || end.y !== approved.destination.y) {
          throw new Error('Foundry changed the movement path. Use shorter ruler waypoints and retry.');
        }
        return;
      }
      if (!move.budget) return;
      void requestMovement(token, path, move.turnKey).catch(reportFailure);
      return false;
    } catch (error) {
      reportFailure(error);
      return false;
    }
  });
  Hooks.on('preUpdateToken', (document: TokenDocument, changes: Record<string, unknown>, operation: { movement?: unknown }) => {
    if (document.actor?.type !== 'unit' || !('x' in changes || 'y' in changes)) return;
    if ((changes.x ?? document.x) === document.x && (changes.y ?? document.y) === document.y) return;
    const destination = { x: Number(changes.x ?? document.x), y: Number(changes.y ?? document.y) };
    if (isRescuePlacement(document, destination) || isSkillPlacement(document, destination)) return;
    try {
      const token = tokenObject(document);
      assertRescueAvailable(document);
      if (document.flags?.[SYSTEM_ID]?.postCombatMovement != null) changes[`flags.${SYSTEM_ID}.postCombatMovement`] = null;
      const approved = resolved.get(document);
      if (approved && game.users.activeGM?.isSelf) {
        if ((changes.x ?? document.x) !== approved.destination.x || (changes.y ?? document.y) !== approved.destination.y) {
          throw new Error('Foundry changed the movement destination. Retry the movement.');
        }
        changes[`flags.${SYSTEM_ID}.movement`] = approved.budget;
        return;
      }
      // Combat position updates cannot bypass approval by skipping native movement.
      if (operation.movement !== false && !movementState(token).tracked) return;
      const path = [{ x: document.x, y: document.y },
        { x: Number(changes.x ?? document.x), y: Number(changes.y ?? document.y) }];
      const move = validateMovement(token, path);
      if (!move.budget) return;
      void requestMovement(token, path, move.turnKey).catch(reportFailure);
      return false;
    } catch (error) {
      reportFailure(error);
      return false;
    }
  });
}
