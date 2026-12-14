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
