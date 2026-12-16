import { SYSTEM_ID } from '../constants.ts';
import { TERRAIN, terrainChoices, buildUnitProfile, movementReport, terrainEffectsFor } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { applyStatus } from '../effects/statuses.ts';
import { unitPhase } from '../combat/phaseState.ts';
import { isCarried, rescueState } from '../combat/rescueState.ts';
import { readMapObject } from '../mapObjects/state.ts';
import { isLivingProfile } from '../personalSkills.ts';
import type { UnitProfile } from '../../types/hol.ts';

const FLAG = 'terrain';

export const TERRAIN_IMAGES: Record<string, string> = {
  plain: 'icons/environment/wilderness/terrain-rocky-ground.webp',
  forest: 'icons/environment/wilderness/tree-oak.webp',
  mountain: 'icons/environment/wilderness/cave-entrance-mountain.webp',
  fort: 'icons/environment/settlement/castle-tan.webp',
  throne: 'icons/environment/settlement/castle.webp',
  water: 'icons/environment/wilderness/terrain-river-road-gray.webp',
  house: 'icons/environment/settlement/house-city.webp',
  desert: 'icons/environment/wilderness/terrain-rocks-brown.webp',
  bridge: 'icons/environment/settlement/bridge-stone.webp',
  miasma: 'icons/svg/poison.svg',
  magicVein: 'icons/environment/wilderness/altar-hidden.webp',
  cursedVein: 'icons/environment/wilderness/portal.webp',
  pitfall: 'icons/environment/traps/trap-jaw-steel.webp',
  wall: 'icons/environment/settlement/city-wall.webp',
  crackedWall: 'icons/environment/wilderness/wall-ruins.webp',
  door: 'icons/environment/wilderness/mine-interior-dungeon-door.webp',
  chest: 'icons/containers/chest/chest-elm-steel-brown.webp'
};

const reportFailure = (error: unknown): void => {
  console.error('HoL | Terrain sync failed:', error);
  ui.notifications?.error(`Heroes of Lite terrain sync failed: ${error instanceof Error ? error.message : String(error)}`);
};

function taggedTerrain(document: { flags: DocumentFlags }): string | null {
  const key = document.flags?.[SYSTEM_ID]?.[FLAG];
  if (key === undefined || key === '') return null;
  if (typeof key !== 'string' || !Object.hasOwn(TERRAIN, key)) throw new Error('Invalid terrain tag. Retag the terrain as the GM.');
  return key;
}

function tileContains(tile: TileDocument, point: Point): boolean {
  const angle = -(tile.rotation ?? 0) * Math.PI / 180;
  const dx = point.x - tile.x - tile.width / 2;
  const dy = point.y - tile.y - tile.height / 2;
  const x = dx * Math.cos(angle) - dy * Math.sin(angle) + tile.width / 2;
  const y = dx * Math.sin(angle) + dy * Math.cos(angle) + tile.height / 2;
  return x >= 0 && x < tile.width && y >= 0 && y < tile.height;
}

/** Terrain tokens override Tiles and Regions; physical map objects override ground terrain. */
function terrainAtPoint(scene: Scene | null, point: Point, token: TokenDocument): string {
  const size = scene?.grid.size ?? canvas?.grid?.size ?? 100;
  let terrain = 'plain';
  for (const region of Array.from(scene?.regions ?? []).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))) {
    const key = taggedTerrain(region);
    if (!key) continue;
    if (!region.object) throw new Error('A terrain Region is not ready. Wait for the scene to finish loading.');
    if (region.object.testPoint(point, token.elevation ?? 0)) terrain = key;
  }
  for (const tile of Array.from(scene?.tiles ?? []).sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))) {
    const key = taggedTerrain(tile);
    if (key && !tile.hidden && tileContains(tile, point)) terrain = key;
  }
  let objectTerrain: string | undefined;
  let terrainPriority = -Infinity;
  let terrainTokenId = '';
  for (const object of scene?.tokens ?? []) {
    if (object.actor?.type !== 'mapObject' || point.x < object.x || point.y < object.y
      || point.x >= object.x + object.width * size || point.y >= object.y + object.height * size) continue;
    const data = readMapObject(object.actor);
    if (data.kind === 'siege' || data.kind === 'wall' && data.resources.hp.value > 0) return 'wall';
    if (data.kind === 'terrain') {
      if (data.terrainPriority > terrainPriority
        || data.terrainPriority === terrainPriority && object.id.localeCompare(terrainTokenId) > 0) {
        terrain = data.terrainKey;
        terrainPriority = data.terrainPriority;
        terrainTokenId = object.id;
      }
      continue;
    }
    objectTerrain = 'plain';
  }
  if (objectTerrain) terrain = objectTerrain;
  return terrain;
}

