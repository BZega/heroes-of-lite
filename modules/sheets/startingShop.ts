import { SYSTEM_ID } from '../constants.ts';
import { creationCatalog, creationPermissions, escapeHTML, sourceId } from '../creation.ts';

const buying = new Set<string>();

export async function buyStartingItem(actor: Actor, item: Item): Promise<void> {
  if (!actor.isOwner || buying.has(actor.uuid)) throw new Error('A purchase is unavailable or already being saved.');
  const permissions = creationPermissions(actor);
  if (!(item.type === 'weapon' ? permissions.weapons : item.type === 'consumable' && permissions.purchases)) throw new Error('The GM has not authorized this starting purchase.');
  const price = item.system.costG;
  if (!Number.isInteger(price) || price < 0 || price > actor.system.money) throw new Error('Not enough Gold, or this item has no valid purchase price.');
  const data = item.toObject();
  delete data._id;
  const id = foundry.utils.randomID();
  const slot = item.type === 'weapon' ? 'weapons' : 'items';
  buying.add(actor.uuid);
  try {
    await actor.update({
      'system.money': actor.system.money - price,
      items: [...actor.items.map(item => item.toObject()), { ...data, _id: id }],
      [`system.inventory.${slot}`]: [...actor.system.inventory[slot], id]
    });
    if (!actor.items.get(id)) throw new Error('The purchase was rejected; check the character before retrying.');
  } finally { buying.delete(actor.uuid); }
}

export async function openStartingShop(actor: Actor): Promise<void> {
  const permissions = creationPermissions(actor);
  if (!actor.isOwner || !permissions.purchases && !permissions.weapons) throw new Error('The GM must enable starting purchases.');
  const catalog = (await creationCatalog()).filter(item => item.type === 'consumable' && permissions.purchases
    || item.type === 'weapon' && permissions.weapons);
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'GM-Authorized Starting Purchases' },
    content: `<p>Gold available: ${actor.system.money} G. Purchases deduct Gold; they are not additional free grants.</p><select name="item">${catalog.filter(item =>
      Number.isInteger(item.system.costG) && item.system.costG >= 0).map(item =>
      `<option value="${escapeHTML(sourceId(item))}">${escapeHTML(item.name)} - ${item.system.costG} G</option>`).join('')}</select>`,
    ok: { label: 'Buy One', callback: (_event: Event, button: HTMLButtonElement) => new FormData(button.form!).get('item') }
  });
  if (result === null || result === undefined) return;
  const item = catalog.find(item => sourceId(item) === result);
  if (!item) throw new Error('Choose an available starting purchase.');
  await buyStartingItem(actor, item);
  ui.notifications.info(`Purchased ${item.name}.`);
}
