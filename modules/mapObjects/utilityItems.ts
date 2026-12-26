import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost } from '../rules.ts';
import { terrainAtPosition, createTerrainTile } from '../automation/terrain.ts';
import { onBeforeAction } from '../combat/skillLifecycle.ts';
import { spendWholeAction } from '../combat/actionState.ts';
import { phaseRound, phaseState } from '../combat/phaseState.ts';
import { withTurnLock } from '../combat/turnLock.ts';
import { clearStatusesOnKO } from '../effects/statuses.ts';
import { isLivingActor, itemMagnitude } from '../personalSkills.ts';
import { isMovementReset } from '../combat/movementResetState.ts';

type UtilityKind = 'shineBarrier' | 'mine' | 'torch';

interface UtilityTorch {
  id: string;
  sourceActorUuid: string;
  sourceTokenUuid: string;
  sourcePhase: string;
  startedRound: number;
  lastAdvancedRound?: number;
  remaining: number;
}

interface UtilitySceneState {
  version: 1;
  torches: UtilityTorch[];
}

interface UtilityTileState {
  version: 1;
  kind: 'shineBarrier' | 'mine';
  sourceActorUuid: string;
  sourceTokenUuid: string;
  sourcePhase: string;
  startedRound: number;
  lastAdvancedRound?: number;
  remaining?: number;
  damage?: number;
  requestId?: string;
  status?: 'armed' | 'triggering' | 'resolved';
  victimActorUuid?: string;
  victimTokenUuid?: string;
}

interface UtilityRequest {
  id: string;
  sceneId: string;
  tokenId: string;
  itemId: string;
  position?: Point;
}

interface UtilityResult {
  id: string;
  ok: boolean;
  error?: string;
}

const pendingRequests = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
const utilityNames: Record<string, UtilityKind> = {
  'shine barrier': 'shineBarrier',
  mine: 'mine',
  torch: 'torch'
};
const utilitySources: Record<string, UtilityKind> = {
  'consumable.shinebarrier': 'shineBarrier',
  'consumable.mine': 'mine',
  'consumable.torch': 'torch'
};
const utilityTurns: Record<UtilityKind, number> = { shineBarrier: 3, mine: 0, torch: 2 };
const FLAG = 'utilityItem';
const STATE_FLAG = 'utilityItems';
const RECEIPT_FLAG = 'utilityReceipts';

