import { SYSTEM_ID } from './constants.ts';

export interface SeededItem {
  id: string;
  name: string;
  type: string;
  img: string;
  folderName: string;
  system: Record<string, unknown>;
  flags?: Record<string, unknown>;
}

/** Never prune a folder containing custom documents or child folders. */
export async function removeEmptyFolders(pack: CompendiumCollection, names: ReadonlySet<string>): Promise<void> {
  const documents = await pack.getDocuments();
  const folders = Array.from(pack.folders);
  for (const folder of folders) {
    if (!names.has(folder.name) || documents.some(doc => doc.toObject().folder === folder.id)
      || folders.some(child => child.toObject().folder === folder.id)) continue;
    await folder.delete();
    if (Array.from(pack.folders).some(entry => entry.id === folder.id)) {
      throw new Error(`Could not remove empty folder ${folder.name} in ${pack.collection}.`);
    }
  }
}

/**
 * Move known seeded items between packs. Copy first, preserving their document
 * IDs where possible, so a failed move never deletes the only copy.
 */
export async function moveSeededItems(
  source: CompendiumCollection, destination: CompendiumCollection, seedIds: ReadonlySet<string>
): Promise<void> {
  const sourceDocs = await source.getDocuments();
  const destinationDocs = await destination.getDocuments();
  const bySourceId = new Map<string, FoundryDocument>();
  const byId = new Map(destinationDocs.map(doc => [doc.id, doc]));
  for (const doc of destinationDocs) {
    const id = doc.flags?.[SYSTEM_ID]?.['sourceId'];
    if (typeof id !== 'string' || !seedIds.has(id)) continue;
    if (bySourceId.has(id)) throw new Error(`Duplicate seed ID ${id} in ${destination.collection}.`);
    bySourceId.set(id, doc);
  }
  const moves = sourceDocs.filter(doc => {
    const id = doc.flags?.[SYSTEM_ID]?.['sourceId'];
    return typeof id === 'string' && seedIds.has(id);
  });
  const seen = new Set<string>();
  const creates: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  for (const doc of moves) {
    const sourceId = doc.flags[SYSTEM_ID]!['sourceId'] as string;
    if (seen.has(sourceId)) throw new Error(`Duplicate seed ID ${sourceId} in ${source.collection}.`);
    seen.add(sourceId);
    const existing = bySourceId.get(sourceId);
    const aliases = (item: FoundryDocument): string[] => {
      const value = item.flags?.[SYSTEM_ID]?.['legacyItemIds'];
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && !!id) : [];
    };
    const idsToPreserve = new Set([doc.id, ...aliases(doc), ...(existing ? aliases(existing) : [])]);
    for (const other of [...sourceDocs, ...destinationDocs]) {
      if (other === doc || other === existing) continue;
      const otherSource = other.flags?.[SYSTEM_ID]?.['sourceId'];
      if (otherSource === sourceId) continue;
      if ([other.id, otherSource, ...aliases(other)].some(id => typeof id === 'string' && idsToPreserve.has(id))) {
        throw new Error(`Cannot move ${sourceId}: a document ID or alias conflicts with ${other.id}.`);
      }
    }
    const collision = byId.get(doc.id);
    if (collision && collision !== existing) {
      throw new Error(`Cannot move ${sourceId}: document ID ${doc.id} is already used in ${destination.collection}.`);
    }
    if (!existing) {
      creates.push({ ...doc.toObject(), _id: doc.id, folder: null });
      continue;
    }
    const oldIds = [...aliases(doc), ...aliases(existing)];
    if (doc.id !== existing.id) oldIds.push(doc.id);
    const flags = { ...doc.flags, ...existing.flags };
    for (const namespace of Object.keys(doc.flags)) {
      if (existing.flags[namespace]) flags[namespace] = { ...doc.flags[namespace], ...existing.flags[namespace] };
    }
    flags[SYSTEM_ID] = {
      ...doc.flags[SYSTEM_ID], ...existing.flags[SYSTEM_ID],
      ...(oldIds.length ? { legacyItemIds: [...new Set(oldIds)] } : {})
    };
    updates.push({ _id: existing.id, flags });
  }
  if (creates.length) {
    const created = await Item.createDocuments(creates, { pack: destination.collection, keepId: true });
    if (created.length !== creates.length || creates.some(data => {
      const flags = data.flags as Record<string, Record<string, unknown>>;
      return !created.some(doc => doc.id === data._id &&
        doc.flags?.[SYSTEM_ID]?.['sourceId'] === flags[SYSTEM_ID]?.['sourceId']);
    })) {
      throw new Error(`Could not preserve document IDs while moving items to ${destination.collection}.`);
    }
  }
  if (updates.length) {
    const updated = await Item.updateDocuments(updates, { pack: destination.collection });
    for (const data of updates) {
      const doc = updated.find(item => item.id === data._id);
      const expected = (data.flags as Record<string, Record<string, unknown>>)[SYSTEM_ID]?.['legacyItemIds'];
      const actual = doc?.flags?.[SYSTEM_ID]?.['legacyItemIds'];
      if (!doc || (Array.isArray(expected) && (!Array.isArray(actual) || expected.some(id => !actual.includes(id))))) {
        throw new Error(`Could not preserve legacy IDs while moving items to ${destination.collection}.`);
      }
    }
  }
  if (moves.length) {
    const deleted = await Item.deleteDocuments(moves.map(doc => doc.id), { pack: source.collection });
    if (deleted.length !== moves.length) throw new Error(`Could not remove all moved items from ${source.collection}.`);
  }
}

