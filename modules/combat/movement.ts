import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost, TERRAIN } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { queueTokenTerrain, terrainAtCell } from '../automation/terrain.ts';
import { activeUnit, availableWholeAction, halfActionsUsed, spentWholeAction } from './actionState.ts';
import { phaseRound, phaseState, unitPhase } from './phaseState.ts';
import { withTurnLock } from './turnLock.ts';
import { requestMovement } from './authority.ts';
import { assertRescueAvailable, isCarried, rescueState } from './rescueState.ts';
import { isRescuePlacement } from './rescue.ts';
import { isSkillPlacement } from './skillMovement.ts';
import { blocksSpace } from '../mapObjects/state.ts';
import { isLivingActor, isLivingProfile, hunterGraspActive } from '../personalSkills.ts';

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

function isEnemyUnit(a: TokenDocument, b: TokenDocument): boolean {
  const first = unitPhase(game.combat, a)?.slice(6).toLowerCase();
  const second = unitPhase(game.combat, b)?.slice(6).toLowerCase();
  if (first && second) return !(first === second
    || (['player', 'partner'].includes(first) && ['player', 'partner'].includes(second)));
  return a.disposition !== b.disposition;
}

function isCarriedForMovement(token: TokenDocument): boolean {
  return isCarried(token);
}

function gridDistance(a: Pick<TokenDocument, 'x' | 'y' | 'width' | 'height'>,
  b: Pick<TokenDocument, 'x' | 'y' | 'width' | 'height'>, size: number): number {
  const ax = a.x / size, ay = a.y / size, bx = b.x / size, by = b.y / size;
  const dx = Math.max(0, Math.max(ax - (bx + b.width - 1), bx - (ax + a.width - 1)));
  const dy = Math.max(0, Math.max(ay - (by + b.height - 1), by - (ay + a.height - 1)));
  return Math.round(dx + dy);
}

export function movementState(token: Token): {
  tracked: boolean; used: number; total: number; remaining: number; reason: string;
  canter: boolean; turnKey: string; budget: MovementBudget | null;
} {
  const profile = buildUnitProfile(token.actor!, { weaponTags, rescuing: !!rescueState(token.document).carrying });
  const combat = game.combat;
  const hunterGrasp = hunterGraspActive(token.actor!);
  const total = Math.max(0, profile.derived.move - (hunterGrasp ? 2 : 0));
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
    if (!isLivingProfile(profile)) throw new Error('A defeated unit cannot move.');
    if (profile.status.blocksMove) throw new Error('This unit cannot move while Shocked.');
    if (state) {
      availableWholeAction(token, false, true, true);
      if (spentWholeAction(combatant, round, type)) {
        if (!profile.skills.has('canter') || hunterGrasp
          || profile.equipped?.tags.has('override:canter:disable')) {
          throw new Error('Movement ends when this unit spends its actions.');
        }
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

/** Validate each crossed square and truncate movement at the first active Obstruct. */
function analyzeMovement(token: TokenDocument, path: MovementWaypoint[], snapped = true): {
  cost: number; path: MovementWaypoint[]; stoppedByObstruct: boolean;
} {
  if (path.length < 2 || path.length > 2048 || path.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
    throw new Error('Invalid movement path.');
  }
  const scene = token.parent;
  const size = scene?.grid.size ?? 0;
  if (size <= 0 || (scene?.grid.type !== undefined && scene.grid.type !== 1)) {
    throw new Error('Movement automation requires a square-grid scene.');
  }
  const profile = buildUnitProfile(token.actor!, { weaponTags });
  const width = Math.max(1, Math.round(token.width));
  const height = Math.max(1, Math.round(token.height));
  const pass = profile.skills.has('pass');
  const obstructionProfiles = new Map<string, ReturnType<typeof buildUnitProfile>>();
  const unitBlockError = (x: number, y: number, endpoint: boolean): string => {
    const position = { x: (x - Math.floor(width / 2)) * size, y: (y - Math.floor(height / 2)) * size };
    for (const other of scene?.tokens ?? []) {
      if (other.id === token.id || isCarriedForMovement(other)) continue;
      if (other.actor?.type === 'mapObject' && !blocksSpace(other)) continue;
      const overlap = position.x < other.x + other.width * size
        && position.x + width * size > other.x && position.y < other.y + other.height * size
        && position.y + height * size > other.y;
      if (!overlap) continue;
      if (other.actor?.type === 'mapObject' && blocksSpace(other)) {
        return 'An intact cracked wall blocks this path.';
      }
      const unit = other.actor?.type === 'unit';
      if (endpoint || !unit) return 'The destination is occupied.';
      if (!isLivingActor(other.actor!)) continue;
      if (!pass && isEnemyUnit(token, other)) return 'An opposing unit blocks this path.';
    }
    return '';
  };
  const terrainAt = (x: number, y: number): { key: string; cost: number } => {
    const key = terrainAtCell(scene, { x: x * size, y: y * size }, token);
    const result = terrainMoveCost(key, profile);
    if (!result.passable) throw new Error(`${token.name} cannot cross ${TERRAIN[key]!.label}.`);
    return { key, cost: result.cost };
  };
  const checkFootprint = (x: number, y: number): void => {
    const left = x - Math.floor(width / 2);
    const top = y - Math.floor(height / 2);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) terrainAt(left + dx, top + dy);
  };
  const obstructedStep = (fromX: number, fromY: number, toX: number, toY: number): boolean => {
    if (pass) return false;
    const moving = { ...token, x: (toX - Math.floor(width / 2)) * size,
      y: (toY - Math.floor(height / 2)) * size } as TokenDocument;
    const previous = { ...token, x: (fromX - Math.floor(width / 2)) * size,
      y: (fromY - Math.floor(height / 2)) * size } as TokenDocument;
    for (const other of scene?.tokens ?? []) {
      if (other.id === token.id || other.actor?.type !== 'unit' || isCarriedForMovement(other)
        || !isLivingActor(other.actor!) || !isEnemyUnit(token, other)) continue;
      let defender = obstructionProfiles.get(other.id);
      if (!defender) {
        defender = buildUnitProfile(other.actor!, { weaponTags });
        obstructionProfiles.set(other.id, defender);
      }
      if (!defender.skills.has('obstruct') || defender.currentHP < defender.totals.hp / 2) continue;
      if (gridDistance(moving, other, size) <= 1 && gridDistance(previous, other, size) > 1) return true;
    }
    return false;
  };
  let cost = 0;
  let spaces = 0;
  let stoppedByObstruct = false;
  const resolvedPath: MovementWaypoint[] = [path[0]!];
  movement: for (let i = 1; i < path.length; i++) {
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
        checkFootprint(x + dx, y);
        checkFootprint(x, y + dy);
        const sideA = unitBlockError(x + dx, y, false);
        const sideB = unitBlockError(x, y + dy, false);
        if (sideA || sideB) throw new Error(sideA || sideB);
      }
      const previousX = x, previousY = y;
      if (crossX) { x += dx; tx += stepX; }
      if (crossY) { y += dy; ty += stepY; }
      const endpoint = i === path.length - 1 && x === endX && y === endY;
      const blocked = unitBlockError(x, y, endpoint);
      if (blocked) throw new Error(blocked);
      const obstructed = obstructedStep(previousX, previousY, x, y);
      const entered: Array<{ x: number; y: number }> = [];
      const left = x - Math.floor(width / 2);
      const top = y - Math.floor(height / 2);
      if (crossX) {
        const edgeX = left + (dx > 0 ? width - 1 : 0);
        for (let offset = 0; offset < height; offset++) entered.push({ x: edgeX, y: top + offset });
      }
      if (crossY) {
        const edgeY = top + (dy > 0 ? height - 1 : 0);
        for (let offset = 0; offset < width; offset++) entered.push({ x: left + offset, y: edgeY });
      }
      const cells = [...new Map(entered.map(cell => [`${cell.x},${cell.y}`, cell])).values()];
      const costs = cells.map(cell => terrainAt(cell.x, cell.y).cost);
      cost += Math.max(1, costs.filter(value => value > 1).reduce((sum, value) => sum + value, 0))
        + Number(crossX && crossY);
      if (obstructed) {
        stoppedByObstruct = true;
        const stop = endpoint ? to : { x: (x - Math.floor(width / 2)) * size,
          y: (y - Math.floor(height / 2)) * size };
        const last = resolvedPath.at(-1)!;
        if (last.x !== stop.x || last.y !== stop.y) resolvedPath.push(stop);
        break movement;
      }
    }
    const last = resolvedPath.at(-1)!;
    if (last.x !== to.x || last.y !== to.y) resolvedPath.push(to);
  }
  return { cost, path: resolvedPath, stoppedByObstruct };
}

