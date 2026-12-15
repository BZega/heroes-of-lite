import { SYSTEM_ID } from './constants.ts';
import { buildUnitProfile } from './rules.ts';
import { skillKey } from './combat/actionSkills.ts';
import {
  availableWholeAction, halfActionsUsed
} from './combat/actionState.ts';
import { phaseState, unitPhase } from './combat/phaseState.ts';
import { alliedTypes } from './combat/skillLifecycle.ts';
import { tokenDocumentDistance } from './combat/apply.ts';
import {
  registerCommerceTransactionHandler, requestCommerceTransaction, resolveCommerceTransaction,
  type CommerceTransactionRequest
} from './commerce.ts';

type TransactionKind = 'steal' | 'trade' | 'sell';
type InventoryItemSource = Record<string, unknown> & { _id?: string };
interface InventoryRequest extends CommerceTransactionRequest {
  kind: TransactionKind;
  sceneId?: string;
  sourceTokenId?: string;
  targetTokenId?: string;
  giveItemId?: string;
  takeItemId?: string;
  itemId?: string;
  price?: number;
}
interface PhaseContext { combatant: Combatant; round: number; type: string; key: string }
type InventoryCategory = 'weapons' | 'items';
const GEM_VALUES: Record<string, number> = {
  'consumable.redgem': 2500, 'consumable.bluegem': 5000, 'consumable.whitegem': 10000
};
const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export function gemSaleValue(item: Pick<Item, 'name' | 'type' | 'system' | 'flags'>): number | null {
  if (item.type !== 'consumable') return null;
  const sourceId = String(item.flags?.[SYSTEM_ID]?.sourceId ?? '');
  const name = item.name.toLowerCase();
  const entry = Object.entries(GEM_VALUES).find(([id]) => sourceId === id || id.endsWith(name.replace(/\s+/g, '')));
  if (!entry || item.system.costG !== entry[1]) return null;
  return entry[1];
}

function isAssignedSkill(actor: Actor, key: string): boolean {
  return (actor.system.skills ?? []).some((id: string | null) => {
    const skill = id ? actor.items.get(id) : null;
    return !!skill && skill.type === 'skill' && skill.system.type === 'action' && skillKey(skill) === key;
  });
}

function phaseContext(token: Token): PhaseContext {
  const combat = game.combat;
  const state = phaseState(combat);
  if (!combat || !state || state.index < 0 || state.blocked) {
    throw new Error('Start a running, configured encounter phase before this action.');
  }
  const combatant = availableWholeAction(token, true, true)!;
  const type = state.types[state.index]!;
  return { combatant, round: state.round, type, key: `${combat.id}:${state.round}:${type}` };
}

function currentToken(sceneId: string, tokenId: string): Token {
  const scene = game.scenes.get(sceneId);
  const document = scene?.tokens.get(tokenId);
  const placeables = canvas?.tokens?.placeables as unknown as Token[] | undefined;
  const token = document && placeables?.find(entry => entry.document.uuid === document.uuid);
  if (!document || !token || token.document.uuid !== document.uuid || document.parent?.id !== sceneId) {
    throw new Error('The unit is no longer available on that scene. Ask the GM to load the scene and retry.');
  }
  return token;
}

function validatePair(source: Token, target: Token, requester: GameUser, expected: 'ally' | 'opponent'): PhaseContext {
  const sourceActor = source.actor, targetActor = target.actor;
  if (!sourceActor || sourceActor.type !== 'unit' || !sourceActor.testUserPermission(requester, 'OWNER')) {
    throw new Error('You do not control the acting character.');
  }
  if (!targetActor || targetActor.type !== 'unit' || sourceActor.uuid === targetActor.uuid
    || source.document.parent?.id !== target.document.parent?.id) {
    throw new Error('Choose a different unit on the same scene.');
  }
  const context = phaseContext(source);
  const sourcePhase = unitPhase(game.combat, source.document);
  const targetPhase = unitPhase(game.combat, target.document);
  if (!sourcePhase || !targetPhase) throw new Error('Both units must be assigned to encounter phases.');
  const ally = alliedTypes(sourcePhase.slice(6), targetPhase.slice(6));
  if (ally !== (expected === 'ally')) {
    throw new Error(expected === 'ally' ? 'Trade requires a party ally.' : 'Steal requires an opponent.');
  }
  if (tokenDocumentDistance(source.document, target.document) !== 1) {
    throw new Error(expected === 'ally' ? 'Trade requires an adjacent ally.' : 'Steal requires an adjacent opponent.');
  }
  return context;
}