/** Run a callback with packs temporarily unlocked, restoring every original lock. */
export async function withUnlockedPacks(packs: CompendiumCollection[], callback: () => Promise<void>): Promise<void> {
  const previouslyLocked = packs.map(pack => pack.locked);
  let failure: unknown;
  let failed = false;
  try {
    for (const [index, pack] of packs.entries()) {
      if (previouslyLocked[index]) await pack.configure({ locked: false });
    }
    await callback();
  } catch (error) {
    failure = error;
    failed = true;
  }
  const errors: unknown[] = [];
  for (const [index, pack] of packs.entries()) {
    if (!previouslyLocked[index]) continue;
    try {
      await pack.configure({ locked: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(failed ? [failure, ...errors] : errors, 'Could not restore compendium locks.');
  if (failed) throw failure;
}

/** Refresh system-owned entries without changing their IDs or touching custom entries. */
export async function refreshSeededItems(pack: CompendiumCollection, seeds: SeededItem[]): Promise<void> {
  const seedIds = new Set<string>();
  for (const seed of seeds) {
    if (!seed.id || !seed.name || !seed.folderName) throw new Error(`Invalid seed in ${pack.collection}.`);
    if (seedIds.has(seed.id)) throw new Error(`Duplicate seed ID ${seed.id} in seed data for ${pack.collection}.`);
    seedIds.add(seed.id);
  }
  const documents = await pack.getDocuments();
  const existing = new Map<string, FoundryDocument>();
  for (const doc of documents) {
    const sourceId = doc.flags?.[SYSTEM_ID]?.['sourceId'];
    if (typeof sourceId !== 'string') continue;
    if (existing.has(sourceId)) throw new Error(`Duplicate seed ID ${sourceId} in ${pack.collection}.`);
    existing.set(sourceId, doc);
  }

  const folders = new Map(Array.from(pack.folders, folder => [folder.name, folder.id]));
  for (const name of new Set(seeds.map(seed => seed.folderName))) {
    if (folders.has(name)) continue;
    const [folder] = await foundry.documents.Folder.createDocuments(
      [{ name, type: 'Item', sorting: 'a', color: '#315a62' }],
      { pack: pack.collection }
    );
    if (!folder) throw new Error(`Could not create folder ${name} in ${pack.collection}.`);
    folders.set(name, folder.id);
  }

  const creates: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  for (const seed of seeds) {
    const { id, folderName, flags = {}, ...data } = seed;
    const folder = folders.get(folderName);
    if (!folder) throw new Error(`Missing folder ${folderName} in ${pack.collection}.`);
    const doc = existing.get(id);
    if (doc) {
      updates.push({
        _id: doc.id, ...data, folder,
        flags: { ...doc.flags, [SYSTEM_ID]: { ...doc.flags?.[SYSTEM_ID], ...flags, sourceId: id } }
      });
    } else {
      creates.push({ ...data, folder, flags: { [SYSTEM_ID]: { ...flags, sourceId: id } } });
    }
  }
  if (updates.length) await Item.updateDocuments(updates, { pack: pack.collection, diff: false, recursive: false });
  if (creates.length) await Item.createDocuments(creates, { pack: pack.collection });
}
