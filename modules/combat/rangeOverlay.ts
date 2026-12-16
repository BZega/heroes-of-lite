import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { buildForecast } from './engine.ts';
import { recordedHalfActions, spentWholeAction } from './actionState.ts';
import { movementState, reachableMovement } from './movement.ts';
import { isCarried } from './rescueState.ts';
import { isLivingProfile } from '../personalSkills.ts';
import type { UnitProfile } from '../../types/hol.ts';

const LAYERS = ['hol-movement', 'hol-attack-outer', 'hol-attack-current'] as const;
const key = (point: Point): string => `${point.x},${point.y}`;

export interface TacticalRange {
  movement: Point[];
  attack: Point[];
  currentAttack: Point[];
}

function weaponRange(token: Token, profile: UnitProfile, state: ReturnType<typeof movementState>): { min: number; max: number } | null {
  const member = game.combat?.combatants.find(entry => entry.token?.uuid === token.document.uuid), budget = state.budget;
  const whole = !!member && !!budget && spentWholeAction(member, budget.round, budget.type);
  const weapon = profile.equipped;
  if (!weapon || whole || state.canter || !isLivingProfile(profile)) return null;
  const forecast = buildForecast({ attacker: profile, defender: profile, distance: weapon.range.min });
  if (!forecast.attacker.canAct) return null;
  const { min, max } = forecast.attacker.range;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > 100) {
    throw new Error('Weapon range must be whole spaces between 1 and 100 for the tactical overlay.');
  }
  return { min, max };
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

export function tacticalRange(token: Token, canPreview?: (point: Point) => boolean): TacticalRange {
  const document = token.document, scene = document.parent;
  if (!scene || scene.grid.type !== 1 || !token.actor || isCarried(document)) {
    return { movement: [], attack: [], currentAttack: [] };
  }
  const profile = buildUnitProfile(token.actor, { weaponTags }), state = movementState(token);
  if (!isLivingProfile(profile)) return { movement: [], attack: [], currentAttack: [] };
  const member = game.combat?.combatants.find(entry => entry.token?.uuid === document.uuid), budget = state.budget;
  const whole = !!member && !!budget && spentWholeAction(member, budget.round, budget.type);
  const acted = !!member && !!budget && (whole || recordedHalfActions(member, budget.round, budget.type) > 0);
  const origin = !state.canter && !acted ? state.budget?.origin ?? document : document;
  const allowance = profile.status.blocksMove || acted && !state.canter ? 0
    : state.canter || !state.budget?.origin ? state.remaining : state.total;
  const occupants = Array.from(scene.tokens).filter(other =>
    game.user.isGM || !other.hidden && other.object?.visible !== false);
  const positions = reachableMovement(token, origin, allowance, occupants, canPreview);
  const size = scene.grid.size, blue = new Map<string, Point>();
  for (const point of positions) for (let x = 0; x < document.width; x++) for (let y = 0; y < document.height; y++) {
    const cell = { x: point.x + x * size, y: point.y + y * size };
    blue.set(key(cell), cell);
  }
  const reach = weaponRange(token, profile, state);
  if (!reach) return { movement: [...blue.values()], attack: [], currentAttack: [] };
  const { max } = reach;
  if (positions.length * (max * 2 + document.width) * (max * 2 + document.height) > 2000000) {
    throw new Error('The combined movement/attack range is too large to preview.');
  }
  const red = new Map<string, Point>();
  for (const point of positions) for (const cell of attackRing(document, point, reach, canPreview)) if (!blue.has(key(cell))) red.set(key(cell), cell);
  return { movement: [...blue.values()], attack: [...red.values()], currentAttack: attackRing(document, document, reach, canPreview) };
}

export function registerRangeOverlay(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let currentToken: Token | undefined, currentPosition: string | undefined;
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
      ...point, color: index ? 0xe64045 : 0x3e8eff, border: index === 2 ? 0xffb0b0 : index ? 0xa51d2d : 0x225ab5,
      alpha: index === 2 ? 0.4 : 0.22
    });
  };
  const refreshCurrent = (token: Token): void => {
    const controlled = canvas?.tokens?.controlled ?? [];
    if (!active || controlled.length !== 1 || controlled[0] !== token || !token.actor?.isOwner
      || token.actor.type !== 'unit' || token.document.parent?.grid.type !== 1 || isCarried(token.document)) return;
    const position = token.getSnappedPosition({ x: token.x, y: token.y }), positionKey = key(position);
    if (currentToken === token && currentPosition === positionKey) return;
    const profile = buildUnitProfile(token.actor, { weaponTags }), reach = weaponRange(token, profile, movementState(token));
    const canPreview = visibilityFor(token);
    paint(2, reach ? attackRing(token.document, position, reach, canPreview) : [], canPreview);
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
