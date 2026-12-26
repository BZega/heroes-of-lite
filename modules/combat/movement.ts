import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost, TERRAIN } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { queueTokenTerrain, terrainAtCell } from '../automation/terrain.ts';
import { activeUnit, availableWholeAction, halfActionsUsed, movementResetBlocked, recordedHalfActions, spentWholeAction } from './actionState.ts';
import { phaseRound, phaseState, unitPhase } from './phaseState.ts';
import { withTurnLock } from './turnLock.ts';
import { requestMovement } from './authority.ts';
import { assertRescueAvailable, isCarried, rescueState } from './rescueState.ts';
import { isRescuePlacement } from './rescue.ts';
import { isSkillPlacement } from './skillMovement.ts';
import { blocksSpace } from '../mapObjects/state.ts';
import { isLivingActor, isLivingProfile, hunterGraspActive } from '../personalSkills.ts';
import { beginMovementReset, endMovementReset, isMovementReset } from './movementResetState.ts';
import type { UnitProfile } from '../../types/hol.ts';

interface MovementBudget {
  encounterId: string;
  round: number;
  type: string;
  used: number;
  canterUsed: number;
  origin?: MovementWaypoint;
  path?: MovementWaypoint[];
  displaced?: boolean;
}

interface ResolvedMovement {
  budget: MovementBudget;
  cost: number;
  destination: MovementWaypoint;
}

const resolved = new WeakMap<TokenDocument, ResolvedMovement>();
const untrackedPaths = new WeakMap<TokenDocument, MovementWaypoint[]>();
let overrideUser: string | null = null;

export function gmMovementOverride(): boolean {
  return game.user.isGM && overrideUser === game.user.id;
}

export function toggleMovementOverride(): void {
  if (!game.user.isGM) throw new Error('Only a GM may override movement.');
  overrideUser = gmMovementOverride() ? null : game.user.id;
  ui.notifications.info(`GM movement override ${gmMovementOverride() ? 'enabled' : 'disabled'}.`);
  Hooks.callAll('holMovementOverride');
}

export class MovementPathError extends Error {}

interface MovementAnalysis {
  profile: UnitProfile;
  occupants: TokenDocument[];
  profiles: Map<string, UnitProfile>;
  terrain: Map<string, { key: string; cost: number }>;
}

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

/** A unit's movement allowance for a whole turn, before any of it is spent. */
export function baseMovement(actor: Actor, profile: UnitProfile): number {
  return Math.max(0, profile.derived.move - (hunterGraspActive(actor) ? 2 : 0));
}