function inventoryItems(actor: Actor): Item[] {
  const inventory = actor.system.inventory;
  const equipped = inventory?.equipped;
  const ids = new Set<string>([...(inventory?.weapons ?? []), ...(inventory?.items ?? [])]);
  return Array.from(ids).flatMap(id => {
    const item = actor.items.get(id);
    return item && id !== equipped && ['weapon', 'consumable'].includes(item.type) ? [item] : [];
  });
}

function carriedItem(actor: Actor, id: string): { item: Item; category: InventoryCategory } {
  const item = actor.items.get(id);
  const category: InventoryCategory | null = item?.type === 'weapon' ? 'weapons'
    : item?.type === 'consumable' ? 'items' : null;
  if (!item || !category || !actor.system.inventory[category]?.includes(id)) {
    throw new Error('Choose an item currently carried in the character’s inventory.');
  }
  if (actor.system.inventory.equipped === id) throw new Error('Equipped weapons cannot be transferred.');
  return { item, category };
}

function actorGuard(actor: Actor): unknown {
  return actor.flags?.[SYSTEM_ID]?.inventoryTransferGuard;
}

function receipts(actor: Actor): string[] {
  return (actor.flags?.[SYSTEM_ID]?.inventoryTransactionReceipts ?? []) as string[];
}

function assertTransferReady(first: Actor, second: Actor, request: InventoryRequest): void {
  if (actorGuard(first) || actorGuard(second)) {
    throw new Error('A previous two-character inventory transaction was interrupted. Stop and ask the GM to reconcile both inventories before retrying.');
  }
  if (receipts(first).includes(request.id) || receipts(second).includes(request.id)) {
    throw new Error('This transaction was already partly applied and is protected by its transfer guard. Ask the GM to reconcile it.');
  }
}

function sourceData(item: Item, id: string): InventoryItemSource {
  const data = item.toObject();
  data._id = id;
  return data as InventoryItemSource;
}

function transferUpdate(
  actor: Actor, remove: Item | undefined, receive: Item | undefined, requestId: string
): Record<string, unknown> {
  const categoryFor = (item: Item): InventoryCategory => item.type === 'weapon' ? 'weapons' : 'items';
  const removedIds = remove ? new Set([remove.id]) : new Set<string>();
  const items = actor.items.filter(item => !removedIds.has(item.id))
    .map(item => item.toObject() as InventoryItemSource);
  const inventory: Record<InventoryCategory, string[]> = {
    weapons: (actor.system.inventory.weapons ?? []).filter((id: string) => !removedIds.has(id)),
    items: (actor.system.inventory.items ?? []).filter((id: string) => !removedIds.has(id))
  };
  if (receive) {
    const category = categoryFor(receive);
    const id = actor.items.get(receive.id) ? foundry.utils.randomID() : receive.id;
    items.push(sourceData(receive, id));
    inventory[category] = [...new Set([...inventory[category], id])];
  }
  return {
    items,
    'system.inventory.weapons': inventory.weapons,
    'system.inventory.items': inventory.items,
    [`flags.${SYSTEM_ID}.inventoryTransactionReceipts`]: [...receipts(actor).slice(-99), requestId]
  };
}

