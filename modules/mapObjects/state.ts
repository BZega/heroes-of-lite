import { TERRAIN } from '../rules.ts';

export const MAP_OBJECT_NAMES = {
  wall: 'Cracked Wall', chest: 'Treasure Chest', siege: 'Siege Emplacement', terrain: 'Terrain'
};
export type MapObjectKind = keyof typeof MAP_OBJECT_NAMES;

export function isMapObjectKind(value: unknown): value is MapObjectKind {
  return typeof value === 'string' && Object.hasOwn(MAP_OBJECT_NAMES, value);
}

export interface MapObjectSystem {
  kind: MapObjectKind;
  maxHP: number;
  resources: { hp: { value: number } };
  openState: 'closed' | 'opening' | 'open';
  lootUuid: string;
  wallIds: string;
  weaponUuid: string;
  ammo: number;
  terrainKey: string;
  terrainPriority: number;
}

export function readMapObject(actor: Pick<Actor, 'type' | 'system'>): MapObjectSystem {
  const data = actor.system as MapObjectSystem;
  if (actor.type !== 'mapObject' || !isMapObjectKind(data.kind)
    || !Number.isInteger(data.maxHP) || data.maxHP < 20 || data.maxHP > 50
    || !Number.isInteger(data.resources?.hp?.value) || data.resources.hp.value < 0 || data.resources.hp.value > data.maxHP
    || !['closed', 'opening', 'open'].includes(data.openState)
    || typeof data.lootUuid !== 'string' || typeof data.wallIds !== 'string'
    || (data.kind === 'siege' && (typeof data.weaponUuid !== 'string' || !Number.isSafeInteger(data.ammo) || data.ammo < -1))
    || (data.kind === 'terrain' && (typeof data.terrainKey !== 'string' || !Object.hasOwn(TERRAIN, data.terrainKey)
      || !Number.isSafeInteger(data.terrainPriority)))) {
    throw new Error('Invalid map object configuration. Ask the GM to correct its sheet.');
  }
  return data;
}

export function blocksSpace(token: TokenDocument): boolean {
  if (token.actor?.type !== 'mapObject') return true;
  const data = readMapObject(token.actor);
  return data.kind === 'siege' || data.kind === 'wall' && data.resources.hp.value > 0;
}

export function objectWallIds(actor: Actor): string[] {
  return [...new Set(readMapObject(actor).wallIds.split(',').map(id => id.trim()).filter(Boolean))];
}
