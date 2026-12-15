import assert from 'node:assert/strict';
import { refreshSeededItems, removeEmptyFolders, withUnlockedPacks } from '../modules/compendium.ts';

const system = 'heroes-of-lite';
const pack = {
  collection: `${system}.test`,
  folders: [],
  documents: [],
  async getDocuments() { return this.documents; }
};
let nextId = 0;
const calls = [];
globalThis.foundry = {
  documents: {
    Folder: {
      async createDocuments(data, options) {
        assert.equal(options.pack, pack.collection);
        const folder = { ...data[0], id: `folder${++nextId}` };
        pack.folders.push(folder);
        calls.push('folder');
        return [folder];
      }
    }
  }
};
globalThis.Item = class {
  static async createDocuments(data, options) {
    assert.equal(options.pack, pack.collection);
    for (const entry of data) pack.documents.push({ ...structuredClone(entry), id: `item${++nextId}` });
    calls.push('create');
  }
  static async updateDocuments(data, options) {
    assert.deepEqual(options, { pack: pack.collection, diff: false, recursive: false });
    for (const entry of data) {
      const doc = pack.documents.find(item => item.id === entry._id);
      assert.ok(doc);
      Object.assign(doc, structuredClone(entry));
    }
    calls.push('update');
  }
};

const seed = {
  id: 'skill.example', name: 'Example', type: 'skill', img: 'icons/example.webp',
  folderName: 'Action', system: { tags: ['new'] }, flags: { skillKey: 'skill.example' }
};
const custom = { id: 'custom', name: 'Custom', flags: {}, system: { tags: ['custom'] } };
pack.documents.push(custom);

await refreshSeededItems(pack, [seed]);
const created = pack.documents.find(doc => doc.flags?.[system]?.sourceId === seed.id);
assert.ok(created);
const originalId = created.id;
assert.equal(created.flags[system].skillKey, seed.id);
assert.equal(pack.folders.length, 1);
created.system = { tags: ['old'], stale: true };
created.flags = { other: { keep: true }, [system]: { sourceId: seed.id, custom: 'keep', skillKey: 'stale' } };
await refreshSeededItems(pack, [seed]);
assert.equal(created.id, originalId);
assert.deepEqual(created.system, { tags: ['new'] });
assert.deepEqual(created.flags, { other: { keep: true }, [system]: { sourceId: seed.id, custom: 'keep', skillKey: seed.id } });
assert.deepEqual(custom, { id: 'custom', name: 'Custom', flags: {}, system: { tags: ['custom'] } });
assert.equal(pack.folders.length, 1);
assert.equal(pack.documents.length, 2);

const before = calls.length;
await assert.rejects(refreshSeededItems(pack, [seed, seed]), /Duplicate seed ID/);
assert.equal(calls.length, before);
pack.documents.push({ id: 'duplicate', flags: { [system]: { sourceId: seed.id } } });
await assert.rejects(refreshSeededItems(pack, [seed]), /Duplicate seed ID/);
assert.equal(calls.length, before);

const lockCalls = [];
const oldFolders = pack.folders;
const oldDocuments = pack.documents;
const deleted = [];
pack.folders = [
  { id: 'empty', name: 'GM Only', folder: null },
  { id: 'custom', name: 'GM Only', folder: null },
  { id: 'parent', name: 'GM Only', folder: null },
  { id: 'child', name: 'Custom nested folder', folder: 'parent' },
  { id: 'unrelated', name: 'Keep', folder: null }
].map(source => ({
  ...source, toObject() { return { ...source }; },
  async delete() { deleted.push(this.id); pack.folders.splice(pack.folders.indexOf(this), 1); }
}));
pack.documents = [{ toObject: () => ({ folder: 'custom' }) }];
await removeEmptyFolders(pack, new Set(['GM Only']));
assert.deepEqual(deleted, ['empty']);
assert.deepEqual(pack.folders.map(folder => folder.id), ['custom', 'parent', 'child', 'unrelated']);
await removeEmptyFolders(pack, new Set(['GM Only']));
assert.deepEqual(deleted, ['empty'], 'cleanup must be idempotent');
const cancelled = pack.folders.find(folder => folder.id === 'unrelated');
cancelled.name = 'GM Only';
cancelled.delete = async () => {};
await assert.rejects(removeEmptyFolders(pack, new Set(['GM Only'])), /Could not remove empty folder/);
pack.folders = oldFolders;
pack.documents = oldDocuments;

const locked = name => ({
  locked: true,
  async configure({ locked: value }) { this.locked = value; lockCalls.push(`${name}:${value}`); }
});
const first = locked('first');
const second = locked('second');
await assert.rejects(withUnlockedPacks([first, second], async () => { throw new Error('failed'); }), /failed/);
assert.equal(first.locked, true);
assert.equal(second.locked, true);
assert.deepEqual(lockCalls, ['first:false', 'second:false', 'first:true', 'second:true']);

const badLock = locked('bad');
badLock.configure = async ({ locked: value }) => {
  if (value) throw new Error('restore failed');
  badLock.locked = value;
};
const goodLock = locked('good');
await assert.rejects(withUnlockedPacks([badLock, goodLock], async () => {}), /restore compendium locks/);
assert.equal(goodLock.locked, true);

console.log('Compendium refresh checks passed');