function escaped(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function kindOf(item: Item | null | undefined): UtilityKind | null {
  if (!item || item.type !== 'consumable') return null;
  const source = item.flags?.[SYSTEM_ID]?.sourceId;
  return (typeof source === 'string' ? utilitySources[source] : undefined)
    ?? utilityNames[item.name.trim().toLowerCase()] ?? null;
}

export function isUtilityItem(item: Item): boolean {
  return kindOf(item) !== null;
}

function utilityState(scene: Scene): UtilitySceneState {
  const raw = scene.flags?.[SYSTEM_ID]?.[STATE_FLAG];
  if (raw === undefined) return { version: 1, torches: [] };
  if (!raw || typeof raw !== 'object' || (raw as Partial<UtilitySceneState>).version !== 1
    || !Array.isArray((raw as Partial<UtilitySceneState>).torches)
    || ((raw as Partial<UtilitySceneState>).torches?.length ?? 0) > 1000) {
    throw new Error('Invalid Torch state on this Scene. Ask the GM to repair its utility-item state.');
  }
  const torches = (raw as UtilitySceneState).torches;
  if (torches.some(torch => !torch || typeof torch.id !== 'string' || !torch.id || torch.id.length > 128
    || typeof torch.sourceActorUuid !== 'string' || typeof torch.sourceTokenUuid !== 'string'
    || !torch.sourceActorUuid || !torch.sourceTokenUuid || typeof torch.sourcePhase !== 'string'
    || !torch.sourcePhase || torch.sourcePhase.length > 64
    || !Number.isInteger(torch.startedRound) || torch.startedRound < 0
    || torch.lastAdvancedRound !== undefined && (!Number.isInteger(torch.lastAdvancedRound)
      || torch.lastAdvancedRound < torch.startedRound)
    || !Number.isInteger(torch.remaining) || torch.remaining < 1 || torch.remaining > utilityTurns.torch)) {
    throw new Error('Invalid Torch entry on this Scene. Ask the GM to repair its utility-item state.');
  }
  return raw as UtilitySceneState;
}

function utilityTileState(tile: TileDocument): UtilityTileState | null {
  const raw = tile.flags?.[SYSTEM_ID]?.[FLAG];
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid utility-item state on Tile ${tile.id}.`);
  const state = raw as Partial<UtilityTileState>;
  if (state.version !== 1 || !['shineBarrier', 'mine'].includes(String(state.kind))
    || typeof state.sourceActorUuid !== 'string' || !state.sourceActorUuid || state.sourceActorUuid.length > 256
    || typeof state.sourceTokenUuid !== 'string' || !state.sourceTokenUuid || state.sourceTokenUuid.length > 256
    || typeof state.sourcePhase !== 'string' || !state.sourcePhase || state.sourcePhase.length > 64
    || !Number.isInteger(state.startedRound) || Number(state.startedRound) < 0
    || state.requestId !== undefined && (typeof state.requestId !== 'string' || !state.requestId || state.requestId.length > 128)
    || state.lastAdvancedRound !== undefined && (!Number.isInteger(state.lastAdvancedRound)
      || Number(state.lastAdvancedRound) < Number(state.startedRound))
    || state.kind === 'shineBarrier' && (!Number.isInteger(state.remaining) || Number(state.remaining) < 1
      || Number(state.remaining) > utilityTurns.shineBarrier || state.damage !== undefined || state.status !== undefined)
    || state.kind === 'mine' && (!Number.isInteger(state.damage) || ![10, 20].includes(Number(state.damage))
      || state.remaining !== undefined
      || !['armed', 'triggering', 'resolved'].includes(String(state.status))
      || state.status === 'triggering' && (typeof state.victimActorUuid !== 'string' || typeof state.victimTokenUuid !== 'string'))) {
    throw new Error(`Invalid utility-item state on Tile ${tile.id}.`);
  }
  return raw as UtilityTileState;
}

function sourcePhase(token: TokenDocument): string {
  const combat = game.combat;
  const state = phaseState(combat);
  if (state && combat) {
    const combatant = combat.combatants.find(entry => entry.token?.uuid === token.uuid);
    const type = combatant ? state.assignments[combatant.id] : undefined;
    if (type) return type;
  }
  return `disposition:${token.disposition ?? 0}`;
}

function squareCells(token: TokenDocument, size: number): Array<[number, number]> {
  const width = Math.max(1, Math.ceil(token.width));
  const height = Math.max(1, Math.ceil(token.height));
  const left = Math.round(token.x / size);
  const top = Math.round(token.y / size);
  const cells: Array<[number, number]> = [];
  for (let dy = -1; dy <= height; dy++) {
    for (let dx = -1; dx <= width; dx++) {
      if (dx >= 0 && dx < width && dy >= 0 && dy < height) continue;
      cells.push([(left + dx) * size, (top + dy) * size]);
    }
  }
  return cells;
}

function overlapsToken(scene: Scene, x: number, y: number, size: number): boolean {
  return Array.from(scene.tokens ?? []).some(other =>
    x < other.x + other.width * size && x + size > other.x
    && y < other.y + other.height * size && y + size > other.y);
}

function inSceneBounds(scene: Scene, x: number, y: number, size: number): boolean {
  const bounds = scene.dimensions;
  if (bounds && Number.isFinite(bounds.sceneX) && Number.isFinite(bounds.sceneY)
    && Number.isFinite(bounds.sceneWidth) && Number.isFinite(bounds.sceneHeight)) {
    return x >= bounds.sceneX && y >= bounds.sceneY
      && x + size <= bounds.sceneX + bounds.sceneWidth && y + size <= bounds.sceneY + bounds.sceneHeight;
  }
  return true;
}

function deleteTile(scene: Scene, id: string): Promise<TileDocument[]> {
  const document = scene as Scene & { deleteEmbeddedDocuments(type: 'Tile', ids: string[]): Promise<TileDocument[]> };
  return document.deleteEmbeddedDocuments('Tile', [id]);
}

function overlapsUtilityTile(scene: Scene, x: number, y: number, size: number): boolean {
  return Array.from(scene.tiles ?? []).some(tile => {
    const state = utilityTileState(tile);
    return !!state && state.status !== 'resolved'
      && x < tile.x + tile.width && x + size > tile.x && y < tile.y + tile.height && y + size > tile.y;
  });
}

function tileLegal(token: TokenDocument, position: Point): boolean {
  const scene = token.parent;
  if (!scene || !Number.isFinite(scene.grid.size) || scene.grid.size <= 0 || scene.grid.type !== 1) return false;
  const size = scene.grid.size;
  const x = Math.floor(position.x / size) * size;
  const y = Math.floor(position.y / size) * size;
  if (x !== position.x || y !== position.y || overlapsToken(scene, x, y, size)
    || !inSceneBounds(scene, x, y, size) || overlapsUtilityTile(scene, x, y, size)) return false;
  const profile = buildUnitProfile(token.actor!);
  const key = terrainAtPosition(scene, { x: x + size / 2 - token.width * size / 2,
    y: y + size / 2 - token.height * size / 2 }, token);
  return terrainMoveCost(key, profile).passable;
}

export function utilityDestinations(token: Token): Point[] {
  const scene = token.document.parent;
  if (!scene || !token.actor || !Number.isFinite(scene.grid.size) || scene.grid.size <= 0 || scene.grid.type !== 1) return [];
  return squareCells(token.document, scene.grid.size).map(([x, y]) => ({ x, y }))
    .filter(position => tileLegal(token.document, position));
}

function requireUseItem(token: Token, itemId: string, requester: GameUser): { actor: Actor; item: Item; kind: UtilityKind } {
  const actor = token.actor;
  const item = actor?.items.get(itemId);
  const kind = kindOf(item);
  if (!actor || actor.type !== 'unit' || !item || !kind
    || !Array.isArray(actor.system.inventory?.items) || !actor.system.inventory.items.includes(itemId)) {
    throw new Error('That utility consumable is not in this unit\'s inventory.');
  }
  if (!actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
  if (!Number.isInteger(item.system?.uses) || Number(item.system.uses) <= 0) {
    throw new Error(`${item.name} has no valid uses remaining.`);
  }
  return { actor, item, kind };
}

function receiptIds(actor: Actor): string[] {
  const value = actor.flags?.[SYSTEM_ID]?.[RECEIPT_FLAG];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20000 || !value.every(entry => typeof entry === 'string')) {
    throw new Error('Invalid utility-item receipts on this unit. Ask the GM to repair its sheet.');
  }
  return value as string[];
}

async function consumeUse(actor: Actor, item: Item, requestId: string): Promise<void> {
  const receipts = receiptIds(actor);
  if (receipts.includes(requestId)) return;
  const uses = Number(item.system?.uses);
  if (!Number.isInteger(uses) || uses <= 0) throw new Error(`${item.name} has no valid uses remaining.`);
  const items = actor.items.map(entry => {
    const source = entry.toObject();
    if (entry.id === item.id) source.system.uses = uses - 1;
    return source;
  });
  await actor.update({
    items,
    [`flags.${SYSTEM_ID}.${RECEIPT_FLAG}`]: [...receipts, requestId]
  });
  if (!receiptIds(actor).includes(requestId) || Number(actor.items.get(item.id)?.system?.uses) !== uses - 1) {
    throw new Error('The utility item was not consumed. Check the unit before retrying.');
  }
}

function tokenForRequest(scene: Scene, request: UtilityRequest): Token | undefined {
  return canvas?.tokens?.placeables.find(entry => entry.id === request.tokenId
    && entry.document.parent?.id === scene.id);
}

function validateDestination(token: Token, kind: UtilityKind, position: Point | undefined): Point | undefined {
  if (kind === 'torch') {
    if (position !== undefined) throw new Error('Torch does not need a target square.');
    return undefined;
  }
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    throw new Error('Choose an adjacent empty square.');
  }
  if (!utilityDestinations(token).some(entry => entry.x === position.x && entry.y === position.y)) {
    throw new Error('That square is no longer an adjacent, empty, legal square. Choose again.');
  }
  return position;
}

async function announce(message: string, actor?: Actor, whisper?: string[]): Promise<void> {
  await ChatMessage.create({
    speaker: actor ? ChatMessage.getSpeaker({ actor }) : undefined,
    content: `<p class="hol-chat-line">${message}</p>`,
    ...(whisper ? { whisper } : {})
  });
}

async function createUtilityEffect(
  token: Token, kind: UtilityKind, position: Point | undefined, requestId: string
): Promise<void> {
  const actor = token.actor!;
  const scene = token.document.parent!;
  const round = phaseRound(game.combat);
  const phase = sourcePhase(token.document);
  if (kind === 'torch') {
    const current = utilityState(scene);
    const torch: UtilityTorch = {
      id: requestId, sourceActorUuid: actor.uuid, sourceTokenUuid: token.document.uuid,
      sourcePhase: phase, startedRound: round, remaining: utilityTurns.torch
    };
    await scene.setFlag(SYSTEM_ID, STATE_FLAG, { ...current, torches: [...current.torches, torch] });
    const gm = game.users.activeGM;
    const notice = `<strong>${escaped(actor.name)}</strong> used Torch. Active GM: reveal adjacent Fog Zones `
      + `using the established GM-managed visibility controls. Torch lasts 2 source turns; it does not `
      + `change native sight or automate Zones.`;
    await announce(notice, actor);
    if (gm?.isSelf) ui.notifications?.info('Torch used: reveal adjacent Fog Zones using the established GM-managed visibility controls.');
    return;
  }

  const image = kind === 'shineBarrier'
    ? 'icons/environment/settlement/city-wall.webp'
    : 'icons/environment/traps/trap-jaw-steel.webp';
  const tile = await createTerrainTile(kind === 'shineBarrier' ? 'wall' : 'plain', position!, 1, 1, image);
  const effect: UtilityTileState = kind === 'shineBarrier'
    ? { version: 1, kind, sourceActorUuid: actor.uuid, sourceTokenUuid: token.document.uuid,
      sourcePhase: phase, startedRound: round, remaining: utilityTurns.shineBarrier, requestId }
    : { version: 1, kind, sourceActorUuid: actor.uuid, sourceTokenUuid: token.document.uuid,
      sourcePhase: phase, startedRound: round, damage: 10 * itemMagnitude(actor), requestId, status: 'armed' };
  try {
    await tile.setFlag(SYSTEM_ID, FLAG, effect);
  } catch (error) {
    await deleteTile(scene, tile.id).catch(() => []);
    throw error;
  }
  if (kind === 'shineBarrier') {
    await announce(`<strong>${escaped(actor.name)}</strong> created an impassable Shine Barrier at `
      + `(${Math.round(position!.x / scene.grid.size) + 1}, ${Math.round(position!.y / scene.grid.size) + 1}); `
      + `it expires after 3 source turns.`, actor);
  } else {
    await announce(`<strong>${escaped(actor.name)}</strong> placed a Mine at `
      + `(${Math.round(position!.x / scene.grid.size) + 1}, ${Math.round(position!.y / scene.grid.size) + 1}). `
      + `The first unit to end a move there takes ${effect.damage} damage; the Mine then disappears.`, actor);
  }
}

async function resolveUtilityUse(
  token: Token, itemId: string, position: Point | undefined, requester: GameUser, requestId: string
): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve utility items.');
    if (!token.actor || token.actor.type !== 'unit' || !token.actor.testUserPermission(requester, 'OWNER')) {
      throw new Error('You do not control this unit.');
    }
    const knownReceipts = token.actor ? receiptIds(token.actor) : [];
    if (knownReceipts.includes(requestId)) return;
    const { actor, item, kind } = requireUseItem(token, itemId, requester);
    const target = validateDestination(token, kind, position);
    onBeforeAction(token, requester, true);
    if (token.document.parent?.id !== canvas?.scene?.id) throw new Error('The unit is no longer on the active scene.');
    await spendWholeAction(token, true);
    await consumeUse(actor, item, requestId);
    await createUtilityEffect(token, kind, target, requestId);
  });
}

function legalSquaresMessage(token: Token, entries: Point[]): string {
  const size = token.document.parent!.grid.size;
  return entries.map((entry, index) => {
    const x = Math.round(entry.x / size) + 1, y = Math.round(entry.y / size) + 1;
    return `<label><input type="radio" name="square" value="${index}" ${index === 0 ? 'checked' : ''}> `
      + `(${x}, ${y})</label>`;
  }).join('<br>');
}

export async function promptUtilityItem(token: Token, itemId: string): Promise<void> {
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  const initial = requireUseItem(token, itemId, game.user);
  let position: Point | undefined;
  if (initial.kind !== 'torch') {
    const choices = utilityDestinations(token);
    if (!choices.length) throw new Error('There is no adjacent empty legal square.');
    const selected = await foundry.applications.api.DialogV2.prompt({
      window: { title: initial.kind === 'mine' ? 'Place Mine' : 'Create Shine Barrier' },
      content: `<p>Choose an adjacent empty legal square. The location will be revalidated by the active GM.</p>`
        + legalSquaresMessage(token, choices),
      ok: { label: 'Use Item', callback: (_event: Event, button: HTMLButtonElement) => {
        const index = Number((button.form?.elements.namedItem('square') as RadioNodeList | null)?.value);
        if (!Number.isInteger(index) || !choices[index]) throw new Error('Choose a valid adjacent square.');
        return index;
      } }
    }) as number | null | undefined;
    if (selected === null || selected === undefined) return;
    position = choices[selected];
    if (!position || !token.actor?.isOwner) throw new Error('The item or unit changed while choosing a square.');
    requireUseItem(token, itemId, game.user);
    if (!utilityDestinations(token).some(entry => entry.x === position!.x && entry.y === position!.y)) {
      throw new Error('That square is no longer available. Choose again.');
    }
  }
  const request: UtilityRequest = {
    id: foundry.utils.randomID(), sceneId: token.document.parent?.id ?? '',
    tokenId: token.id, itemId, ...(position ? { position } : {})
  };
  if (!request.sceneId) throw new Error('The unit must be on a Scene.');
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to use utility items.');
  if (gm.isSelf && game.user.isGM) {
    await resolveUtilityUse(token, itemId, position, game.user, request.id);
    return;
  }
  let timer: ReturnType<typeof setTimeout>;
  const answer = new Promise<void>((resolve, reject) => {
    pendingRequests.set(request.id, { resolve, reject });
    timer = setTimeout(() => reject(new Error('The GM did not resolve the utility-item request. Check the unit before retrying.')), 60_000);
  });
  try {
    await ChatMessage.create({
      content: '<p>Utility item requested; awaiting the active GM.</p>',
      whisper: [gm.id, game.user.id],
      flags: { [SYSTEM_ID]: { utilityItemRequest: request } }
    });
    await answer;
  } finally {
    clearTimeout(timer!);
    pendingRequests.delete(request.id);
  }
}

function readRequest(value: unknown): UtilityRequest | null {
  if (!value || typeof value !== 'object') return null;
  const request = value as Partial<UtilityRequest>;
  if (typeof request.id !== 'string' || !request.id || request.id.length > 128
    || typeof request.sceneId !== 'string' || !request.sceneId || request.sceneId.length > 128
    || typeof request.tokenId !== 'string' || !request.tokenId || request.tokenId.length > 128
    || typeof request.itemId !== 'string' || !request.itemId || request.itemId.length > 128
    || request.position !== undefined && (!request.position || !Number.isFinite(request.position.x)
      || !Number.isFinite(request.position.y))) return null;
  return request as UtilityRequest;
}

function escapeError(error: unknown): string {
  return escaped(error instanceof Error ? error.message : 'Unexpected utility-item error. See the GM console.');
}

async function processRequest(message: ChatMessage, userId: string, request: UtilityRequest): Promise<void> {
  const requester = game.users.get(userId);
  if (!requester) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the utility item\'s scene.');
  }
  const token = tokenForRequest(canvas.scene, request);
  if (!token) throw new Error('The acting unit is no longer on the scene.');
  await resolveUtilityUse(token, request.itemId, request.position, requester, request.id);
}

function readUtilityResult(value: unknown): UtilityResult | null {
  if (!value || typeof value !== 'object') return null;
  const result = value as Partial<UtilityResult>;
  if (typeof result.id !== 'string' || typeof result.ok !== 'boolean'
    || result.error !== undefined && typeof result.error !== 'string') return null;
  return result as UtilityResult;
}

function actorReceipts(actor: Actor): string[] {
  const value = actor.flags?.[SYSTEM_ID]?.mineReceipts;
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new Error('Invalid Mine damage receipts. Ask the GM to repair the unit.');
  }
  return value as string[];
}

function locateActor(uuid: string): Actor | undefined {
  const actor = game.actors?.contents?.find(entry => entry.uuid === uuid);
  if (actor) return actor;
  const scene = canvas?.scene;
  return scene ? Array.from(scene.tokens).map(token => token.actor).find(entry => entry?.uuid === uuid) ?? undefined : undefined;
}

async function finishMine(tile: TileDocument, state: UtilityTileState, victim?: TokenDocument): Promise<void> {
  const scene = tile.parent;
  if (!scene || state.kind !== 'mine') throw new Error('The Mine is not on a Scene.');
  const sceneKey = `${scene.id}:${tile.id}`;
  if (state.status === 'resolved') {
    await deleteTile(scene, tile.id);
    return;
  }
  const target = state.status === 'triggering'
    ? locateActor(state.victimActorUuid!)
    : victim?.actor;
  const victimToken = state.status === 'triggering'
    ? scene.tokens.get(state.victimTokenUuid!)
    : victim;
  if (!target || target.type !== 'unit') throw new Error('The Mine victim is no longer available.');
  const receipts = actorReceipts(target);
  if (!receipts.includes(sceneKey)) {
    const currentHP = Number(target.system.resources?.hp?.value);
    if (!Number.isInteger(currentHP) || currentHP < 0) throw new Error('The Mine victim has invalid HP.');
    const hp = Math.max(0, currentHP - Number(state.damage));
    await target.update({
      'system.resources.hp.value': hp,
      [`flags.${SYSTEM_ID}.mineReceipts`]: [...receipts, sceneKey]
    });
    if (!actorReceipts(target).includes(sceneKey)) throw new Error('Mine damage was not persisted; the Mine remains marked for recovery.');
    if (currentHP > 0 && hp === 0 && !isLivingActor(target)) await clearStatusesOnKO(target);
  }
  await tile.setFlag(SYSTEM_ID, FLAG, { ...state, status: 'resolved' });
  await deleteTile(scene, tile.id);
  const victimName = escaped(victimToken?.name ?? target.name);
  await announce(`<strong>${victimName}</strong> triggered a Mine and took ${Number(state.damage)} damage. The Mine was removed.`);
}

async function checkMinesForToken(token: TokenDocument, position: Point = token): Promise<void> {
  if (!game.users.activeGM?.isSelf || token.actor?.type !== 'unit' || !token.parent) return;
  const scene = token.parent;
  const size = scene.grid.size;
  for (const tile of Array.from(scene.tiles)) {
    const state = utilityTileState(tile);
    if (state?.kind !== 'mine') continue;
    if (state.status === 'resolved') {
      await finishMine(tile, state);
      continue;
    }
    if (state.status === 'triggering') {
      await finishMine(tile, state);
      continue;
    }
    const tileCenterX = tile.x + tile.width / 2;
    const tileCenterY = tile.y + tile.height / 2;
    if (tileCenterX < position.x || tileCenterY < position.y
      || tileCenterX >= position.x + token.width * size || tileCenterY >= position.y + token.height * size) continue;
    const triggering: UtilityTileState = {
      ...state, status: 'triggering', victimActorUuid: token.actor.uuid, victimTokenUuid: token.uuid
    };
    await tile.setFlag(SYSTEM_ID, FLAG, triggering);
    await finishMine(tile, triggering, token);
    return;
  }
}

export async function triggerMineOnMovement(token: Token | TokenDocument): Promise<void> {
  const document = (token as Token).document ?? token as TokenDocument;
  return withTurnLock(() => checkMinesForToken(document));
}

async function expireTorch(scene: Scene, state: UtilitySceneState, round: number, phaseType: string): Promise<void> {
  const updated: UtilityTorch[] = [];
  const expired: UtilityTorch[] = [];
  for (const torch of state.torches) {
    if (torch.sourcePhase !== phaseType || round <= (torch.lastAdvancedRound ?? torch.startedRound)) {
      updated.push(torch);
      continue;
    }
    if (torch.remaining <= 1) expired.push(torch);
    else updated.push({ ...torch, remaining: torch.remaining - 1, lastAdvancedRound: round });
  }
  if (!expired.length && updated.length === state.torches.length
    && updated.every((entry, index) => entry.remaining === state.torches[index]?.remaining
      && entry.lastAdvancedRound === state.torches[index]?.lastAdvancedRound)) return;
  await scene.setFlag(SYSTEM_ID, STATE_FLAG, { ...state, torches: updated });
  if (expired.length && updated.length === 0) {
    await announce('Torch duration ended. Active GM: conceal any Fog Zones revealed solely for Torch, '
      + 'while preserving visibility granted by other sources.');
    if (game.users.activeGM?.isSelf) {
      ui.notifications?.info('No Torch remains. Conceal Fog Zones revealed solely for Torch, if appropriate.');
    }
  }
}

/** Call from the active-GM phase advance after the new phase state has been persisted. */
export async function advanceUtilityPhase(combat: Combat | null, phaseType: string): Promise<void> {
  if (!game.users.activeGM?.isSelf || !combat || typeof phaseType !== 'string' || !phaseType) return;
  const scene = combat.scene ?? canvas?.scene ?? null;
  if (!scene) return;
  const round = phaseRound(combat);
  await expireTorch(scene, utilityState(scene), round, phaseType);
  for (const tile of Array.from(scene.tiles)) {
    const state = utilityTileState(tile);
    if (state?.kind !== 'shineBarrier' || state.sourcePhase !== phaseType
      || round <= (state.lastAdvancedRound ?? state.startedRound)) continue;
    if (Number(state.remaining) <= 1) {
      await deleteTile(scene, tile.id);
      await announce(`Shine Barrier from ${escaped(locateActor(state.sourceActorUuid)?.name ?? 'a unit')} expired.`);
    } else {
      await tile.setFlag(SYSTEM_ID, FLAG, {
        ...state, remaining: Number(state.remaining) - 1, lastAdvancedRound: round
      });
    }
  }
}

export function registerUtilityItems(): void {
  Hooks.on('updateChatMessage', (message: ChatMessage, _changes: unknown, _options: unknown, userId: string) => {
    const result = readUtilityResult(message.flags?.[SYSTEM_ID]?.utilityItemResult);
    if (!result || userId !== game.users.activeGM?.id) return;
    const waiting = pendingRequests.get(result.id);
    if (!waiting) return;
    if (result.ok) waiting.resolve();
    else waiting.reject(new Error(result.error ?? 'The utility-item request failed.'));
    pendingRequests.delete(result.id);
  });
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    const request = readRequest(message.flags?.[SYSTEM_ID]?.utilityItemRequest);
    if (!request || !game.users.activeGM?.isSelf) return;
    return (async () => {
      const result: UtilityResult = { id: request.id, ok: false };
      try {
        await processRequest(message, userId, request);
        result.ok = true;
      } catch (error) {
        result.error = error instanceof Error ? error.message : 'Unexpected utility-item error. See the GM console.';
        console.error('HoL | Utility item request failed:', error);
        ui.notifications?.error(result.error);
      }
      await message.update({
        content: `<p>${result.ok ? 'Utility item used.' : `Utility item failed: ${escapeError(result.error)}`}</p>`,
        [`flags.${SYSTEM_ID}.utilityItemResult`]: result
      });
    })();
  });
  Hooks.on('moveToken', (token: TokenDocument, movement: TokenMovementData) => {
    if (!game.users.activeGM?.isSelf || isMovementReset(token) || !movement?.destination
      || !Number.isFinite(movement.destination.x) || !Number.isFinite(movement.destination.y)) return;
    const destination = { x: movement.destination.x, y: movement.destination.y };
    void withTurnLock(() => checkMinesForToken(token, destination)).catch(error => {
      console.error('HoL | Mine trigger failed:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Mine trigger failed. See the GM console.');
    });
  });
  Hooks.on('canvasReady', () => {
    if (!game.users.activeGM?.isSelf || !canvas?.scene) return;
    for (const token of canvas.scene.tokens) {
      const size = canvas.scene.grid.size;
      if (Array.from(canvas.scene.tiles).some(tile => {
        const state = utilityTileState(tile);
        const tileCenterX = tile.x + tile.width / 2;
        const tileCenterY = tile.y + tile.height / 2;
        const occupied = tileCenterX >= token.x && tileCenterX < token.x + token.width * size
          && tileCenterY >= token.y && tileCenterY < token.y + token.height * size;
        return state?.kind === 'mine' && (state.status === 'triggering' || state.status === 'resolved' || occupied);
      })) {
        void triggerMineOnMovement(token).catch(error => {
          console.error('HoL | Mine recovery failed:', error);
          ui.notifications?.error('Mine recovery failed. See the GM console.');
        });
      }
    }
  });
}
