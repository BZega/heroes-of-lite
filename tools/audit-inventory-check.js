import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { barterPrice } = await import('../dist/modules/commerce.js');
const { gemSaleValue } = await import('../dist/modules/inventoryTransactions.js');
const gem = (name, id, costG) => ({
  name, type: 'consumable', system: { costG },
  flags: { 'heroes-of-lite': { sourceId: id } }
});

assert.equal(barterPrice(100), 50);
assert.equal(barterPrice(5), 2);
assert.throws(() => barterPrice(-1), /nonnegative/);
assert.throws(() => barterPrice(1.5), /nonnegative/);

for (const [name, id, value] of [
  ['Red Gem', 'consumable.redgem', 2500],
  ['Blue Gem', 'consumable.bluegem', 5000],
  ['White Gem', 'consumable.whitegem', 10000]
]) {
  assert.equal(gemSaleValue(gem(name, id, value)), value);
  assert.equal(gemSaleValue(gem(name, id, value - 1)), null);
}
assert.equal(gemSaleValue(gem('Iron Sword', 'weapon.iron-sword', 500)), null);
assert.equal(gemSaleValue(gem('Custom Gem', 'custom.gem', 2500)), null);

const transactions = await readFile(path.join(root, 'modules/inventoryTransactions.ts'), 'utf8');
const commerce = await readFile(path.join(root, 'modules/commerce.ts'), 'utf8');
for (const required of [
  'availableWholeAction(token, true, true)',
  'tokenDocumentDistance(source.document, target.document) !== 1',
  'alliedTypes(sourcePhase.slice(6), targetPhase.slice(6))',
  'inventoryTransferGuard',
  'tradePhase',
  'export async function openSteal(token: Token)',
  'export async function openTrade(token: Token)',
  'export async function openSell(actor: Actor)',
  'registerCommerceTransactionHandler(resolveInventoryTransaction)'
]) assert.ok(transactions.includes(required), `missing transaction guard: ${required}`);
assert.ok(commerce.includes('Only the active GM may process commerce transactions.'));
assert.ok(commerce.includes('request.barterSacrificeId ? barterPrice(offer.price)'));
assert.ok(commerce.includes('personalFlagRevision !== JSON.stringify(actor.flags?.[SYSTEM_ID] ?? {})'));
assert.ok(commerce.includes("hasPersonal(actor, 'barter')"));
assert.ok(commerce.includes('export function resolveCommerceTransaction'));

console.log('Inventory audit passed: Barter pricing, gem values, and authoritative transaction guards.');
