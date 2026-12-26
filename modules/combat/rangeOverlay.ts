import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { buildForecast } from './engine.ts';
import { endedTurn, recordedHalfActions, spentWholeAction } from './actionState.ts';
import { baseMovement, movementState, reachableMovement } from './movement.ts';
import { isCarried, rescueState } from './rescueState.ts';
import { staffEffects } from './staff.ts';
import { isLivingProfile } from '../personalSkills.ts';
import type { UnitProfile } from '../../types/hol.ts';

const LAYERS = ['hol-movement', 'hol-attack-outer', 'hol-attack-current', 'hol-heal-outer', 'hol-heal-current'] as const;
const STYLES = [
  { color: 0x3e8eff, border: 0x225ab5, alpha: 0.22 },
  { color: 0xe64045, border: 0xa51d2d, alpha: 0.22 },
  { color: 0xe64045, border: 0xffb0b0, alpha: 0.4 },
  { color: 0x3fbf5f, border: 0x1f7a3a, alpha: 0.22 },
  { color: 0x3fbf5f, border: 0xa8f0b8, alpha: 0.4 }
] as const;
const key = (point: Point): string => `${point.x},${point.y}`;

export interface TacticalRange {
  movement: Point[];
  attack: Point[];
  currentAttack: Point[];
  heal: Point[];
  currentHeal: Point[];
}

interface Reach { min: number; max: number }
interface Reaches { attack: Reach[]; heal: Reach[] }

const empty = (movement: Point[] = []): TacticalRange => ({ movement, attack: [], currentAttack: [], heal: [], currentHeal: [] });

/** True once the unit has ended its turn (for example with Wait) in its own phase this round. */
function turnEnded(document: TokenDocument, state: ReturnType<typeof movementState>): boolean {
  const member = game.combat?.combatants.find(entry => entry.token?.uuid === document.uuid), budget = state.budget;
  return !!member && !!budget && endedTurn(member, budget.round, budget.type);
}

/** Red covers anything that can affect enemies; green covers staff healing. Without a turn state, spent actions are ignored. */
function weaponReaches(token: Token, profile: UnitProfile, state: ReturnType<typeof movementState> | null): Reaches | null {
  if (state) {
    const member = game.combat?.combatants.find(entry => entry.token?.uuid === token.document.uuid), budget = state.budget;
    if (state.canter || !!member && !!budget && spentWholeAction(member, budget.round, budget.type)) return null;
  }
  const weapon = profile.equipped;
  if (!weapon || !isLivingProfile(profile)) return null;
  const attack: Reach[] = [], heal: Reach[] = [];
  const forecast = buildForecast({ attacker: profile, defender: profile, distance: weapon.range.min });
  if (forecast.attacker.canAct) {
    const { min, max } = forecast.attacker.range;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > 100) {
      throw new Error('Weapon range must be whole spaces between 1 and 100 for the tactical overlay.');
    }
    attack.push({ min, max });
  }
  const item = weapon.group === 'staff' && !profile.status.blocksMagic ? token.actor?.items.get(weapon.id) : undefined;
  for (const effect of item ? staffEffects(item) : []) {
    if (effect.key === 'heal' || effect.key === 'restore') heal.push({ min: 1, max: effect.range });
    else if (effect.hostile) attack.push({ min: 1, max: effect.range });
  }
  return attack.length || heal.length ? { attack, heal } : null;
}

function attackRing(document: TokenDocument, origin: Point, { min, max }: { min: number; max: number },
  canPreview?: (point: Point) => boolean): Point[] {
  const scene = document.parent!, size = scene.grid.size, bounds = scene.dimensions;
  const cells: Point[] = [];
  for (let x = -max; x < document.width + max; x++) for (let y = -max; y < document.height + max; y++) {
    const distance = Math.max(-x, x - document.width + 1, 0) + Math.max(-y, y - document.height + 1, 0);
    if (distance < min || distance > max) continue;
    const point = { x: origin.x + x * size, y: origin.y + y * size };
    if (bounds && (point.x < bounds.sceneX || point.y < bounds.sceneY
      || point.x + size > bounds.sceneX + bounds.sceneWidth || point.y + size > bounds.sceneY + bounds.sceneHeight)) continue;
    if (!canPreview || canPreview(point)) cells.push(point);
  }
  return cells;
}

function rings(document: TokenDocument, origin: Point, reaches: Reach[], canPreview?: (point: Point) => boolean): Map<string, Point> {
  const cells = new Map<string, Point>();
  for (const reach of reaches) for (const cell of attackRing(document, origin, reach, canPreview)) cells.set(key(cell), cell);
  return cells;
}