/** Terrain under the centre of a token at the supplied top-left position. */
export function terrainAtPosition(scene: Scene | null, position: Point, token: TokenDocument): string {
  const size = scene?.grid.size ?? canvas?.grid?.size ?? 100;
  return terrainAtPoint(scene, { x: position.x + token.width * size / 2,
    y: position.y + token.height * size / 2 }, token);
}

/** Terrain in one grid cell; `cell` is the cell's top-left world coordinate. */
export function terrainAtCell(scene: Scene | null, cell: Point, token: TokenDocument): string {
  const size = scene?.grid.size ?? canvas?.grid?.size ?? 100;
  return terrainAtPoint(scene, { x: cell.x + size / 2, y: cell.y + size / 2 }, token);
}

/** Build combat stats for the exact occupied cell being targeted, replacing—not layering over—the actor's current terrain. */
export function profileAtTargetCell(actor: Actor, token: TokenDocument, position: Point): UnitProfile {
  const terrainKey = terrainAtCell(token.parent, position, token);
  return buildUnitProfile(actor, { weaponTags, terrainKey, rescuing: !!rescueState(token).carrying });
}

export function terrainForToken(token: TokenDocument): string {
  return terrainAtPosition(token.parent, token, token);
}

export async function syncTokenTerrain(token: TokenDocument): Promise<void> {
  const actor = token.actor;
  if (actor?.type !== 'unit' || isCarried(token)) return;
  const key = terrainForToken(token);
  if (actor.system.terrain !== key) await actor.update({ 'system.terrain': key });
  const profile = buildUnitProfile(actor, { weaponTags });
  const effects = terrainEffectsFor(key, profile.skills, profile.ignoresTerrain);
  if (effects.inflicts && isLivingProfile(profile)) {
    const applied = await applyStatus(actor, effects.inflicts, {
      phaseOwner: unitPhase(game.combat, token) ?? token.disposition ?? null, profile
    });
    if (applied) ui.notifications?.info(`${token.name} is ${effects.inflicts} from the ${TERRAIN[key]!.label}.`);
  }
}

let syncQueue = Promise.resolve();

export function queueTokenTerrain(token: TokenDocument): Promise<void> {
  const next = syncQueue.then(() => syncTokenTerrain(token));
  syncQueue = next.catch(reportFailure);
  return next;
}

export async function syncSceneTerrain(scene: Scene | null = canvas?.scene ?? null): Promise<void> {
  if (!scene) return;
  for (const token of scene.tokens) {
    if (game.users.activeGM ? game.users.activeGM.isSelf : token.actor?.isOwner) await queueTokenTerrain(token);
  }
}

export function reportMovement(token: Token | null | undefined): ReturnType<typeof movementReport> {
  const actor = token?.actor ?? token?.document?.actor;
  return actor ? movementReport(buildUnitProfile(actor, { weaponTags })) : [];
}

function requireGMScene(): Scene {
  if (!game.user.isGM) throw new Error('Only the GM can edit terrain tiles.');
  if (!canvas?.scene) throw new Error('Open a scene first.');
  return canvas.scene;
}

export async function createTerrainTile(
  key: string, position: Point, width = 1, height = 1, image = ''
): Promise<TileDocument> {
  const scene = requireGMScene();
  if (!TERRAIN_IMAGES[key]) throw new Error('Select a terrain type.');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 100 || height > 100
    || !Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error('Enter a size of 1-100 spaces and valid coordinates.');
  const size = scene.grid.size;
  const [tile] = await scene.createEmbeddedDocuments('Tile', [{
    x: Math.floor(position.x / size) * size, y: Math.floor(position.y / size) * size,
    width: width * size, height: height * size, rotation: 0, hidden: false,
    sort: Math.max(0, ...Array.from(scene.tiles, tile => tile.sort)) + 1,
    texture: { src: image.trim() || TERRAIN_IMAGES[key] },
    flags: { [SYSTEM_ID]: { [FLAG]: key } }
  }]);
  if (!tile) throw new Error('The terrain tile was not created.');
  canvas?.tiles?.activate();
  await syncSceneTerrain(scene);
  return tile;
}

