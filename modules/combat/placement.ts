import { buildUnitProfile, terrainMoveCost } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { terrainAtCell } from '../automation/terrain.ts';
import { isCarried } from './rescueState.ts';
import { blocksSpace } from '../mapObjects/state.ts';

export type Occupant = Pick<TokenDocument, 'id' | 'x' | 'y' | 'width' | 'height'>;

export class PlacementError extends Error {}

export function landingError(token: TokenDocument, point: Point, occupants?: Occupant[]): string {
  const scene = token.parent;
  if (!scene || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Invalid movement destination.');
  const size = scene.grid.size;
  if (size <= 0 || (scene.grid.type !== undefined && scene.grid.type !== 1)) throw new Error('Skill movement requires a square-grid scene.');
  const bounds = scene.dimensions;
  if (bounds && (point.x < bounds.sceneX || point.y < bounds.sceneY
    || point.x + token.width * size > bounds.sceneX + bounds.sceneWidth
    || point.y + token.height * size > bounds.sceneY + bounds.sceneHeight)) return 'The destination is outside the scene.';
  const others = occupants ?? Array.from(scene.tokens).filter(other => !isCarried(other) && blocksSpace(other));
  if (others.some(other => other.id !== token.id && point.x < other.x + other.width * size
    && point.x + token.width * size > other.x && point.y < other.y + other.height * size
    && point.y + token.height * size > other.y)) return 'The destination is occupied.';
  const profile = buildUnitProfile(token.actor!, { weaponTags });
  for (let x = 0; x < Math.ceil(token.width); x++) {
    for (let y = 0; y < Math.ceil(token.height); y++) {
      const key = terrainAtCell(scene, { x: point.x + x * size, y: point.y + y * size }, token);
      if (!terrainMoveCost(key, profile).passable) return `${token.name} cannot enter that terrain.`;
    }
  }
  return '';
}

export function adjacentPoints(anchor: TokenDocument, mover: TokenDocument): Point[] {
  if (!anchor.parent || anchor.parent.id !== mover.parent?.id) throw new Error('Both units must be on the same scene.');
  const size = anchor.parent.grid.size;
  if (size <= 0) throw new Error('A valid scene grid is required.');
  const points: Point[] = [];
  for (let x = -mover.width; x <= anchor.width; x++) {
    for (let y = -mover.height; y <= anchor.height; y++) {
      const horizontal = (x === -mover.width || x === anchor.width) && y > -mover.height && y < anchor.height;
      const vertical = (y === -mover.height || y === anchor.height) && x > -mover.width && x < anchor.width;
      if (horizontal || vertical) points.push({ x: anchor.x + x * size, y: anchor.y + y * size });
    }
  }
  return points;
}

export function assertLegalPlacement(token: TokenDocument, position: Point): void {
  const error = landingError(token, position);
  if (error) throw new PlacementError(error);
  const object = token.object;
  if (!object?.checkCollision) throw new Error('View the unit on the active scene before checking its placement.');
  const size = token.parent!.grid.size;
  const origin = { x: token.x + token.width * size / 2, y: token.y + token.height * size / 2 };
  const destination = { x: position.x + token.width * size / 2, y: position.y + token.height * size / 2 };
  if (object.checkCollision(destination, { origin, type: 'move', mode: 'any' })) {
    throw new PlacementError('A wall blocks the destination.');
  }
}

export function legalAdjacentPlacements(token: TokenDocument): Point[] {
  return adjacentPoints(token, token).filter(position => {
    try { assertLegalPlacement(token, position); return true; }
    catch (error) {
      if (error instanceof PlacementError) return false;
      throw error;
    }
  });
}

export interface SkillPlacement {
  token: TokenDocument;
  path: Point[];
}

export function validatePlacements(placements: SkillPlacement[], transitThrough: string[] = [], teleport = false): void {
  const scene = placements[0]?.token.parent;
  if (!scene || !placements.length) throw new Error('No movement placements were supplied.');
  const moving = new Set(placements.map(entry => entry.token.id));
  if (moving.size !== placements.length) throw new Error('A unit has conflicting movement destinations.');
  const stationary = Array.from(scene.tokens).filter(token => !moving.has(token.id) && !isCarried(token) && blocksSpace(token));
  const ends = placements.map(({ token, path }) => {
    const end = path.at(-1);
    if (!end || path.length < 2 || token.parent?.id !== scene.id || path[0]!.x !== token.x || path[0]!.y !== token.y) {
      throw new Error('The units moved since this placement was chosen. Retry.');
    }
    if (isCarried(token)) throw new PlacementError('A carried unit is not on the battlefield.');
    return { id: token.id, x: end.x, y: end.y, width: token.width, height: token.height };
  });
  for (const { token, path } of placements) {
    const endError = landingError(token, path.at(-1)!, [...stationary, ...ends]);
    if (endError) throw new PlacementError(endError);
    if (teleport) continue;
    const object = token.object;
    if (!object?.checkCollision) throw new Error('View the units on the active scene before resolving skill movement.');
    for (let i = 1; i < path.length; i++) {
      const from = path[i - 1]!;
      const to = path[i]!;
      const size = scene.grid.size;
      const dx = (to.x - from.x) / size, dy = (to.y - from.y) / size;
      if (!Number.isInteger(dx) || !Number.isInteger(dy) || (dx && dy)) {
        throw new PlacementError('Skill displacement must follow orthogonal grid spaces.');
      }
      for (let step = 1; step <= Math.abs(dx) + Math.abs(dy); step++) {
        const point = { x: from.x + Math.sign(dx) * size * step, y: from.y + Math.sign(dy) * size * step };
        const error = landingError(token, point, stationary.filter(other => !transitThrough.includes(other.id)));
        if (error) throw new PlacementError(error);
        const origin = { x: point.x - Math.sign(dx) * size + token.width * size / 2,
          y: point.y - Math.sign(dy) * size + token.height * size / 2 };
        const destination = { x: point.x + token.width * size / 2, y: point.y + token.height * size / 2 };
        if (object.checkCollision(destination, { origin, type: 'move', mode: 'any' })) {
          throw new PlacementError('A wall blocks the movement.');
        }
      }
    }
  }
}
