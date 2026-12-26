import { SYSTEM_ID } from './constants.ts';
import { escapeHTML, STARTING_WEAPONS } from './creation.ts';
import { commerceItem, refinedWeaponName, refineWeapon, RefinementError, resolveRefine, type CommerceItem } from './refinement.ts';
import { buffFlags, refineEffectData } from './effects/buffs.ts';
import { withTurnLock } from './combat/turnLock.ts';
import { SHOP_EXAMPLES } from './shopExamples.ts';
import { hasPersonal } from './personalSkills.ts';
import type { RefineRecord } from '../types/hol.ts';

export interface ShopOffer { id: string; item: CommerceItem; price: number | null; enabled: boolean; definitions?: CommerceItem[] }
export interface ForgeOffer { item: CommerceItem; price: number }
export interface CommerceSettings {
  revision: string;
  offers: ShopOffer[];
  refines: ForgeOffer[];
  deletedOfferIds?: string[];
  shopOpen?: boolean;
  blacksmithOpen?: boolean;
}
export interface CommerceRequest {
  id: string;
  actorUuid: string;
  kind: 'buy' | 'forge' | 'reward';
  revision: string;
  offerId?: string;
  weaponId?: string;
  weaponState?: string;
  refines?: string[];
  milestone?: number;
  baseId?: string;
  barterSacrificeId?: string;
  personalFlagRevision?: string;
  price: number;
}
interface CommerceResult { id: string; ok: boolean; error?: string }
export interface CommerceTransactionRequest {
  id: string;
  actorUuid: string;
  kind: string;
  [key: string]: unknown;
}
type CommerceTransactionHandler = (request: CommerceTransactionRequest, requester: GameUser) => Promise<void>;
const pending = new Map<string, { resolve(): void; reject(error: Error): void }>();
let transactionHandler: CommerceTransactionHandler | undefined;
let supportHandler: CommerceTransactionHandler | undefined;

export const commerceSettings = (): CommerceSettings => game.settings.get(SYSTEM_ID, 'commerce') as CommerceSettings;
export const commerceOpen = (settings: CommerceSettings, service: 'shop' | 'blacksmith'): boolean =>
  service === 'shop' ? settings.shopOpen !== false : settings.blacksmithOpen !== false;
export const weaponState = (weapon: Item): string => JSON.stringify(weapon.toObject());
export const pendingRefineRewards = (actor: Actor): number[] => [7, 17, 27].filter(level =>
  Number(actor.system.level) >= level
  && !(actor.flags?.[SYSTEM_ID]?.refineRewards as number[] | undefined)?.includes(level));

export async function commerceCatalog(includeGM = true): Promise<CommerceItem[]> {
  const names = ['hol-weapons', 'hol-consumables', 'hol-player-refines', ...(includeGM ? ['hol-gm-refines'] : [])];
  const groups = await Promise.all(names.map(async name => {
    const pack = game.packs.get(`${SYSTEM_ID}.${name}`);
    if (!pack) throw new Error(`The ${name} compendium is missing. Ask the GM to initialize the compendiums.`);
    return (await pack.getDocuments() as Item[]).map(commerceItem);
  }));
  const items = groups.flat();
  if (includeGM) for (const item of game.items) {
    if (['weapon', 'consumable', 'refine'].includes(item.type)) {
      const entry = commerceItem(item);
      if (!items.some(other => other.id === entry.id)) items.push(entry);
    }
  }
  return items;
}