async function transferActors(
  request: InventoryRequest, first: Actor, second: Actor,
  firstGives?: Item, secondGives?: Item, beforeApply?: () => Promise<void>
): Promise<void> {
  assertTransferReady(first, second, request);
  const guard = { id: request.id, kind: request.kind, first: first.uuid, second: second.uuid, stage: 'preparing' };
  let firstGuarded = false;
  try {
    await first.setFlag(SYSTEM_ID, 'inventoryTransferGuard', guard);
    firstGuarded = true;
    await second.setFlag(SYSTEM_ID, 'inventoryTransferGuard', guard);
  } catch (error) {
    if (!firstGuarded) throw new Error('Could not establish the inventory transfer guard. No items were moved.');
    throw new Error(`Could not establish both transfer guards. The first character remains locked for GM reconciliation. ${error instanceof Error ? error.message : ''}`);
  }
  try {
    await beforeApply?.();
    await first.update(transferUpdate(first, firstGives, secondGives, request.id));
    await first.setFlag(SYSTEM_ID, 'inventoryTransferGuard', { ...guard, stage: 'first-updated' });
    await second.update(transferUpdate(second, secondGives, firstGives, request.id));
    await second.setFlag(SYSTEM_ID, 'inventoryTransferGuard', { ...guard, stage: 'both-updated' });
    await first.unsetFlag(SYSTEM_ID, 'inventoryTransferGuard');
    await second.unsetFlag(SYSTEM_ID, 'inventoryTransferGuard');
  } catch (error) {
    throw new Error(`The inventory transfer was interrupted and is guarded against duplicate application. Do not retry; ask the GM to reconcile both characters. ${error instanceof Error ? error.message : ''}`);
  }
}

function validateEnvelope(value: CommerceTransactionRequest): InventoryRequest {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id || value.id.length > 64
    || typeof value.actorUuid !== 'string' || !['steal', 'trade', 'sell'].includes(value.kind)) {
    throw new Error('Invalid inventory transaction request.');
  }
  return value as InventoryRequest;
}

async function resolveSteal(request: InventoryRequest, requester: GameUser, actor: Actor): Promise<void> {
  if (typeof request.sceneId !== 'string' || typeof request.sourceTokenId !== 'string'
    || typeof request.targetTokenId !== 'string') throw new Error('Invalid Steal request.');
  const source = currentToken(request.sceneId, request.sourceTokenId);
  const target = currentToken(request.sceneId, request.targetTokenId);
  if (source.actor?.uuid !== actor.uuid) throw new Error('The acting character changed. Refresh and retry.');
  const context = validatePair(source, target, requester, 'opponent');
  if (!isAssignedSkill(actor, 'steal')) throw new Error('Steal must be assigned to use this action.');
  const victim = target.actor!;
  const options = inventoryItems(victim);
  if (request.itemId === 'gold') {
    const gold = Number(victim.system.level) * 10;
    if (!Number.isSafeInteger(gold) || gold < 0 || !Number.isSafeInteger(actor.system.money)
      || !Number.isSafeInteger(actor.system.money + gold)) throw new Error('The Gold reward cannot be applied safely.');
    if (receipts(actor).includes(request.id)) return;
    await context.combatant.update({
      [`flags.${SYSTEM_ID}.wholeAction`]: { round: context.round, type: context.type }
    });
    await actor.update({
      'system.money': actor.system.money + gold,
      [`flags.${SYSTEM_ID}.inventoryTransactionReceipts`]: [...receipts(actor).slice(-99), request.id]
    });
    return;
  }
  const item = options.find(entry => entry.id === request.itemId);
  if (!item) throw new Error('Choose a current, unequipped item carried by the opponent.');
  if (buildUnitProfile(actor).totals.spd <= buildUnitProfile(victim).totals.spd) {
    throw new Error('Steal only succeeds when your Speed is higher than the opponent’s.');
  }
  assertTransferReady(actor, victim, request);
  await transferActors(request, actor, victim, undefined, item, async () => {
    await context.combatant.update({
      [`flags.${SYSTEM_ID}.wholeAction`]: { round: context.round, type: context.type }
    });
  });
}

