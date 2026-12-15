import { SYSTEM_ID } from '../constants.ts';
import { escapeHTML } from '../creation.ts';
import { buildUnitProfile } from '../rules.ts';
import { onBeforeAction } from '../combat/skillLifecycle.ts';
import { spendWholeAction } from '../combat/actionState.ts';
import { tokenDocumentDistance } from '../combat/apply.ts';
import { withTurnLock } from '../combat/turnLock.ts';
import { rescueTurnKey } from '../combat/rescue.ts';
import { readMapObject } from './state.ts';
import { boardSkillSnapshot } from '../combat/boardSkills.ts';

export interface ObjectInteraction {
  sceneId: string;
  tokenId: string;
  targetId: string;
  targetType: 'chest' | 'door';
  method: 'steal' | 'key';
  itemId: string;
  turnKey: string;
}

export function keyKind(item: Item): 'door' | 'chest' | null {
  if (item.type !== 'consumable') return null;
  const source = item.flags?.[SYSTEM_ID]?.sourceId;
  if (source === 'consumable.doorkey' || item.name.trim().toLowerCase() === 'door key') return 'door';
  if (source === 'consumable.chestkey' || item.name.trim().toLowerCase() === 'chest key') return 'chest';
  return null;
}

function doorPoint(token: TokenDocument, wall: WallDocument): { distance: number; point: Point } {
  const size = token.parent!.grid.size;
  const left = token.x + size / 2, right = token.x + (token.width - 0.5) * size;
  const top = token.y + size / 2, bottom = token.y + (token.height - 0.5) * size;
  const [x, y, endX, endY] = wall.c, dx = endX - x, dy = endY - y;
  const steps = [0, 1, ...(dx ? [(left - x) / dx, (right - x) / dx] : []),
    ...(dy ? [(top - y) / dy, (bottom - y) / dy] : [])].filter(t => t >= 0 && t <= 1);
  const points = steps.map(t => {
    const point = { x: x + t * dx, y: y + t * dy };
    return { point, distance: Math.max(left - point.x, point.x - right, 0) + Math.max(top - point.y, point.y - bottom, 0) };
  }).sort((a, b) => a.distance - b.distance);
  const nearest = points[0]!;
  return { point: nearest.point, distance: Math.ceil(nearest.distance / size) };
}

function reachable(token: TokenDocument, point: Point): void {
  const object = token.object;
  if (!object?.checkCollision) throw new Error('View the acting unit on the active scene before opening objects.');
  const size = token.parent!.grid.size;
  const origin = { x: token.x + token.width * size / 2, y: token.y + token.height * size / 2 };
  const length = Math.hypot(point.x - origin.x, point.y - origin.y);
  const destination = length > 1 ? { x: point.x + (origin.x - point.x) / length,
    y: point.y + (origin.y - point.y) / length } : point;
  if (object.checkCollision(destination, { origin, type: 'move', mode: 'any' })) throw new Error('A wall blocks access to this object.');
}