async function addOwnedRefineDefinitions(catalog: CommerceItem[], actor?: Actor): Promise<CommerceItem[]> {
  const owned = actor?.items.filter(item => item.type === 'weapon').flatMap(item =>
    (item.flags?.[SYSTEM_ID]?.refineDefinitions ?? []) as CommerceItem[]) ?? [];
  for (const item of owned) if (!catalog.some(other => other.id === item.id)) catalog.push(item);
  // Legacy weapons may predate published snapshots; bundled rule definitions are public, unlike GM compendiums.
  const missing = actor?.items.filter(item => item.type === 'weapon').flatMap(item =>
    [...(item.system.innateAttributes ?? []).map((id: string) => ({ id, name: '' })),
      ...(item.system.refines ?? [])].filter((slot: { id: string }) =>
      slot.id && !catalog.some(refine => refine.id === slot.id || refine.aliases?.includes(slot.id)))
      .map((slot: { id: string; name: string }) => ({ ...slot, group: item.system.weaponGroup }))) ?? [];
  if (missing.length) {
    const response = await fetch(`systems/${SYSTEM_ID}/data/seed/refines.json`);
    if (!response.ok) throw new Error('Could not load legacy weapon Attributes. Ask the GM to check this weapon.');
    const seeds: { id: string; name: string; appliesToWeaponGroups: string[] }[] = await response.json();
    for (const slot of missing) {
      const seed = seeds.find(seed => (seed.id === slot.id || seed.name === slot.name)
        && seed.appliesToWeaponGroups.includes(slot.group));
      if (!seed) throw new Error(`The GM must republish the Attribute ${slot.name || slot.id} on this weapon.`);
      const existing = catalog.find(item => item.id === seed.id);
      if (existing) (existing.aliases ??= []).push(slot.id);
      else catalog.push({ id: seed.id, name: seed.name, img: '', type: 'refine', flags: {},
        system: seed, aliases: [slot.id] });
    }
  }
  return catalog;
}

/** Only published definitions and a character's own Attributes leave the GM catalog. */
export async function playerCommerceCatalog(actor?: Actor): Promise<CommerceItem[]> {
  const catalog = await commerceCatalog(false);
  const settings = commerceSettings();
  const published = [
    ...settings.refines.map(offer => offer.item).filter(item => item.system.category !== 'gmOnly'),
    ...settings.offers.filter(offer => offer.enabled).flatMap(offer => offer.definitions ?? [])
  ];
  for (const item of published) if (!catalog.some(other => other.id === item.id)) catalog.push(item);
  return addOwnedRefineDefinitions(catalog, actor);
}

/** Level-up rewards use the public rules catalog, independent of shop stock. */
export async function rewardCatalog(actor: Actor): Promise<{ catalog: CommerceItem[]; eligible: CommerceItem[] }> {
  const eligible = await commerceCatalog(false);
  const catalog = await addOwnedRefineDefinitions([...eligible], actor);
  return { catalog, eligible };
}

export function refineDefinitions(item: Pick<CommerceItem, 'system'>, catalog: CommerceItem[]): CommerceItem[] {
  return [...new Set<string>([...(item.system.innateAttributes ?? []),
    ...(item.system.refines ?? []).map((slot: { id: string }) => slot.id).filter(Boolean)])]
    .map(id => resolveRefine(id, catalog));
}

export function defaultShopOffers(catalog: CommerceItem[]): ShopOffer[] {
  const offers: ShopOffer[] = catalog.filter(item => item.type === 'weapon' || item.type === 'consumable')
    .map(item => ({ id: item.id, item: foundry.utils.deepClone(item), price: item.system.costG, enabled: false }));
  for (const example of SHOP_EXAMPLES) {
    const base = catalog.find(item => item.id === example.base);
    if (!base) throw new Error(`Missing example weapon base: ${example.base}.`);
    const plan = refineWeapon(base, example.refines, catalog);
    offers.push({ id: `example.${example.id}`, enabled: false, price: example.price,
      item: { ...foundry.utils.deepClone(base), id: `example.${example.id}`, name: example.name,
        system: { ...plan.system, costG: example.price } } });
  }
  for (const offer of offers) if (offer.item.type === 'weapon') offer.definitions = refineDefinitions(offer.item, catalog);
  return offers;
}

export async function saveCommerce(change: (settings: CommerceSettings) => void): Promise<void> {
  if (!game.user.isGM || !game.users.activeGM?.isSelf) throw new Error('Only the active GM may configure shops.');
  await withTurnLock(async () => {
    const settings = foundry.utils.deepClone(commerceSettings());
    change(settings);
    settings.revision = foundry.utils.randomID();
    await game.settings.set(SYSTEM_ID, 'commerce', settings);
  });
}