async function resolveTrade(request: InventoryRequest, requester: GameUser, actor: Actor): Promise<void> {
  if (typeof request.sceneId !== 'string' || typeof request.sourceTokenId !== 'string'
    || typeof request.targetTokenId !== 'string') throw new Error('Invalid Trade request.');
  const source = currentToken(request.sceneId, request.sourceTokenId);
  const target = currentToken(request.sceneId, request.targetTokenId);
  if (source.actor?.uuid !== actor.uuid) throw new Error('The acting character changed. Refresh and retry.');
  const context = validatePair(source, target, requester, 'ally');
  const state = phaseState(game.combat)!;
  const tradePhase = context.combatant.flags?.[SYSTEM_ID]?.tradePhase;
  if (tradePhase === context.key) throw new Error('This character has already initiated a Trade this phase.');
  const give = request.giveItemId ? carriedItem(actor, request.giveItemId).item : undefined;
  const take = request.takeItemId ? carriedItem(target.actor!, request.takeItemId).item : undefined;
  if (!give && !take) throw new Error('Select at least one item to transfer.');
  assertTransferReady(actor, target.actor!, request);
  let gmApproved = false;
  if (!target.actor!.testUserPermission(requester, 'OWNER')) {
    const approvalSnapshot = (): string => JSON.stringify({
      source: source.document.toObject(), target: target.document.toObject(),
      firstInventory: actor.system.inventory, firstItems: actor.items.map(item => item.toObject()),
      firstFlags: actor.flags,
      secondInventory: target.actor!.system.inventory, secondItems: target.actor!.items.map(item => item.toObject()),
      secondFlags: target.actor!.flags,
      phase: phaseState(game.combat)
    });
    const snapshot = approvalSnapshot();
    const approved = await foundry.applications.api.DialogV2.confirm({
      window: { title: 'GM Approval - Trade' },
      content: `<p>Approve ${escape(source.name)} trading with ${escape(target.name)}?</p>
        <p>Offered: ${escape(give?.name ?? 'Nothing')}<br>Requested: ${escape(take?.name ?? 'Nothing')}</p>`
    });
    if (!approved) throw new Error('The GM did not approve this Trade. No items were moved.');
    gmApproved = true;
    if (!game.user.isGM || !game.users.activeGM?.isSelf || snapshot !== approvalSnapshot()) {
      throw new Error('The battlefield or inventory changed during GM approval. Review and retry.');
    }
    validatePair(source, target, requester, 'ally');
    if (give) carriedItem(actor, give.id);
    if (take) carriedItem(target.actor!, take.id);
  }
  if (!target.actor!.testUserPermission(requester, 'OWNER') && !gmApproved) {
    throw new Error('Control of the recipient changed. Ask the GM to approve the Trade and retry.');
  }
  const used = halfActionsUsed(source);
  if (used >= 2) throw new Error('This character has already spent both half actions this phase.');
  const phase = { round: state.round, type: state.types[state.index]! };
  await transferActors(request, actor, target.actor!, give, take, async () => {
    await context.combatant.update({
      [`flags.${SYSTEM_ID}.halfActions`]: { ...phase, count: used + 1 },
      [`flags.${SYSTEM_ID}.tradePhase`]: context.key,
      ...(used + 1 === 2 ? { [`flags.${SYSTEM_ID}.wholeAction`]: phase } : {})
    });
  });
}

async function resolveSale(request: InventoryRequest, requester: GameUser, actor: Actor): Promise<void> {
  if (typeof request.itemId !== 'string' || !Number.isSafeInteger(request.price)) {
    throw new Error('Choose a gem and confirm its current sale value.');
  }
  if (receipts(actor).includes(request.id)) return;
  const item = actor.items.get(request.itemId);
  const category = item?.type === 'consumable' ? 'items' : null;
  if (!item || !category || !actor.system.inventory.items?.includes(item.id)) {
    throw new Error('Choose a gem currently carried in this character’s inventory.');
  }
  const value = gemSaleValue(item);
  if (value === null) throw new Error('Only Red Gems, Blue Gems and White Gems can be redeemed here.');
  if (request.price !== value) throw new Error('The gem value changed. Refresh and confirm the current amount.');
  if (!Number.isSafeInteger(actor.system.money) || !Number.isSafeInteger(actor.system.money + value)) {
    throw new Error('The Gold total cannot be applied safely.');
  }
  await actor.update({
    items: actor.items.filter(entry => entry.id !== item.id)
      .map(entry => entry.toObject() as InventoryItemSource),
    'system.inventory.items': actor.system.inventory.items.filter((id: string) => id !== item.id),
    'system.money': actor.system.money + value,
    [`flags.${SYSTEM_ID}.inventoryTransactionReceipts`]: [...receipts(actor).slice(-99), request.id]
  });
}