function currentRings(document: TokenDocument, origin: Point, reaches: Reaches | null,
  canPreview?: (point: Point) => boolean): { attack: Point[]; heal: Point[] } {
  if (!reaches) return { attack: [], heal: [] };
  const attack = rings(document, origin, reaches.attack, canPreview);
  const heal = [...rings(document, origin, reaches.heal, canPreview)].filter(([cell]) => !attack.has(cell)).map(([, point]) => point);
  return { attack: [...attack.values()], heal };
}

function previewOccupants(scene: Scene): TokenDocument[] {
  return Array.from(scene.tokens).filter(other => game.user.isGM || !other.hidden && other.object?.visible !== false);
}

/** Blue movement from origin, with the reach from every reachable position outside it. */
function envelope(token: Token, origin: Point, allowance: number, reaches: Reaches | null,
  canPreview?: (point: Point) => boolean): TacticalRange {
  const document = token.document, scene = document.parent!;
  const positions = reachableMovement(token, origin, allowance, previewOccupants(scene), canPreview);
  const size = scene.grid.size, blue = new Map<string, Point>();
  for (const point of positions) for (let x = 0; x < document.width; x++) for (let y = 0; y < document.height; y++) {
    const cell = { x: point.x + x * size, y: point.y + y * size };
    blue.set(key(cell), cell);
  }
  if (!reaches) return empty([...blue.values()]);
  const max = Math.max(...reaches.attack.map(reach => reach.max), ...reaches.heal.map(reach => reach.max));
  if (positions.length * (max * 2 + document.width) * (max * 2 + document.height) > 2000000) {
    throw new Error('The combined movement/attack range is too large to preview.');
  }
  const red = new Map<string, Point>(), green = new Map<string, Point>();
  for (const point of positions) {
    for (const [cell, value] of rings(document, point, reaches.attack, canPreview)) if (!blue.has(cell)) red.set(cell, value);
    for (const [cell, value] of rings(document, point, reaches.heal, canPreview)) if (!blue.has(cell)) green.set(cell, value);
  }
  for (const cell of red.keys()) green.delete(cell);
  const current = currentRings(document, document, reaches, canPreview);
  return { movement: [...blue.values()], attack: [...red.values()], currentAttack: current.attack,
    heal: [...green.values()], currentHeal: current.heal };
}

/** A whole turn's reach from where the unit stands, ignoring anything already spent (a danger zone). */
export function threatRange(token: Token, canPreview?: (point: Point) => boolean): TacticalRange {
  const document = token.document, scene = document.parent;
  if (!scene || scene.grid.type !== 1 || !token.actor || isCarried(document)) return empty();
  const profile = buildUnitProfile(token.actor, { weaponTags, rescuing: !!rescueState(document).carrying });
  if (!isLivingProfile(profile)) return empty();
  const allowance = profile.status.blocksMove ? 0 : baseMovement(token.actor, profile);
  return envelope(token, document, allowance, weaponReaches(token, profile, null), canPreview);
}

export function tacticalRange(token: Token, canPreview?: (point: Point) => boolean): TacticalRange {
  const document = token.document, scene = document.parent;
  if (!scene || scene.grid.type !== 1 || !token.actor || isCarried(document)) return empty();
  const profile = buildUnitProfile(token.actor, { weaponTags }), state = movementState(token);
  if (!isLivingProfile(profile)) return empty();
  // After Wait the turn is over, so preview the next turn from where the unit now stands.
  if (turnEnded(document, state)) return threatRange(token, canPreview);
  const member = game.combat?.combatants.find(entry => entry.token?.uuid === document.uuid), budget = state.budget;
  const whole = !!member && !!budget && spentWholeAction(member, budget.round, budget.type);
  const acted = !!member && !!budget && (whole || recordedHalfActions(member, budget.round, budget.type) > 0);
  // Only recorded displacement re-anchors the envelope; the live position can briefly disagree with the path mid-move.
  const displaced = !!budget?.displaced;
  const origin = !state.canter && !acted && !displaced ? state.budget?.origin ?? document : document;
  const allowance = profile.status.blocksMove || acted && !state.canter ? 0
    : state.canter || !state.budget?.origin || displaced ? state.remaining : state.total;
  return envelope(token, origin, allowance, weaponReaches(token, profile, state), canPreview);
}