export function forgeQuote(weapon: Item | CommerceItem, ids: string[], settings: CommerceSettings, catalog: CommerceItem[]) {
  const plan = refineWeapon(weapon, ids, catalog);
  if (!plan.changed.length) throw new Error('Choose at least one new Attribute.');
  let cost = 200;
  for (const index of plan.changed) {
    if (!ids[index]) throw new Error('Replace an Attribute rather than paying to leave its slot empty.');
    const refine = resolveRefine(ids[index]!, catalog);
    if (refine.system.category === 'gmOnly') throw new Error('GM-only Attributes are not available at the blacksmith.');
    const offer = settings.refines.find(offer => offer.item.id === refine.id);
    if (!offer || !Number.isSafeInteger(offer.price)) throw new Error(`${refine.name} is not offered by this blacksmith.`);
    cost += offer.price;
  }
  return { ...plan, price: Math.max(0, cost) };
}

export function hasAssignedBarter(actor: Actor): boolean {
  return hasPersonal(actor, 'barter');
}

export function rewardQuote(
  actor: Actor, weapon: Item | CommerceItem, ids: string[], milestone: number, catalog: CommerceItem[], newWeapon = false,
  eligibleCatalog = catalog
) {
  if (!pendingRefineRewards(actor).includes(milestone)) throw new RefinementError('This level-up refinement is unavailable or already claimed.');
  const plan = refineWeapon(weapon, ids, catalog);
  if (plan.changed.length !== 1) throw new RefinementError('A level-up reward adds exactly one Attribute.');
  const index = plan.changed[0]!;
  if (weapon.system.refines?.[index]?.id || !ids[index]) throw new RefinementError('Free level-up refinements fill an empty slot; replacements use the blacksmith.');
  const refine = resolveRefine(ids[index]!, catalog);
  if (!eligibleCatalog.some(item => item.type === 'refine' && item.id === refine.id)) {
    throw new RefinementError('This Attribute is not available as a level-up reward.');
  }
  const firstSlot = weapon.system.refines?.[0]?.id;
  const firstIsBasic = !!firstSlot && resolveRefine(firstSlot, catalog).system.category === 'basic';
  if (milestone === 7 && index === 1 && !firstSlot) {
    throw new RefinementError('At level 7, place the first Attribute in Slot 1.');
  }
  if (!['basic', 'advanced'].includes(refine.system.category)
    || ((milestone === 7 || milestone === 17 && !firstIsBasic || newWeapon) && refine.system.category !== 'basic')) {
    throw new RefinementError('This reward requires a Basic Attribute; level 17 requires a Basic Attribute in Slot 1 to add Advanced.');
  }
  if (newWeapon) {
    const count = actor.items.filter(item => item.type === 'weapon').length;
    if (milestone !== 27 || count >= 2 || !Object.values(STARTING_WEAPONS).includes(weapon.id)
      || weapon.system.costG !== 500 || index !== 0 || weapon.system.refines?.some((slot: { id: string }) => slot.id)) {
      throw new RefinementError('Only the level 27 reward can buy a 500g basic weapon when you do not own a second weapon.');
    }
  }
  return { ...plan, price: newWeapon ? 500 : 0 };
}

function assertPrice(price: unknown): asserts price is number {
  if (!Number.isSafeInteger(price) || Number(price) < 0) throw new Error('The GM must set a valid nonnegative Gold price.');
}

/** Shared active-GM authority and serialization for all inventory and commerce writes. */
export function resolveCommerceTransaction<T>(operation: () => Promise<T>): Promise<T> {
  return withTurnLock(async () => {
    if (!game.user.isGM || !game.users.activeGM?.isSelf) {
      throw new Error('Only the active GM may process commerce transactions.');
    }
    return operation();
  });
}

export function barterPrice(price: number): number {
  if (!Number.isSafeInteger(price) || price < 0) throw new Error('The shop must set a valid nonnegative Gold price.');
  return Math.floor(price / 2);
}

