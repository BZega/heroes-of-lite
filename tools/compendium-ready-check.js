import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const system = 'heroes-of-lite';
let nextId = 0;
const hooks = {};
const packs = new Map();
const packNames = ['hol-weapons', 'hol-player-refines', 'hol-gm-refines', 'hol-consumables', 'hol-skills', 'hol-templates-actors'];
for (const name of packNames) {
  const collection = `${system}.${name}`;
  packs.set(collection, {
    collection, documentName: name === 'hol-templates-actors' ? 'Actor' : 'Item',
    locked: true, folders: [], documents: [],
    async configure({ locked }) { this.locked = locked; },
    async getDocuments() { return this.documents; }
  });
}
packs[Symbol.iterator] = function* () { yield* this.values(); };

class MockItem {
  constructor(data) {
    Object.assign(this, structuredClone(data));
    this.id = data._id ?? `item${++nextId}`;
  }
  async update(data) { Object.assign(this, structuredClone(data)); return this; }
  toObject() {
    return structuredClone({ _id: this.id, name: this.name, type: this.type, img: this.img,
      folder: this.folder, system: this.system, flags: this.flags });
  }
  static async createDocuments(data, { pack }) {
    const docs = data.map(entry => new MockItem(entry));
    packs.get(pack).documents.push(...docs);
    return docs;
  }
  static async updateDocuments(data, { pack }) {
    return Promise.all(data.map(entry => packs.get(pack).documents.find(doc => doc.id === entry._id).update(entry)));
  }
}
class MockActor {
  constructor(data) {
    Object.assign(this, structuredClone(data));
    this.id = `actor${++nextId}`;
    this.items = [];
    this.items.get = id => this.items.find(item => item.id === id);
  }
  async update(data) { Object.assign(this, structuredClone(data)); return this; }
  async createEmbeddedDocuments(type, data) {
    assert.equal(type, 'Item');
    const docs = data.map(entry => new MockItem(entry));
    this.items.push(...docs);
    return docs;
  }
  static async createDocuments(data, { pack }) {
    const docs = data.map(entry => new MockActor(entry));
    packs.get(pack).documents.push(...docs);
    return docs;
  }
}
const legacyHeavy = new MockItem({
  name: 'Heavy', type: 'refine', flags: { [system]: { sourceId: 'refine.heavy' } },
  system: { category: 'basic' }
});
packs.get(`${system}.hol-player-refines`).documents.push(legacyHeavy);
globalThis.Item = MockItem;
globalThis.Actor = MockActor;
globalThis.Hooks = { once(name, fn) { hooks[name] = fn; } };
globalThis.foundry = {
  applications: {
    api: { HandlebarsApplicationMixin: base => base, ApplicationV2: class {} },
    sheets: { ActorSheetV2: class {}, ItemSheetV2: class {} }
  },
  abstract: { TypeDataModel: class {} },
  data: { fields: {} },
  documents: { Folder: { async createDocuments(data, { pack }) {
    const folder = { ...data[0], id: `folder${++nextId}` };
    packs.get(pack).folders.push(folder);
    return [folder];
  } } }
};
let messages = 0;
const errors = [];
globalThis.ui = { notifications: { error: message => errors.push(message) } };
globalThis.game = {
  items: [], actors: [], packs,
  user: { isGM: true }, users: { activeGM: { isSelf: true } },
  settings: { get: () => 999 },
  socket: { on() {}, emit() { messages++; } }
};
globalThis.fetch = async path => {
  const file = path.split('/').at(-1);
  const data = await readFile(new URL(`../data/seed/${file}`, import.meta.url), 'utf8');
  return { ok: true, async json() { return JSON.parse(data); } };
};