export async function promptTerrainTile(): Promise<void> {
  requireGMScene();
  const choices = terrainChoices();
  const cards = Object.entries(TERRAIN_IMAGES).map(([key, img]) =>
    `<label title="${choices[key]}"><input type="radio" name="terrain" value="${key}" ${key === 'forest' ? 'checked' : ''}>
    <img src="${img}" alt=""><span>${TERRAIN[key]!.label}</span></label>`).join('');
  const selection = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Create Terrain Tile' },
    content: `<p>Create at the centre of your view, then move, resize, rotate, or copy it on the Tiles layer.</p>
      <div class="hol-terrain-palette">${cards}</div>
      <label>Width (spaces) <input name="width" type="number" min="1" max="100" value="1"></label>
      <label>Height (spaces) <input name="height" type="number" min="1" max="100" value="1"></label>
      <label>Custom image (optional) <input name="image" type="text" placeholder="Use the terrain's stock Foundry image"></label>`,
    ok: { label: 'Create Tile', callback: (_event: Event, button: HTMLButtonElement) => {
      if (!button.form) throw new Error('The terrain form is unavailable.');
      const data = new FormData(button.form);
      return { key: String(data.get('terrain')), width: Number(data.get('width')), height: Number(data.get('height')),
        image: String(data.get('image') ?? '') };
    } }
  }) as { key: string; width: number; height: number; image: string } | null | undefined;
  if (!selection) return;
  await createTerrainTile(selection.key, canvas?.stage?.pivot ?? { x: 0, y: 0 }, selection.width, selection.height, selection.image);
}

export async function promptRegionTerrain(layer: 'regions' | 'tiles' = 'regions'): Promise<void> {
  requireGMScene();
  const selected = layer === 'tiles' ? canvas?.tiles?.controlled : canvas?.regions?.controlled;
  if (!selected?.length) {
    ui.notifications?.warn(`Select one or more ${layer === 'tiles' ? 'Tiles' : 'Regions'} first.`);
    return;
  }
  const choices = terrainChoices();
  const options = Object.entries(choices).filter(([key]) => key).map(([key, label]) =>
    `<option value="${key}">${label}</option>`).join('');
  const key = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Tag Terrain' },
    content: `<p>Apply terrain to ${selected.length} selected ${layer}.</p><select name="terrain">${options}</select>`,
    ok: { label: 'Apply', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('terrain') as HTMLSelectElement).value }
  });
  if (key === null || key === undefined) return;
  if (typeof key !== 'string' || !Object.hasOwn(TERRAIN, key) || !key) throw new Error('Invalid terrain selection.');
  for (const entry of selected) await entry.document.setFlag(SYSTEM_ID, FLAG, key);
  await syncSceneTerrain();
}

export function registerTerrainAutomation(): void {
  Hooks.on('updateToken', (token: TokenDocument, changes: Record<string, unknown>) => {
    if (!['x', 'y', 'elevation', 'width', 'height'].some(key => key in changes)) return;
    if (game.users.activeGM ? !game.users.activeGM.isSelf : !token.actor?.isOwner) return;
    void queueTokenTerrain(token);
  });
  Hooks.on('createToken', (token: TokenDocument) => {
    if (game.users.activeGM ? game.users.activeGM.isSelf : token.actor?.isOwner) void queueTokenTerrain(token);
  });
  Hooks.on('canvasReady', () => { void syncSceneTerrain().catch(reportFailure); });
  for (const kind of ['Tile', 'Region']) {
    for (const event of ['create', 'update', 'delete']) {
      Hooks.on(`${event}${kind}`, (document: TileDocument | RegionDocument) => {
        if (!game.users.activeGM?.isSelf) return;
        // Retagging or deleting the last terrain must also restore Plain.
        void syncSceneTerrain(document.parent).catch(reportFailure);
      });
    }
  }
}