export async function resolveObjectInteraction(request: ObjectInteraction, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM may open map objects.');
    const scene = canvas?.scene;
    const token = canvas?.tokens?.placeables.find(entry => entry.id === request.tokenId);
    if (!scene || scene.id !== request.sceneId || token?.document.parent?.id !== scene.id
      || scene.tokens.get(token.id) !== token.document) {
      throw new Error('The active GM must view the acting unit\'s scene.');
    }
    if (!Number.isFinite(scene.grid.size) || scene.grid.size <= 0 || scene.grid.type !== 1) {
      throw new Error('Map interactions require a square-grid scene.');
    }
    if (!['chest', 'door'].includes(request.targetType) || !['steal', 'key'].includes(request.method)) {
      throw new Error('Invalid map interaction.');
    }
    onBeforeAction(token, requester);
    if (request.turnKey !== rescueTurnKey(token.document)) throw new Error('The turn changed. Choose the object again.');
    const actor = token.actor!;
    let key: Item | undefined;
    if (request.method === 'steal') {
      if (!buildUnitProfile(actor).skillList.some(skill => skill.key === 'steal' && skill.type === 'action')) {
        throw new Error('Equip Steal before unlocking objects with it.');
      }
    } else {
      key = actor.items.get(request.itemId);
      if (!key || keyKind(key) !== request.targetType || !actor.system.inventory?.items?.includes(key.id)
        || !Number.isInteger(key.system.uses) || key.system.uses <= 0) throw new Error('Carry a matching key with uses remaining.');
    }

    let target: Actor | WallDocument;
    let loot: Item | null = null;
    let rewardUuid = '';
    let snapshot = '';
    let name: string;
    if (request.targetType === 'chest') {
      const chest = scene.tokens.get(request.targetId);
      if (chest?.actor?.type !== 'mapObject' || (!requester.isGM && (chest.hidden
        || !Array.from(requester.targets).some(target => target.id === chest.id)))) throw new Error('Target a visible treasure chest first.');
      const data = readMapObject(chest.actor);
      if (data.kind !== 'chest' || chest.actorLink) throw new Error('Target an unlinked treasure chest token.');
      if (data.openState !== 'closed') throw new Error(data.openState === 'open'
        ? 'This chest has already been opened.' : 'This chest has an interrupted opening. The GM must check loot and spent resources before resetting it.');
      if (tokenDocumentDistance(token.document, chest) !== 1) throw new Error('The chest must be adjacent.');
      reachable(token.document, { x: chest.x + chest.width * scene.grid.size / 2, y: chest.y + chest.height * scene.grid.size / 2 });
      if (!data.lootUuid) throw new Error('The GM must configure this chest\'s item before it can be opened.');
      rewardUuid = data.lootUuid;
      snapshot = boardSkillSnapshot(token.document);
      const document = await fromUuid(data.lootUuid);
      if (!(document instanceof Item) || !['weapon', 'consumable'].includes(document.type)) {
        throw new Error('The chest reward is missing or is not a weapon or consumable. Ask the GM to correct it.');
      }
      loot = document;
      target = chest.actor;
      name = chest.name;
    } else {
      const wall = scene.walls.get(request.targetId);
      if (!wall?.door || (!requester.isGM && wall.door === CONST.WALL_DOOR_TYPES.SECRET)) throw new Error('Choose a visible native door.');
      if (wall.ds !== CONST.WALL_DOOR_STATES.LOCKED) throw new Error('This door is already unlocked. Use its normal Foundry door control.');
      if (wall.flags?.[SYSTEM_ID]?.opening) throw new Error('This door has an interrupted opening. The GM must check spent resources before clearing its opening flag.');
      const distance = doorPoint(token.document, wall);
      if (distance.distance > 1) throw new Error('The door must be adjacent.');
      reachable(token.document, distance.point);
      target = wall;
      name = 'Door';
    }

    // UUID lookup can yield control to another client. Revalidate before spending.
    onBeforeAction(token, requester);
    if (request.turnKey !== rescueTurnKey(token.document)) throw new Error('The turn changed. Choose the object again.');
    if (request.targetType === 'chest') {
      const chest = scene.tokens.get(request.targetId);
      if (!chest || chest.actor !== target || chest.actorLink || readMapObject(chest.actor).kind !== 'chest'
        || readMapObject(chest.actor).openState !== 'closed' || snapshot !== boardSkillSnapshot(token.document)
        || (!requester.isGM && (chest.hidden || !Array.from(requester.targets).some(target => target.id === chest.id)))
        || tokenDocumentDistance(token.document, chest) !== 1 || readMapObject(chest.actor).lootUuid !== rewardUuid) {
        throw new Error('The chest changed. Choose it again before opening.');
      }
      reachable(token.document, { x: chest.x + chest.width * scene.grid.size / 2, y: chest.y + chest.height * scene.grid.size / 2 });
    }
    if (key && (actor.items.get(key.id) !== key || !Number.isInteger(key.system.uses) || key.system.uses <= 0
      || !actor.system.inventory.items.includes(key.id))) throw new Error('The key changed. Choose it again.');
    await spendWholeAction(token);
    try {
      await target.update(request.targetType === 'chest' ? { 'system.openState': 'opening' }
        : { [`flags.${SYSTEM_ID}.opening`]: true });
      const state = (): string | boolean => request.targetType === 'chest'
        ? readMapObject(scene.tokens.get(request.targetId)!.actor!).openState
        : scene.walls.get(request.targetId)!.flags?.[SYSTEM_ID]?.opening === true;
      if (state() !== (request.targetType === 'chest' ? 'opening' : true)) throw new Error('The object update was rejected.');
      const items = actor.items.map(item => key?.id === item.id
        ? { ...item.toObject(), system: { ...item.toObject().system, uses: key.system.uses - 1 } } : item.toObject());
      const update: Record<string, unknown> = {};
      const id = loot ? foundry.utils.randomID() : '';
      const remaining = key ? key.system.uses - 1 : 0;
      if (loot) {
        const source = loot.toObject();
        items.push({ _id: id, name: source.name, img: source.img, type: source.type, system: source.system, flags: source.flags });
        const slot = loot.type === 'weapon' ? 'weapons' : 'items';
        update[`system.inventory.${slot}`] = [...actor.system.inventory[slot], id];
      }
      if (loot || key) {
        await actor.update({ ...update, items });
        if (key && actor.items.get(key.id)?.system.uses !== remaining
          || loot && (!actor.items.get(id) || !actor.system.inventory[loot.type === 'weapon' ? 'weapons' : 'items'].includes(id))) {
          throw new Error('The inventory update was rejected.');
        }
      }
      await target.update(request.targetType === 'chest' ? { 'system.openState': 'open' }
        : { ds: CONST.WALL_DOOR_STATES.OPEN, [`flags.${SYSTEM_ID}.opening`]: null });
      if (request.targetType === 'chest' ? state() !== 'open'
        : scene.walls.get(request.targetId)!.ds !== CONST.WALL_DOOR_STATES.OPEN) throw new Error('The opening update was rejected.');
    } catch (error) {
      throw new Error(`Opening was interrupted. The GM must check the object, inventory and spent action before retrying: ${error instanceof Error ? error.message : String(error)}`);
    }
    await ChatMessage.create({
      speaker: ChatMessage.getSpeaker({ token: token.document }),
      content: `<p><strong>${escapeHTML(token.name)}</strong> opened ${escapeHTML(name)} with ${key ? escapeHTML(key.name) : 'Steal'}${loot ? ` and received <strong>${escapeHTML(loot.name)}</strong>` : ''}.</p>`
    });
  });
}