await import('../hol.ts');
await hooks.ready();
assert.deepEqual(errors, []);
assert.equal(messages, 1);
assert.equal(legacyHeavy.system.category, 'gmOnly');
assert.equal(legacyHeavy.system.costG, null);
assert.equal(packs.get(`${system}.hol-gm-refines`).documents.some(item => item.flags?.[system]?.sourceId === 'refine.heavy'), false);
const findSeed = (pack, id) => packs.get(`${system}.${pack}`).documents.find(item => item.flags?.[system]?.sourceId === id);
assert.equal(findSeed('hol-weapons', 'weapon.siege.magicorb').system.range.min, 3);
assert.equal(findSeed('hol-weapons', 'weapon.siege.magicorb').system.costG, null);
for (const id of ['incapacitating', 'enraging', 'enfeebling', 'recover']) {
  assert.equal(findSeed('hol-player-refines', `refine.${id}`).system.costG, 600);
}
assert.equal(findSeed('hol-player-refines', 'refine.evenbrighter').system.category, 'advanced');
assert.equal(findSeed('hol-player-refines', 'refine.oddlyglowing').system.category, 'advanced');
for (const [file, name] of [['skills', 'hol-skills'], ['consumables', 'hol-consumables']]) {
  const seeds = JSON.parse(await readFile(new URL(`../data/seed/${file}.json`, import.meta.url), 'utf8'));
  const docs = packs.get(`${system}.${name}`).documents;
  for (const seed of seeds) {
    const doc = docs.find(item => item.flags?.[system]?.sourceId === seed.id);
    assert.ok(doc, `missing ${seed.id}`);
    assert.equal(doc.system.effect, seed.effect, `effect for ${seed.id}`);
    if (file === 'skills') {
      assert.deepEqual(doc.system.prerequisite, seed.prereq ?? [], `prerequisites for ${seed.id}`);
      assert.equal(doc.system.requiredCharge, Number.parseInt(seed.requiredCharge ?? '0', 10), `charge for ${seed.id}`);
    } else {
      for (const field of ['range', 'uses', 'costG']) assert.equal(doc.system[field], seed[field], `${field} for ${seed.id}`);
    }
  }
}
const actors = packs.get(`${system}.hol-templates-actors`).documents;
assert.equal(actors.length, 4);
const actor = actors[0];
const actorId = actor.id;
const weapon = actor.items.get(actor.system.inventory.equipped);
const weaponId = weapon.id;
assert.equal(weapon.flags[system].sourceId, 'weapon.sword.iron');
const custom = new MockItem({ name: 'Custom', type: 'weapon', flags: {}, system: {} });
actor.items.push(custom);
actor.system.inventory.weapons.push(custom.id);
actor.flags.other = { keep: true };
weapon.system.might = 999;

await hooks.ready();
assert.deepEqual(errors, []);
assert.equal(messages, 2);
assert.equal(actors.length, 4);
assert.equal(actor.id, actorId);
assert.equal(actor.system.inventory.equipped, weaponId);
assert.notEqual(weapon.system.might, 999);
assert.ok(actor.system.inventory.weapons.includes(custom.id));
assert.deepEqual(actor.flags.other, { keep: true });
assert.ok([...packs.values()].every(pack => pack.locked));

const normalFetch = globalThis.fetch;
globalThis.fetch = async path => {
  const response = await normalFetch(path);
  if (!path.endsWith('actor-templates.json')) return response;
  const data = await response.json();
  data[0]._seedRefs.weapons = ['weapon.missing'];
  return { ok: true, async json() { return data; } };
};
weapon.system.might = 777;
const originalError = console.error;
console.error = () => {};
try {
  await hooks.ready();
} finally {
  console.error = originalError;
}
assert.match(errors.at(-1), /seeding failed/);
assert.equal(weapon.system.might, 777);
assert.ok([...packs.values()].every(pack => pack.locked));

const { buildRefineIndex, getRefine } = await import('../modules/refineIndex.ts');
const refine = packs.get(`${system}.hol-player-refines`).documents[0];
const sourceId = refine.flags[system].sourceId;
game.items.push({ id: 'world-copy', name: 'Old copy', type: 'refine',
  flags: { [system]: { sourceId } }, system: { tags: ['old'] } });
await buildRefineIndex();
assert.equal(getRefine(sourceId).id, refine.id);
assert.equal(getRefine('world-copy').name, 'Old copy');
const playerPack = packs.get(`${system}.hol-player-refines`);
const getDocuments = playerPack.getDocuments;
playerPack.getDocuments = async () => { throw new Error('pack unavailable'); };
await assert.rejects(buildRefineIndex(), /pack unavailable/);
assert.equal(getRefine(sourceId).id, refine.id);
playerPack.getDocuments = getDocuments;

console.log('Compendium ready integration checks passed');