/** Gold, inventory, effects and the receipt are persisted in the same Actor update. */
export async function resolveCommerce(request: CommerceRequest, requester: GameUser): Promise<void> {
  const offline = !game.users.activeGM && !game.user.isGM && requester.id === game.user.id;
  if (offline && request?.kind === 'reward') throw new Error('An active GM is required to claim level-up refinements.');
  const execute = async (): Promise<void> => {
    if (!request || !['buy', 'forge', 'reward'].includes(request.kind)
      || typeof request.id !== 'string' || !request.id || request.id.length > 64
      || typeof request.actorUuid !== 'string') throw new Error('Invalid shop request.');
    const actor = await fromUuid(request.actorUuid);
    if (!(actor instanceof Actor) || actor.type !== 'unit' || !actor.testUserPermission(requester, 'OWNER')) {
      throw new Error('You do not control this character.');
    }
    const receipts = (actor.flags?.[SYSTEM_ID]?.commerceReceipts ?? []) as string[];
    if (receipts.includes(request.id)) return;
    const settings = request.kind === 'reward' ? undefined : commerceSettings();
    if (settings && request.revision !== settings.revision) throw new Error('The shop changed. Refresh and review the new price before buying.');
    if (settings && !requester.isGM && !commerceOpen(settings, request.kind === 'buy' ? 'shop' : 'blacksmith')) {
      throw new Error(`The ${request.kind === 'buy' ? 'shop' : 'blacksmith'} is closed to players.`);
    }
    let data: CommerceItem;
    let price: number;
    let owned: Item | undefined;
    const updates: Record<string, unknown> = {};
    if (request.kind === 'buy') {
      const offer = settings!.offers.find(offer => offer.id === request.offerId && offer.enabled);
      if (!offer || !['weapon', 'consumable'].includes(offer.item.type)) throw new Error('This item is not for sale.');
      assertPrice(offer.price);
      data = foundry.utils.deepClone(offer.item);
      price = request.barterSacrificeId ? barterPrice(offer.price) : offer.price;
      if (request.barterSacrificeId) {
        if (request.personalFlagRevision !== JSON.stringify(actor.flags?.[SYSTEM_ID] ?? {})) {
          throw new Error('Character skill status changed. Refresh and review the Barter offer.');
        }
        const barter = hasAssignedBarter(actor);
        const sacrifice = actor.items.get(request.barterSacrificeId);
        const category = sacrifice?.type === 'weapon' ? 'weapons' : sacrifice?.type === 'consumable' ? 'items' : null;
        if (!barter) throw new Error('Barter must be assigned to buy at half price.');
        if (!sacrifice || !category || !actor.system.inventory[category]?.includes(sacrifice.id)) {
          throw new Error('Choose an item currently carried in this character’s inventory for Barter.');
        }
        if (actor.system.inventory.equipped === sacrifice.id) {
          throw new Error('Unequip the Barter item before offering it.');
        }
        data.flags = foundry.utils.deepClone(data.flags);
        updates.items = actor.items.filter(item => item.id !== sacrifice.id).map(item => item.toObject());
        updates[`system.inventory.${category}`] = actor.system.inventory[category].filter((id: string) => id !== sacrifice.id);
      }
      if (data.type === 'weapon') {
        data.system.costG = offer.price;
        (data.flags[SYSTEM_ID] ??= {}).refineDefinitions = offer.definitions ?? [];
      }
    } else {
      if (!Array.isArray(request.refines) || request.refines.length !== 2 || request.refines.some(id => typeof id !== 'string')) {
        throw new Error('Choose two valid refine slots.');
      }
      const catalog = offline ? await playerCommerceCatalog(actor) : await commerceCatalog();
      if (request.kind === 'reward') await addOwnedRefineDefinitions(catalog, actor);
      owned = request.weaponId ? actor.items.get(request.weaponId) : undefined;
      if (owned && (owned.type !== 'weapon' || !actor.system.inventory.weapons.includes(owned.id)
        || weaponState(owned) !== request.weaponState)) throw new Error('The weapon changed. Refresh before refining it.');
      const base = owned ? commerceItem(owned) : catalog.find(item => item.id === request.baseId && item.type === 'weapon');
      if (!base || !owned && request.kind !== 'reward') throw new Error('Choose a weapon in this character\'s inventory.');
      const plan = request.kind === 'forge' ? forgeQuote(base, request.refines, settings!, catalog)
        : rewardQuote(actor, base, request.refines, Number(request.milestone), catalog, !owned, await commerceCatalog(false));
      data = { ...base, name: refinedWeaponName(base, plan.refines), system: plan.system };
      data.flags = foundry.utils.deepClone(base.flags);
      (data.flags[SYSTEM_ID] ??= {}).refineDefinitions = refineDefinitions(data, catalog);
      price = plan.price;
      if (request.kind === 'reward') {
        updates[`flags.${SYSTEM_ID}.refineRewards`] = [
          ...((actor.flags?.[SYSTEM_ID]?.refineRewards ?? []) as number[]), request.milestone
        ];
      }
      if (owned && actor.system.inventory.equipped === owned.id) {
        const records: RefineRecord[] = [...(data.system.innateAttributes ?? []),
          ...plan.refines.map(slot => slot.id).filter(Boolean)].map(id => {
          const refine = resolveRefine(id, catalog);
          return { id: refine.id, name: refine.name, category: refine.system.category,
            tags: new Set<string>(refine.system.tags ?? []), statBonuses: refine.system.statBonuses ?? {},
            description: refine.system.description ?? '' };
        });
        const effect = refineEffectData(owned, records);
        const previous = actor.effects.filter(entry => buffFlags(entry)?.kind === 'refine');
        updates.effects = actor.effects.map(entry => buffFlags(entry)?.kind === 'refine'
          ? { ...entry.toObject(), _id: entry.id, ...(entry.id === previous[0]?.id && effect ? effect : {}),
            disabled: !(entry.id === previous[0]?.id && effect) }
          : entry.toObject());
        if (effect && !previous.length) (updates.effects as object[]).push({ ...effect, _id: foundry.utils.randomID() });
      }
    }
    assertPrice(price);
    if (price !== request.price) throw new Error('The price changed. Refresh and confirm the current total.');
    if (!Number.isSafeInteger(actor.system.money) || actor.system.money < price) throw new Error(`Not enough Gold: this costs ${price}g.`);
    if (offline && game.users.activeGM) throw new Error('A GM connected. Refresh and retry the transaction.');
    if (settings && commerceSettings().revision !== request.revision) throw new Error('The shop changed. Refresh and review the new price before buying.');
    const id = owned?.id ?? foundry.utils.randomID();
    const source = { _id: id, name: data.name, type: data.type, img: data.img, system: data.system, flags: data.flags };
    const items = (updates.items as Record<string, unknown>[] | undefined)
      ?? actor.items.map(item => item.id === owned?.id ? { ...item.toObject(), ...source } : item.toObject());
    if (!owned) items.push(source);
    const slot = data.type === 'weapon' ? 'weapons' : 'items';
    await actor.update({
      ...updates, items, 'system.money': actor.system.money - price,
      [`system.inventory.${slot}`]: [...new Set([
        ...(actor.system.inventory[slot] ?? []).filter((itemId: string) =>
          !request.barterSacrificeId || itemId !== request.barterSacrificeId), id
      ])],
      [`flags.${SYSTEM_ID}.commerceReceipts`]: [...receipts.slice(-99), request.id]
    }, offline ? { holOfflineCommerce: true } : {});
    if (!(actor.flags?.[SYSTEM_ID]?.commerceReceipts as string[] | undefined)?.includes(request.id)) {
      throw new Error('The purchase was rejected. Check your Gold and inventory before retrying.');
    }
  };
  if (offline) await withTurnLock(execute);
  else await resolveCommerceTransaction(execute);
}

