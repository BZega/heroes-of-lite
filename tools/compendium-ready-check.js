import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const system = 'heroes-of-lite';
let nextId = 0;
const hooks = {};
const packs = new Map();
const packNames = ['hol-weapons', 'hol-player-refines', 'hol-gm-refines', 'hol-consumables', 'hol-skills', 'hol-gm-skills', 'hol-templates-actors'];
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
  static async createDocuments(data, { pack, keepId }) {
    if (data.some(entry => entry._id)) assert.equal(keepId, true);
    const docs = data.map(entry => new MockItem(entry));
    packs.get(pack).documents.push(...docs);
    return docs;
  }
  static async updateDocuments(data, { pack }) {
    return Promise.all(data.map(entry => packs.get(pack).documents.find(doc => doc.id === entry._id).update(entry)));
  }
  static async deleteDocuments(ids, { pack }) {
    const docs = packs.get(pack).documents;
    return ids.map(id => {
      const index = docs.findIndex(doc => doc.id === id);
      assert.notEqual(index, -1);
      return docs.splice(index, 1)[0];
    });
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
const legacyHarmful = new MockItem({
  name: 'Harmful', type: 'refine', flags: { [system]: { sourceId: 'refine.harmful' }, other: { keep: true } }, system: {}
});
const gmHarmful = new MockItem({
  name: 'Harmful', type: 'refine', flags: { [system]: { sourceId: 'refine.harmful' } }, system: {}
});
const legacySkill = new MockItem({
  name: 'Distant Counter', type: 'skill', flags: { [system]: { sourceId: 'skill.gm.distant-counter' } }, system: {}
});
const customRefine = new MockItem({ name: 'Custom GM', type: 'refine', flags: {}, system: { category: 'gmOnly' } });
const playerRefines = packs.get(`${system}.hol-player-refines`);
for (const [id, name] of [['old-gm', 'Gm Only'], ['custom-gm', 'GM Only']]) {
  const folder = { id, name, toObject: () => ({ folder: null }), async delete() {
    assert.equal(playerRefines.locked, false);
    playerRefines.folders.splice(playerRefines.folders.indexOf(this), 1);
  } };
  playerRefines.folders.push(folder);
}
legacyHeavy.folder = 'old-gm'; legacyHarmful.folder = 'old-gm'; customRefine.folder = 'custom-gm';
packs.get(`${system}.hol-player-refines`).documents.push(legacyHarmful, customRefine);
packs.get(`${system}.hol-gm-refines`).documents.push(gmHarmful);
packs.get(`${system}.hol-skills`).documents.push(legacySkill);
globalThis.Item = MockItem;
globalThis.Actor = MockActor;
globalThis.TokenDocument = class {};
globalThis.Hooks = { once(name, fn) { hooks[name] = fn; } };
globalThis.foundry = {
  applications: {
    api: { HandlebarsApplicationMixin: base => base, ApplicationV2: class {} },
    sheets: { ActorSheetV2: class {}, ItemSheetV2: class {} }
  },
  abstract: { TypeDataModel: class {} },
  data: { fields: {} },
  documents: { Folder: { async createDocuments(data, { pack }) {
    const folder = { ...data[0], id: `folder${++nextId}`, toObject: () => structuredClone(data[0]) };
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
const findSeed = (pack, id) => packs.get(`${system}.${pack}`).documents.find(item => item.flags?.[system]?.sourceId === id);
assert.equal(findSeed('hol-player-refines', 'refine.heavy'), undefined);
assert.equal(findSeed('hol-gm-refines', 'refine.heavy').id, legacyHeavy.id);
assert.equal(findSeed('hol-gm-refines', 'refine.heavy').system.category, 'gmOnly');
assert.equal(findSeed('hol-gm-refines', 'refine.harmful').id, gmHarmful.id);
assert.deepEqual(gmHarmful.flags[system].legacyItemIds, [legacyHarmful.id]);
assert.deepEqual(gmHarmful.flags.other, { keep: true });
assert.ok(packs.get(`${system}.hol-player-refines`).documents.includes(customRefine));
assert.ok(!playerRefines.folders.some(folder => folder.id === 'old-gm'));
assert.ok(playerRefines.folders.some(folder => folder.id === 'custom-gm'), 'custom content keeps its folder');
assert.equal(findSeed('hol-skills', 'skill.gm.distant-counter'), undefined);
assert.equal(findSeed('hol-gm-skills', 'skill.gm.distant-counter').id, legacySkill.id);
const manifest = JSON.parse(await readFile(new URL('../system.json', import.meta.url), 'utf8'));
assert.equal(manifest.packs.find(pack => pack.name === 'hol-player-refines').label, 'Refines');
assert.ok(!manifest.packs.some(pack => ['hol-statuses', 'hol-terrain'].includes(pack.name)));
assert.ok(!manifest.packFolders.some(folder => folder.packs.some(name => ['hol-statuses', 'hol-terrain'].includes(name))));
for (const name of ['hol-gm-refines', 'hol-gm-skills']) {
  assert.deepEqual(manifest.packs.find(pack => pack.name === name).ownership, { PLAYER: 'NONE', ASSISTANT: 'OWNER' });
}
for (const name of ['scalerending', 'furflaying', 'wingclipping', 'fiendslaying']) {
  assert.ok(!findSeed('hol-player-refines', `refine.${name}`).system.appliesToWeaponGroups.includes('siege'));
  assert.deepEqual(findSeed('hol-gm-refines', `refine.siege.${name}`).system.appliesToWeaponGroups, ['siege']);
}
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
    const gmOnly = file === 'skills' && (seed.prereq?.includes('gmOnly') || seed.tags?.includes('gmOnly'));
    const doc = gmOnly ? findSeed('hol-gm-skills', seed.id) : docs.find(item => item.flags?.[system]?.sourceId === seed.id);
    assert.ok(doc, `missing ${seed.id}`);
    if (gmOnly) assert.equal(findSeed('hol-skills', seed.id), undefined);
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
assert.equal(findSeed('hol-gm-refines', 'refine.heavy').id, legacyHeavy.id);
assert.deepEqual(gmHarmful.flags[system].legacyItemIds, [legacyHarmful.id]);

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
const refine = findSeed('hol-player-refines', 'refine.scalerending');
const sourceId = refine.flags[system].sourceId;
game.items.push({ id: 'world-copy', name: 'Old copy', type: 'refine',
  flags: { [system]: { sourceId } }, system: { tags: ['old'] } });
await buildRefineIndex();
assert.equal(getRefine(legacyHarmful.id).id, gmHarmful.id);
assert.equal(getRefine(sourceId).id, refine.id);
assert.equal(getRefine('world-copy').name, 'Old copy');
const aliasCollision = { id: legacyHarmful.id, name: 'Conflicting refine', type: 'refine', flags: {}, system: {} };
game.items.push(aliasCollision);
await assert.rejects(buildRefineIndex(), /Conflicting legacy refine ID/);
assert.equal(getRefine(legacyHarmful.id).id, gmHarmful.id);
game.items.splice(game.items.indexOf(aliasCollision), 1);
const playerPack = packs.get(`${system}.hol-player-refines`);
const getDocuments = playerPack.getDocuments;
playerPack.getDocuments = async () => { throw new Error('pack unavailable'); };
await assert.rejects(buildRefineIndex(), /pack unavailable/);
assert.equal(getRefine(sourceId).id, refine.id);
playerPack.getDocuments = getDocuments;

const { moveSeededItems, withUnlockedPacks } = await import('../modules/compendium.ts');
const gmPack = packs.get(`${system}.hol-gm-refines`);
const failedSource = new MockItem({ name: 'Failed move', type: 'refine',
  flags: { [system]: { sourceId: 'refine.failed' } }, system: {} });
const failedDest = new MockItem({ name: 'Existing', type: 'refine',
  flags: { [system]: { sourceId: 'refine.failed' } }, system: {} });
playerPack.documents.push(failedSource);
gmPack.documents.push(failedDest);
const originalUpdate = MockItem.updateDocuments;
MockItem.updateDocuments = async () => [];
try {
  await assert.rejects(withUnlockedPacks([playerPack, gmPack], () =>
    moveSeededItems(playerPack, gmPack, new Set(['refine.failed']))), /preserve legacy IDs/);
  assert.ok(playerPack.documents.includes(failedSource));
  assert.ok(playerPack.locked && gmPack.locked);
} finally {
  MockItem.updateDocuments = originalUpdate;
}
const conflicting = new MockItem({ _id: failedSource.id, name: 'Other', type: 'refine', flags: {}, system: {} });
gmPack.documents.push(conflicting);
await assert.rejects(withUnlockedPacks([playerPack, gmPack], () =>
  moveSeededItems(playerPack, gmPack, new Set(['refine.failed']))), /conflicts|already used/);
assert.ok(playerPack.documents.includes(failedSource));
assert.ok(playerPack.locked && gmPack.locked);
gmPack.documents.splice(gmPack.documents.indexOf(conflicting), 1);
gmPack.documents.splice(gmPack.documents.indexOf(failedDest), 1);
const originalCreate = MockItem.createDocuments;
MockItem.createDocuments = async () => [];
try {
  await assert.rejects(withUnlockedPacks([playerPack, gmPack], () =>
    moveSeededItems(playerPack, gmPack, new Set(['refine.failed']))), /preserve document IDs/);
  assert.ok(playerPack.documents.includes(failedSource));
  assert.ok(playerPack.locked && gmPack.locked);
} finally {
  MockItem.createDocuments = originalCreate;
}

console.log('Compendium ready integration checks passed');
