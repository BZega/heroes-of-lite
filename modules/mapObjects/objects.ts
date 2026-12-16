import { SYSTEM_ID } from '../constants.ts';
import { isMapObjectKind, MAP_OBJECT_NAMES, objectWallIds, readMapObject } from './state.ts';
import type { MapObjectKind } from './state.ts';
import { TERRAIN_IMAGES } from '../automation/terrain.ts';

export function mapObjectImage(kind: MapObjectKind, terrainKey = 'forest'): string {
  if (kind === 'siege') return 'icons/svg/target.svg';
  const image = TERRAIN_IMAGES[kind === 'wall' ? 'crackedWall' : kind === 'chest' ? 'chest' : terrainKey];
  if (!image) throw new Error('Choose a valid terrain type for the map object image.');
  return image;
}

export function linkedObjectWalls(token: TokenDocument): WallDocument[] {
  const ids = objectWallIds(token.actor!);
  return ids.map(id => {
    const wall = token.parent?.walls.get(id);
    if (!wall || wall.door) throw new Error('A linked wall is missing or is a door. Correct this object\'s wall links before continuing.');
    if (Array.from(token.parent!.tokens).some(other => other.id !== token.id && other.actor?.type === 'mapObject'
      && objectWallIds(other.actor).includes(id))) throw new Error('A native wall cannot be linked to two map objects.');
    return wall;
  });
}

/** Preserve the GM's wall senses so repairing a cracked wall restores them. */
export async function syncObjectWalls(token: TokenDocument): Promise<void> {
  const data = readMapObject(token.actor!);
  if (data.kind !== 'wall') return;
  const broken = data.resources.hp.value === 0;
  for (const wall of linkedObjectWalls(token)) {
    const previous = wall.flags?.[SYSTEM_ID]?.objectWall;
    if (previous != null && (typeof previous !== 'object'
      || !['move', 'sight', 'light', 'sound'].every(key => Number.isInteger((previous as Record<string, unknown>)[key])))) {
      throw new Error('Invalid saved wall senses. Ask the GM to correct the linked wall.');
    }
    if (broken && !previous) {
      await wall.update({ move: 0, sight: 0, light: 0, sound: 0,
        [`flags.${SYSTEM_ID}.objectWall`]: { move: wall.move, sight: wall.sight, light: wall.light, sound: wall.sound } });
    } else if (!broken && previous) {
      await wall.update({ ...previous, [`flags.${SYSTEM_ID}.-=objectWall`]: null });
    }
  }
}

export async function createMapObject(
  kind: MapObjectKind, maxHP = 30, lootUuid = '', position: Point = canvas?.stage?.pivot ?? { x: 0, y: 0 }
): Promise<TokenDocument> {
  if (!game.user.isGM || !canvas?.scene) throw new Error('Only the GM may create map objects on the active scene.');
  if (kind === 'terrain') throw new Error('Create terrain using the Tiles or Regions controls instead.');
  if (!isMapObjectKind(kind) || !Number.isInteger(maxHP) || maxHP < 20 || maxHP > 50
    || !Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error('Choose a map object type and 20-50 wall HP.');
  const scene = canvas.scene, size = scene.grid.size;
  if (!Number.isFinite(size) || size <= 0 || scene.grid.type !== 1) throw new Error('Map objects require a square-grid scene.');
  const [actor] = await Actor.createDocuments([{
    name: MAP_OBJECT_NAMES[kind], type: 'mapObject',
    img: mapObjectImage(kind),
    ownership: { default: 0 },
    system: { kind, maxHP, resources: { hp: { value: maxHP } }, lootUuid: lootUuid.trim(),
      weaponUuid: '', ammo: 8, terrainKey: 'forest', terrainPriority: 0 },
    prototypeToken: { actorLink: false, disposition: 0, sight: { enabled: false },
      displayName: 30, displayBars: kind === 'wall' ? 30 : 0,
      bar1: { attribute: kind === 'wall' ? 'resources.hp' : null } }
  }]);
  if (!actor) throw new Error('The map object Actor was not created.');
  const source = await actor.getTokenDocument({ x: Math.floor(position.x / size) * size,
    y: Math.floor(position.y / size) * size });
  const [token] = await scene.createEmbeddedDocuments('Token', [source.toObject()]);
  if (!token) throw new Error('The Actor was created, but its token was not placed. Drag the Actor onto the scene.');
  return token;
}

export async function promptMapObject(): Promise<void> {
  if (!game.user.isGM) throw new Error('Only the GM may create map objects.');
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Create Map Object' },
    content: `<p>Create a reusable Actor and place its token at the centre of your view. Double-click the token to configure it.</p>
      <label>Object <select name="kind">${Object.entries(MAP_OBJECT_NAMES).filter(([key]) => key !== 'terrain').map(([key, name]) =>
        `<option value="${key}">${name}</option>`).join('')}</select></label>
      <label>Wall HP <input name="hp" type="number" min="20" max="50" value="30"></label>`,
    ok: { label: 'Create', callback: (_event: Event, button: HTMLButtonElement) => {
      if (!button.form) throw new Error('The map object form is unavailable.');
      const form = new FormData(button.form);
      return { kind: String(form.get('kind')), hp: Number(form.get('hp')) };
    } }
  });
  if (choice == null) return;
  if (typeof choice !== 'object' || !('kind' in choice) || !isMapObjectKind(choice.kind)
    || !('hp' in choice) || typeof choice.hp !== 'number') throw new Error('Invalid map object selection.');
  await createMapObject(choice.kind, choice.hp);
}