export function registerRangeOverlay(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let currentToken: Token | undefined, currentPosition: string | undefined;
  const forcedPositions = new WeakMap<TokenDocument, Point>();
  const clear = (): void => {
    const grid = canvas?.interface?.grid;
    if (grid) for (const name of LAYERS) grid.destroyHighlightLayer(name);
    currentToken = undefined;
    currentPosition = undefined;
  };
  const visibilityFor = (token: Token): ((point: Point) => boolean) => {
    const scene = token.document.parent!;
    const visibility = new Map<string, boolean>();
    return (point: Point): boolean => {
      if (game.user.isGM) return true;
      const cell = key(point), cached = visibility.get(cell);
      if (cached !== undefined) return cached;
      if (!canvas?.visibility) throw new Error('Foundry visibility is unavailable for the range overlay.');
      const visible = canvas.visibility.testVisibility({
        x: point.x + scene.grid.size / 2, y: point.y + scene.grid.size / 2
      }, { tolerance: 0, object: token });
      visibility.set(cell, visible);
      return visible;
    };
  };
  const paint = (index: number, points: Point[], canPreview: (point: Point) => boolean): void => {
    const grid = canvas?.interface?.grid;
    if (!grid) throw new Error('Foundry grid highlights are unavailable.');
    const name = LAYERS[index]!;
    grid.destroyHighlightLayer(name);
    grid.addHighlightLayer(name);
    for (const point of points) if (canPreview(point)) grid.highlightPosition(name, {
      ...point, ...STYLES[index]!
    });
  };
  const refreshCurrent = (token: Token): void => {
    const controlled = canvas?.tokens?.controlled ?? [];
    if (!active || controlled.length !== 1 || controlled[0] !== token || !token.actor?.isOwner
      || token.actor.type !== 'unit' || token.document.parent?.grid.type !== 1 || isCarried(token.document)) return;
    const rendered = token.getSnappedPosition({ x: token.x, y: token.y });
    const forced = forcedPositions.get(token.document);
    if (forced && (key(rendered) === key(forced) || key(token.document) !== key(forced))) forcedPositions.delete(token.document);
    const position = forcedPositions.get(token.document) ?? rendered, positionKey = key(position);
    if (currentToken === token && currentPosition === positionKey) return;
    const profile = buildUnitProfile(token.actor, { weaponTags }), state = movementState(token);
    const reaches = weaponReaches(token, profile, turnEnded(token.document, state) ? null : state);
    const canPreview = visibilityFor(token);
    const current = currentRings(token.document, position, reaches, canPreview);
    paint(4, current.heal, canPreview);
    paint(2, current.attack, canPreview);
    currentToken = token;
    currentPosition = positionKey;
  };
  const refresh = (): void => {
    timer = undefined;
    clear();
    const tokens = canvas?.tokens?.controlled ?? [], scene = canvas?.scene;
    if (!active || tokens.length !== 1 || !scene || !tokens[0]!.actor?.isOwner || scene.grid.type !== 1) return;
    const token = tokens[0]!;
    if (token.actor!.type !== 'unit' || isCarried(token.document)) return;
    const canPreview = visibilityFor(token);
    const range = tacticalRange(token, canPreview);
    paint(0, range.movement, canPreview);
    paint(3, range.heal, canPreview);
    paint(1, range.attack, canPreview);
    refreshCurrent(token);
  };
  const report = (error: unknown): void => {
    clear();
    console.error('HoL | Tactical range overlay failed:', error);
    ui.notifications.error(error instanceof Error ? error.message : 'Tactical range overlay failed. See the console.');
  };
  const schedule = (): void => {
    if (!active || timer !== undefined) return;
    timer = setTimeout(() => {
      try { refresh(); }
      catch (error) { report(error); }
    }, 50);
  };
  Hooks.on('refreshToken', (token: Token) => {
    try { refreshCurrent(token); } catch (error) { report(error); }
  });
  Hooks.on('updateToken', (document: TokenDocument, changes: Record<string, unknown>, operation: { movement?: unknown }) => {
    if (operation?.movement !== false || !('x' in changes || 'y' in changes)) return;
    forcedPositions.set(document, { x: document.x, y: document.y });
    const token = canvas?.tokens?.controlled?.find(entry => entry.document === document);
    if (token) try { refreshCurrent(token); } catch (error) { report(error); }
  });
  Hooks.on('canvasReady', () => { active = true; schedule(); });
  for (const event of ['controlToken', 'updateToken', 'moveToken', 'createToken', 'deleteToken',
    'updateActor', 'createItem', 'updateItem', 'deleteItem', 'createActiveEffect', 'updateActiveEffect', 'deleteActiveEffect',
    'updateCombat', 'createCombatant', 'updateCombatant', 'deleteCombatant', 'deleteCombat', 'updateScene',
    'createWall', 'updateWall', 'deleteWall', 'createTile', 'updateTile', 'deleteTile',
    'createRegion', 'updateRegion', 'deleteRegion', 'sightRefresh']) Hooks.on(event, schedule);
  Hooks.on('canvasTearDown', () => {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    clear();
  });
}
