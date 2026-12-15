export interface MapObjectSystem {
  kind: 'wall' | 'chest';
  maxHP: number;
  resources: { hp: { value: number } };
  openState: 'closed' | 'opening' | 'open';
  lootUuid: string;
  wallIds: string;
}

export function readMapObject(actor: Pick<Actor, 'type' | 'system'>): MapObjectSystem {
  const data = actor.system as MapObjectSystem;
  if (actor.type !== 'mapObject' || !['wall', 'chest'].includes(data.kind)
    || !Number.isInteger(data.maxHP) || data.maxHP < 20 || data.maxHP > 50
    || !Number.isInteger(data.resources?.hp?.value) || data.resources.hp.value < 0 || data.resources.hp.value > data.maxHP
    || !['closed', 'opening', 'open'].includes(data.openState)
    || typeof data.lootUuid !== 'string' || typeof data.wallIds !== 'string') {
    throw new Error('Invalid map object configuration. Ask the GM to correct its sheet.');
  }
  return data;
}

export function blocksSpace(token: TokenDocument): boolean {
  if (token.actor?.type !== 'mapObject') return true;
  const data = readMapObject(token.actor);
  return data.kind === 'wall' && data.resources.hp.value > 0;
}

export function objectWallIds(actor: Actor): string[] {
  return [...new Set(readMapObject(actor).wallIds.split(',').map(id => id.trim()).filter(Boolean))];
}