/** Walk every crossed square, including intermediate squares on long ruler segments. */
export function movementCost(token: TokenDocument, path: MovementWaypoint[], snapped = true): number {
  return analyzeMovement(token, path, snapped).cost;
}

function validateMovement(token: Token, path: MovementWaypoint[]): {
  cost: number; path: MovementWaypoint[]; stoppedByObstruct: boolean;
  budget: MovementBudget | null; turnKey: string;
} {
  assertRescueAvailable(token.document);
  const state = movementState(token);
  if (state.tracked && state.reason) throw new Error(state.reason);
  const first = path[0];
  if (!first || first.x !== token.document.x || first.y !== token.document.y) {
    throw new Error('The unit has moved since this request. Retry from its current position.');
  }
  const movement = analyzeMovement(token.document, path, state.tracked);
  const cost = movement.cost;
  if (state.tracked && cost > state.remaining) {
    throw new Error(`Not enough movement: this path costs ${cost}, with ${state.remaining} remaining (${state.used}/${state.total} used).`);
  }
  const budget = state.budget ? { ...state.budget,
    [state.canter ? 'canterUsed' : 'used']: movement.stoppedByObstruct ? state.total : state.used + cost } : null;
  return { ...movement, budget, turnKey: state.turnKey };
}

export async function resolveAuthoritativeMovement(
  token: Token, path: MovementWaypoint[], turnKey: string, requester: GameUser
): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve movement.');
    if (token.actor?.type !== 'unit' || !token.actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
    const move = validateMovement(token, path);
    if (!move.budget || move.turnKey !== turnKey) throw new Error('The encounter turn changed. Retry the movement.');
    const destination = move.path.at(-1)!;
    resolved.set(token.document, { cost: move.cost, budget: move.budget, destination });
    try {
      if (!await token.document.move(move.path)) throw new Error('Foundry rejected the movement; no movement was spent.');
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
      void requestMovement(token, move.path, move.turnKey).catch(reportFailure);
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
      void requestMovement(token, move.path, move.turnKey).catch(reportFailure);
      return false;
    } catch (error) {
      reportFailure(error);
      return false;
    }
  });
}