export async function requestCommerce(actor: Actor, input: Omit<CommerceRequest, 'id' | 'actorUuid'>): Promise<void> {
  if (!game.users.activeGM && !game.user.isGM && input.kind !== 'reward') {
    if (!actor.isOwner) throw new Error('You do not control this character.');
    const request: CommerceRequest = { ...input, actorUuid: actor.uuid, id: foundry.utils.randomID(),
      ...(input.kind === 'buy' && input.barterSacrificeId
        ? { personalFlagRevision: JSON.stringify(actor.flags?.[SYSTEM_ID] ?? {}) } : {}) };
    return resolveCommerce(request, game.user);
  }
  return requestGMTransaction(actor, 'commerceRequest', {
    ...input,
    ...(input.kind === 'buy' && input.barterSacrificeId
      ? { personalFlagRevision: JSON.stringify(actor.flags?.[SYSTEM_ID] ?? {}) } : {})
  }, resolveCommerce);
}

/** Reuse the commerce broker so inventory operations share its authenticated GM and turn-lock path. */
export function registerCommerceTransactionHandler(handler: CommerceTransactionHandler): void {
  transactionHandler = handler;
}

export function registerSupportTransactionHandler(handler: CommerceTransactionHandler): void {
  supportHandler = handler;
}

export async function requestSupportTransaction(actor: Actor, partnerUuid: string): Promise<void> {
  if (!supportHandler) throw new Error('Support transactions are not registered.');
  return requestGMTransaction(actor, 'supportRequest', { kind: 'support', partnerUuid }, (request, requester) =>
    supportHandler!(request as CommerceTransactionRequest, requester));
}