export async function resolveInventoryTransaction(value: CommerceTransactionRequest, requester: GameUser): Promise<void> {
  await resolveCommerceTransaction(async () => {
    const request = validateEnvelope(value);
    const actor = await fromUuid(request.actorUuid);
    if (!(actor instanceof Actor) || actor.type !== 'unit' || !actor.testUserPermission(requester, 'OWNER')) {
      throw new Error('You do not control the acting character.');
    }
    if (request.kind === 'steal') return resolveSteal(request, requester, actor);
    if (request.kind === 'trade') return resolveTrade(request, requester, actor);
    return resolveSale(request, requester, actor);
  });
}

export function registerInventoryTransactions(): void {
  registerCommerceTransactionHandler(resolveInventoryTransaction);
}

async function choose(title: string, prompt: string, options: { value: string; label: string }[]): Promise<string | null> {
  if (!options.length) throw new Error('There are no eligible choices.');
  if (options.length === 1) return options[0]!.value;
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title },
    content: `<p>${prompt}</p><select name="choice">${options.map(option =>
      `<option value="${escape(option.value)}">${escape(option.label)}</option>`).join('')}</select>`,
    ok: { label: 'Choose', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form?.elements.namedItem('choice') as HTMLSelectElement).value }
  });
  return result == null ? null : String(result);
}

export async function openSteal(token: Token): Promise<void> {
  const actor = token.actor;
  if (!actor?.isOwner || !isAssignedSkill(actor, 'steal')) throw new Error('Choose a character you control with Steal assigned.');
  phaseContext(token);
  const phase = unitPhase(game.combat, token.document);
  if (!phase) throw new Error('The acting unit is not assigned to a phase.');
  const opponents = Array.from(token.document.parent?.tokens ?? []).filter(doc => doc.actor?.type === 'unit'
    && doc.actor.uuid !== actor.uuid && unitPhase(game.combat, doc)
    && !alliedTypes(phase.slice(6), unitPhase(game.combat, doc)!.slice(6))
    && tokenDocumentDistance(token.document, doc) === 1).map(doc => ({
      value: doc.id, label: doc.name
    }));
  if (!opponents.length) throw new Error('There is no adjacent opponent to Steal from.');
  const targetId = await choose('Steal', 'Choose an adjacent opponent.', opponents);
  if (!targetId) return;
  const target = token.document.parent!.tokens.get(targetId)!;
  const victim = target.actor!;
  const options = inventoryItems(victim);
  const gold = Number(victim.system.level) * 10;
  const loot = [
    ...(Number.isSafeInteger(gold) && gold > 0 ? [{ value: 'gold', label: `${gold} Gold` }] : []),
    ...options.map(item => ({ value: item.id, label: item.name }))
  ];
  if (buildUnitProfile(actor).totals.spd <= buildUnitProfile(victim).totals.spd) {
    if (!loot.some(option => option.value === 'gold')) throw new Error('Your Speed is not higher, and this opponent has no Gold reward available.');
    const choice = await choose('Steal Gold', 'Your Speed is not higher, so an item cannot be stolen. Choose generated Gold instead.', loot.filter(option => option.value === 'gold'));
    if (!choice) return;
    await requestCommerceTransaction(actor, { kind: 'steal', sceneId: token.document.parent!.id,
      sourceTokenId: token.id, targetTokenId: targetId, itemId: choice });
    ui.notifications.info(`Stole ${gold} generated Gold from ${victim.name}.`);
    return;
  }
  if (!loot.length) throw new Error('This opponent has no eligible item or Gold reward.');
  const choice = await choose('Steal Loot', 'Choose an unequipped item or generated Gold.', loot);
  if (!choice) return;
  await requestCommerceTransaction(actor, { kind: 'steal', sceneId: token.document.parent!.id,
    sourceTokenId: token.id, targetTokenId: targetId, itemId: choice });
  ui.notifications.info(choice === 'gold'
    ? `Stole ${gold} generated Gold from ${victim.name}.`
    : `Stole ${options.find(item => item.id === choice)?.name ?? 'an item'} from ${victim.name}.`);
}