export function movementState(token: Token): {
  tracked: boolean; used: number; total: number; remaining: number; reason: string;
  canter: boolean; turnKey: string; budget: MovementBudget | null;
} {
  const profile = buildUnitProfile(token.actor!, { weaponTags, rescuing: !!rescueState(token.document).carrying });
  const combat = game.combat;
  const hunterGrasp = hunterGraspActive(token.actor!);
  const total = baseMovement(token.actor!, profile);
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
      || !Number.isInteger(data.canterUsed) || Number(data.canterUsed) < 0
      || data.origin !== undefined && (!data.origin || !Number.isFinite(data.origin.x) || !Number.isFinite(data.origin.y)
        || data.origin.elevation !== undefined && !Number.isFinite(data.origin.elevation))
      || data.path !== undefined && (!Array.isArray(data.path) || data.path.length > 20000
        || data.path.some(point => !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
          || point.elevation !== undefined && !Number.isFinite(point.elevation)))
      || data.displaced !== undefined && typeof data.displaced !== 'boolean') {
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
function analyzeMovement(token: TokenDocument, path: MovementWaypoint[], snapped = true, preview?: MovementAnalysis): {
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
  const profile = preview?.profile ?? buildUnitProfile(token.actor!, { weaponTags });
  const width = Math.max(1, Math.round(token.width));
  const height = Math.max(1, Math.round(token.height));
  const pass = profile.skills.has('pass');
  const obstructionProfiles = preview?.profiles ?? new Map<string, UnitProfile>();
  const occupants = preview?.occupants ?? Array.from(scene?.tokens ?? []);
  const unitBlockError = (x: number, y: number, endpoint: boolean): string => {
    const position = { x: (x - Math.floor(width / 2)) * size, y: (y - Math.floor(height / 2)) * size };
    for (const other of occupants) {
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
    const cell = `${x},${y}`, cached = preview?.terrain.get(cell);
    if (cached) return cached;
    const key = terrainAtCell(scene, { x: x * size, y: y * size }, token);
    const result = terrainMoveCost(key, profile);
    if (!result.passable) throw new MovementPathError(`${token.name} cannot cross ${TERRAIN[key]!.label}.`);
    const value = { key, cost: result.cost };
    preview?.terrain.set(cell, value);
    return value;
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
    for (const other of occupants) {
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
        if (sideA || sideB) throw new MovementPathError(sideA || sideB);
      }
      const previousX = x, previousY = y;
      if (crossX) { x += dx; tx += stepX; }
      if (crossY) { y += dy; ty += stepY; }
      const endpoint = !preview && i === path.length - 1 && x === endX && y === endY;
      const blocked = unitBlockError(x, y, endpoint);
      if (blocked) throw new MovementPathError(blocked);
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

/** Use the same step costs and Obstruct boundaries as actual movement. Allies may be crossed, but not occupied. */
export function reachableMovement(token: Token, origin: Point, allowance: number, occupants?: TokenDocument[],
  canPreview?: (point: Point) => boolean): Point[] {
  const document = token.document, scene = document.parent;
  if (!scene || scene.grid.type !== 1 || !Number.isFinite(allowance) || allowance < 0) {
    throw new Error('Movement ranges require a square grid and a valid movement allowance.');
  }
  const size = scene.grid.size;
  if (size <= 0 || !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) throw new Error('Invalid movement range origin.');
  const context: MovementAnalysis = {
    profile: buildUnitProfile(token.actor!, { weaponTags }),
    occupants: occupants ?? Array.from(scene.tokens), profiles: new Map(), terrain: new Map()
  };
  const key = (point: Point): string => `${point.x},${point.y}`;
  const stateKey = (point: Point, stopped: boolean): string => `${key(point)}:${stopped}`;
  const costs = new Map([[stateKey(origin, false), 0]]);
  const pending = [{ point: origin, cost: 0, stopped: false }];
  const reachable = new Map<string, Point>();
  const bounds = scene.dimensions;
  const inside = (point: Point): boolean => !bounds || point.x >= bounds.sceneX && point.y >= bounds.sceneY
    && point.x + document.width * size <= bounds.sceneX + bounds.sceneWidth
    && point.y + document.height * size <= bounds.sceneY + bounds.sceneHeight;
  while (pending.length) {
    pending.sort((a, b) => b.cost - a.cost);
    const entry = pending.pop()!;
    if (entry.cost !== costs.get(stateKey(entry.point, entry.stopped))) continue;
    if (costs.size > 20000) throw new Error('The movement range is too large to preview.');
    const occupied = context.occupants.some(other => other.id !== document.id && !isCarried(other) && blocksSpace(other)
      && entry.point.x < other.x + other.width * size && entry.point.x + document.width * size > other.x
      && entry.point.y < other.y + other.height * size && entry.point.y + document.height * size > other.y);
    if (!occupied) reachable.set(key(entry.point), entry.point);
    if (entry.stopped) continue;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const point = { x: entry.point.x + dx * size, y: entry.point.y + dy * size };
      if (!inside(point) || canPreview && !canPreview(point)) continue;
      let step: ReturnType<typeof analyzeMovement>;
      try { step = analyzeMovement(document, [entry.point, point], true, context); }
      catch (error) {
        if (error instanceof MovementPathError) continue;
        throw error;
      }
      const cost = entry.cost + step.cost;
      const nextKey = stateKey(point, step.stoppedByObstruct);
      if (cost > allowance || cost >= (costs.get(nextKey) ?? Infinity)) continue;
      const object = document.object;
      if (!object) throw new Error('View the unit on the active scene to preview movement.');
      if (object.checkCollision({ x: point.x + document.width * size / 2, y: point.y + document.height * size / 2 },
        { origin: { x: entry.point.x + document.width * size / 2, y: entry.point.y + document.height * size / 2 },
          type: 'move', mode: 'any' })) continue;
      costs.set(nextKey, cost);
      pending.push({ point, cost, stopped: step.stoppedByObstruct });
    }
  }
  return [...reachable.values()];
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
  let budget: MovementBudget | null = null;
  if (state.budget) {
    const start = { x: token.document.x, y: token.document.y, elevation: token.document.elevation };
    const fresh = !state.budget.origin && !state.budget.used && !state.budget.canterUsed;
    const history = fresh ? [start] : state.budget.path;
    const last = history?.at(-1);
    const path = last && last.x === start.x && last.y === start.y
      ? [...history!, ...movement.path.slice(1).map(point => ({ ...point, elevation: point.elevation ?? start.elevation }))] : undefined;
    if (path && path.length > 20000) throw new Error('Movement history is too long to record.');
    // Written explicitly: Foundry merges flag objects, so an omitted key would keep a previous turn's value.
    budget = { ...state.budget, displaced: !!state.budget.displaced, ...(fresh ? { origin: start } : {}), ...(path ? { path } : {}),
      [state.canter ? 'canterUsed' : 'used']: movement.stoppedByObstruct ? state.total : state.used + cost };
    if (!path) delete budget.path;
  }
  return { ...movement, budget, turnKey: state.turnKey };
}

export function movementResetReason(token: Token, isGM = game.user.isGM): string {
  if (!isGM) return 'Only a GM may reset movement.';
  const state = movementState(token);
  if (!state.tracked || !state.budget?.origin) return 'No starting position is recorded for this turn.';
  if (!state.budget.used && !state.budget.canterUsed && (state.budget.path?.length ?? 0) <= 1) {
    return 'This unit has not used movement.';
  }
  const combat = game.combat;
  const phase = phaseState(combat);
  if (!combat || !phase || phase.index < 0 || !phase.activationRequired) {
    return 'Start configured encounter phases and activate this unit to reset movement.';
  }
  if (phase.blocked) return 'The phase is interrupted and must be resolved by the GM.';
  const combatant = activeUnit(combat);
  if (!combatant || combatant.token?.uuid !== token.document.uuid) return 'Only the active unit can reset movement.';
  const type = phase.types[phase.index]!;
  if (recordedHalfActions(combatant, phase.round, type) > 0 || spentWholeAction(combatant, phase.round, type)
    || movementResetBlocked(combatant, phase.round, type)) {
    return 'Movement can only be reset before spending an action.';
  }
  const path = state.budget.path, last = path?.at(-1), origin = state.budget.origin;
  if (!path?.length || path[0]!.x !== origin.x || path[0]!.y !== origin.y
    || last?.x !== token.document.x || last.y !== token.document.y) {
    return 'The complete movement path is unavailable. Reset is available after a fresh turn.';
  }
  return '';
}

export async function resolveMovementReset(
  token: Token, turnKey: string, from: Point, requester: GameUser
): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can reset movement.');
    if (!requester.isGM) throw new Error('Only a GM may reset movement.');
    if (!token.actor?.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
    const state = movementState(token);
    if (state.turnKey !== turnKey || token.document.x !== from.x || token.document.y !== from.y) {
      throw new Error('The unit or turn changed. Reopen its movement controls.');
    }
    const reason = movementResetReason(token, requester.isGM);
    if (reason) throw new Error(reason);
    assertRescueAvailable(token.document);
    const origin = state.budget!.origin!;
    const document = token.document;
    const path = state.budget!.path!.map(point => ({ ...point }));
    const previous = { ...state.budget!, path };
    const cleared = { ...state.budget!, used: 0, canterUsed: 0 };
    const atOrigin = (): boolean => document.x === origin.x && document.y === origin.y
      && (origin.elevation === undefined || document.elevation === origin.elevation);
    beginMovementReset(document);
    try {
      // 1. Wipe movement use, so nothing judges the trip back against a spent budget.
      await document.update({ [`flags.${SYSTEM_ID}.movement`]: cleared, [`flags.${SYSTEM_ID}.postCombatMovement`]: null });
      if (movementState(token).budget?.used !== 0 || movementState(token).budget?.canterUsed !== 0) {
        throw new Error('Foundry did not clear movement. The unit was not moved.');
      }
      // 2. Retrace the recorded route, ignoring costs, walls, terrain and occupants.
      let remaining = path.length;
      let completed = false;
      try {
        for (let index = path.length - 2; index >= 0; index--) {
          const point = path[index]!;
          const moved = await document.move(
            [{ x: document.x, y: document.y, elevation: document.elevation }, { ...point }],
            { constrainOptions: { ignoreWalls: true, ignoreCost: true }, animate: false }
          );
          if (!moved) throw new Error('Foundry rejected the return path. The unit retains its movement record.');
          if (document.x !== point.x || document.y !== point.y
            || point.elevation !== undefined && document.elevation !== point.elevation) {
            throw new Error('Foundry interrupted the return path. The GM must check the unit.');
          }
          remaining = index + 1;
        }
        if (!atOrigin()) throw new Error('Foundry did not return the unit to its starting position.');
        completed = true;
      } finally {
        if (!completed) await document.update({ [`flags.${SYSTEM_ID}.movement`]: { ...previous, path: path.slice(0, remaining) } });
      }
      // 3. Wipe again, in case anything recorded the trip back as movement.
      await document.update({ [`flags.${SYSTEM_ID}.movement`]: { ...cleared, path: [path[0]!], displaced: false } });
      const final = movementState(token);
      if (final.budget?.used !== 0 || final.budget.canterUsed !== 0) {
        throw new Error('The unit returned, but Foundry did not reset its movement. The GM must check the unit.');
      }
      await queueTokenTerrain(document);
    } finally { endMovementReset(document); }
  });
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

/** A GM override move leaves the recorded route, so later previews start from the new position. */
function markOverrideDisplacement(document: TokenDocument, changes: Record<string, unknown>): void {
  const token = canvas?.tokens?.placeables.find(entry => entry.document.uuid === document.uuid);
  if (!token) return;
  let budget: MovementBudget | null;
  // An invalid budget is reported by the movement panel; it must not block the GM's override.
  try { budget = movementState(token).budget; } catch { return; }
  if (budget?.origin) changes[`flags.${SYSTEM_ID}.movement.displaced`] = true;
}

export function registerMovementAutomation(): void {
  Hooks.on('preMoveToken', (document: TokenDocument, movement: TokenMovementData) => {
    if (document.actor?.type !== 'unit') return;
    // A GM movement reset is an unrestricted return to the start, not movement to validate.
    if (isMovementReset(document) && game.users.activeGM?.isSelf) return;
    if (isRescuePlacement(document, movement.destination) || isSkillPlacement(document, movement.destination)) return;
    const path = [movement.origin, ...movement.passed.waypoints, movement.destination]
      .filter((point, index, points) => !index || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y);
    if (path.length < 2) return;
    try {
      if (gmMovementOverride() && !resolved.has(document)) { assertRescueAvailable(document); return; }
      const token = tokenObject(document);
      const move = validateMovement(token, path);
      const approved = resolved.get(document);
      if (approved && game.users.activeGM?.isSelf) {
        const end = path[path.length - 1]!;
        if (move.cost !== approved.cost || end.x !== approved.destination.x || end.y !== approved.destination.y) {
          throw new Error('Foundry changed the movement path. Use shorter ruler waypoints and retry.');
        }
        approved.budget = move.budget!;
        return;
      }
      if (!move.budget) { untrackedPaths.set(document, move.path); return; }
      void requestMovement(token, move.path, move.turnKey).catch(reportFailure);
      return false;
    } catch (error) {
      reportFailure(error);
      return false;
    }
  });
  Hooks.on('preUpdateToken', (document: TokenDocument, changes: Record<string, unknown>, operation: { movement?: unknown }) => {
    if (document.actor?.type !== 'unit' || !('x' in changes || 'y' in changes)) return;
    if ((changes.x ?? document.x) === document.x && (changes.y ?? document.y) === document.y
      && !(resolved.has(document) && game.users.activeGM?.isSelf)) return;
    const destination = { x: Number(changes.x ?? document.x), y: Number(changes.y ?? document.y) };
    if (isRescuePlacement(document, destination) || isSkillPlacement(document, destination)) return;
    try {
      if (isMovementReset(document) && game.users.activeGM?.isSelf) return;
      if (document.flags?.[SYSTEM_ID]?.postCombatMovement != null) changes[`flags.${SYSTEM_ID}.postCombatMovement`] = null;
      if (gmMovementOverride() && !resolved.has(document)) {
        assertRescueAvailable(document);
        markOverrideDisplacement(document, changes);
        return;
      }
      const token = tokenObject(document);
      assertRescueAvailable(document);
      const approved = resolved.get(document);
      if (approved && game.users.activeGM?.isSelf) {
        if ((changes.x ?? document.x) !== approved.destination.x || (changes.y ?? document.y) !== approved.destination.y) {
          throw new Error('Foundry changed the movement destination. Retry the movement.');
        }
        changes[`flags.${SYSTEM_ID}.movement`] = approved.budget;
        return;
      }
      // Combat position updates cannot bypass approval by skipping native movement.
      const nativePath = untrackedPaths.get(document);
      untrackedPaths.delete(document);
      const first = nativePath?.[0], last = nativePath?.at(-1);
      const path = operation.movement !== false && first?.x === document.x && first.y === document.y
        && last?.x === destination.x && last.y === destination.y ? nativePath! : [{ x: document.x, y: document.y },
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