export async function requestCommerceTransaction(
  actor: Actor, input: Omit<CommerceTransactionRequest, 'id' | 'actorUuid'>
): Promise<void> {
  if (!transactionHandler) throw new Error('Inventory transactions are not registered.');
  return requestGMTransaction(actor, 'inventoryTransactionRequest', input, (request, requester) =>
    transactionHandler!(request as CommerceTransactionRequest, requester));
}

async function requestGMTransaction<T extends { id: string; actorUuid: string }>(
  actor: Actor, flag: 'commerceRequest' | 'inventoryTransactionRequest' | 'supportRequest',
  input: Omit<T, 'id' | 'actorUuid'>,
  resolve: (request: T, requester: GameUser) => Promise<void>
): Promise<void> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to process this transaction.');
  const request = { ...input, actorUuid: actor.uuid, id: foundry.utils.randomID() } as T;
  if (gm.isSelf && game.user.isGM) return resolve(request, game.user);
  let timer: ReturnType<typeof setTimeout>;
  const answer = new Promise<void>((resolve, reject) => {
    pending.set(request.id, { resolve, reject });
    timer = setTimeout(() => reject(new Error('The GM did not confirm the transaction. Check the character and inventory before retrying.')), 60_000);
  });
  try {
    await ChatMessage.create({ content: '<p>Transaction awaiting the GM.</p>',
      whisper: [gm.id, game.user.id], flags: { [SYSTEM_ID]: { [flag]: request } } });
    await answer;
  } finally { clearTimeout(timer!); pending.delete(request.id); }
}

export function registerCommerce(): void {
  game.settings.register(SYSTEM_ID, 'commerce', {
    name: 'Shop and Blacksmith', scope: 'world', config: false, type: Object,
    default: { revision: '', offers: [], refines: [], shopOpen: true, blacksmithOpen: true }
  });
  Hooks.on('updateChatMessage', (message: ChatMessage, _changes: unknown, _options: unknown, userId: string) => {
    const result = message.flags?.[SYSTEM_ID]?.commerceResult as CommerceResult | undefined;
    if (!result || userId !== game.users.activeGM?.id) return;
    const waiting = pending.get(result.id);
    if (!waiting) return;
    if (result.ok) waiting.resolve();
    else waiting.reject(new Error(result.error ?? 'The purchase failed. Check with the GM.'));
    pending.delete(result.id);
  });
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    const request = message.flags?.[SYSTEM_ID]?.commerceRequest as CommerceRequest | undefined;
    const inventoryRequest = message.flags?.[SYSTEM_ID]?.inventoryTransactionRequest as CommerceTransactionRequest | undefined;
    const supportRequest = message.flags?.[SYSTEM_ID]?.supportRequest as CommerceTransactionRequest | undefined;
    if ((!request && !inventoryRequest && !supportRequest) || !game.users.activeGM?.isSelf) return;
    return (async () => {
      const current = request ?? inventoryRequest ?? supportRequest!;
      const result: CommerceResult = { id: current.id, ok: false };
      try {
        const requester = game.users.get(userId);
        if (!requester) throw new Error('The requesting player no longer exists.');
        if (request) await resolveCommerce(request, requester);
        else if (inventoryRequest && transactionHandler) await transactionHandler(inventoryRequest, requester);
        else if (supportRequest && supportHandler) await supportHandler(supportRequest, requester);
        else throw new Error('This transaction is not registered on the active GM.');
        result.ok = true;
      } catch (error) {
        console.error('HoL | Commerce transaction failed:', error);
        result.error = error instanceof Error ? error.message : 'Unexpected transaction error. See the GM console.';
        ui.notifications.error(result.error);
      }
      await message.update({
        content: `<p>${result.ok ? 'Transaction completed.' : `Transaction failed: ${escapeHTML(result.error)}`}</p>`,
        [`flags.${SYSTEM_ID}.commerceResult`]: result
      });
    })().catch(error => {
      console.error('HoL | Could not acknowledge shop request:', error);
      ui.notifications.error('Could not acknowledge the purchase. Check the character and GM console before retrying.');
    });
  });
}