export async function openTrade(token: Token): Promise<void> {
  const actor = token.actor;
  if (!actor?.isOwner) throw new Error('Choose a character you control.');
  const context = phaseContext(token);
  if (context.combatant.flags?.[SYSTEM_ID]?.tradePhase === context.key) {
    throw new Error('This character has already initiated a Trade this phase.');
  }
  const phase = unitPhase(game.combat, token.document);
  if (!phase) throw new Error('The acting unit is not assigned to a phase.');
  const allies = Array.from(token.document.parent?.tokens ?? []).filter(doc => doc.actor?.type === 'unit'
    && doc.actor.uuid !== actor.uuid && unitPhase(game.combat, doc)
    && alliedTypes(phase.slice(6), unitPhase(game.combat, doc)!.slice(6))
    && tokenDocumentDistance(token.document, doc) === 1).map(doc => ({ value: doc.id, label: doc.name }));
  const targetId = await choose('Trade', 'Choose an adjacent ally. The GM will approve if you do not own that character.', allies);
  if (!targetId) return;
  const target = token.document.parent!.tokens.get(targetId)!;
  const give = await choose('Offer an Item', 'Choose an item to give, or skip this step.', [
    { value: '', label: 'Give nothing' },
    ...inventoryItems(actor).map(item => ({ value: item.id, label: item.name }))
  ]);
  if (give == null) return;
  const take = await choose('Receive an Item', 'Choose an item to receive, or skip this step.', [
    { value: '', label: 'Receive nothing' },
    ...inventoryItems(target.actor!).map(item => ({ value: item.id, label: item.name }))
  ]);
  if (take == null) return;
  const givenName = give ? actor.items.get(give)?.name : '';
  const receivedName = take ? target.actor?.items.get(take)?.name : '';
  await requestCommerceTransaction(actor, {
    kind: 'trade', sceneId: token.document.parent!.id, sourceTokenId: token.id, targetTokenId: targetId,
    ...(give ? { giveItemId: give } : {}), ...(take ? { takeItemId: take } : {})
  });
  ui.notifications.info(`Trade completed${givenName ? `; gave ${givenName}` : ''}${receivedName ? `; received ${receivedName}` : ''}.`);
}

export async function openSell(actor: Actor): Promise<void> {
  if (!actor.isOwner || actor.type !== 'unit') throw new Error('Choose a character you control.');
  const gems: { value: string; label: string; price: number }[] = (actor.system.inventory.items ?? []).flatMap((id: string) => {
    const item = actor.items.get(id);
    const value = item ? gemSaleValue(item) : null;
    return item && value !== null ? [{ value: item.id, label: `${item.name} — ${value} Gold`, price: value }] : [];
  });
  if (!gems.length) throw new Error('This character carries no Red, Blue or White Gems to redeem.');
  const itemId = await choose('Redeem Gem', 'Sell one carried gem for its full stated value.', gems);
  if (!itemId) return;
  const selected = gems.find(entry => entry.value === itemId)!;
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: { title: 'Confirm Gem Redemption' },
    content: `<p>Redeem ${escape(selected.label)}? The gem will be removed and the Gold added.</p>`
  });
  if (!confirmed) return;
  await requestCommerceTransaction(actor, { kind: 'sell', itemId, price: selected.price });
  ui.notifications.info(`Redeemed ${selected.label}.`);
}