export async function requestObjectInteraction(token: Token, targetId: string, targetType: 'chest' | 'door', itemId = ''): Promise<void> {
  const gm = game.users.activeGM, scene = token.document.parent;
  if (!gm || !scene) throw new Error('View the scene with an active GM before opening objects.');
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  const request: ObjectInteraction = { sceneId: scene.id, tokenId: token.id, targetId, targetType,
    method: itemId ? 'key' : 'steal', itemId, turnKey: rescueTurnKey(token.document) };
  if (gm.isSelf) return resolveObjectInteraction(request, game.user);
  await ChatMessage.create({ content: '<p>Open object requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id], flags: { [SYSTEM_ID]: { objectRequest: request } } });
}

export async function promptObjectInteraction(token: Token, itemId = ''): Promise<void> {
  const scene = token.document.parent;
  if (!scene) throw new Error('Place the acting unit on the scene.');
  const key = itemId ? token.actor?.items.get(itemId) : undefined;
  const kind = key ? keyKind(key) : null;
  if (itemId && !kind) throw new Error('Choose a Door Key or Chest Key.');
  const targets = Array.from(game.user.targets);
  const chest = targets.length === 1 && targets[0]!.actor?.type === 'mapObject' && readMapObject(targets[0]!.actor!).kind === 'chest'
    ? targets[0] : null;
  const options = [
    ...(chest && kind !== 'door' ? [{ id: chest.id, type: 'chest' as const, label: chest.name }] : []),
    ...(kind !== 'chest' ? Array.from(scene.walls).filter(wall => wall.door && wall.ds === CONST.WALL_DOOR_STATES.LOCKED
      && (game.user.isGM || wall.door !== CONST.WALL_DOOR_TYPES.SECRET) && doorPoint(token.document, wall).distance <= 1)
      .map(wall => ({ id: wall.id, type: 'door' as const,
        label: `Door (${wall.c[0] / scene.grid.size}, ${wall.c[1] / scene.grid.size})` })) : [])
  ];
  if (!options.length) throw new Error('Target an adjacent treasure chest, or stand next to a locked native door.');
  const index = await foundry.applications.api.DialogV2.prompt({
    window: { title: key ? `Use ${key.name}` : 'Steal - Unlock Object' },
    content: `<p>Opening costs a whole action${key ? ' and one key use' : ''}. Chest loot goes to this unit.</p>
      <select name="object">${options.map((entry, index) => `<option value="${index}">${escapeHTML(entry.label)}</option>`).join('')}</select>`,
    ok: { label: 'Open', callback: (_event: Event, button: HTMLButtonElement) =>
      Number((button.form?.elements.namedItem('object') as HTMLSelectElement).value) }
  });
  if (index == null) return;
  if (typeof index !== 'number' || !Number.isInteger(index) || !options[index]) throw new Error('Choose an object to open.');
  const selected = options[index]!;
  await requestObjectInteraction(token, selected.id, selected.type, itemId);
}

export function registerObjectInteractions(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const value = message.flags?.[SYSTEM_ID]?.objectRequest;
    if (value === undefined) return;
    void (async () => {
      try {
        const requester = game.users.get(userId);
        if (!requester || !value || typeof value !== 'object') throw new Error('Invalid object request.');
        const request = value as ObjectInteraction;
        if (!['sceneId', 'tokenId', 'targetId', 'itemId', 'turnKey'].every(key => typeof (value as Record<string, unknown>)[key] === 'string')) {
          throw new Error('Invalid object request.');
        }
        await resolveObjectInteraction(request, requester);
        await message.delete();
      } catch (error) {
        console.error('HoL | Object interaction failed:', error);
        const reason = error instanceof Error ? error.message : 'Unexpected object error. See the GM console.';
        ui.notifications.error(reason);
        await message.update({ content: `<p>Opening failed: ${escapeHTML(reason)} Check the object, inventory and spent action before retrying.</p>` });
      }
    })().catch(error => {
      console.error('HoL | Could not report object request:', error);
      ui.notifications.error('Could not report the object request. Ask the GM to check the object and inventory.');
    });
  });
}
