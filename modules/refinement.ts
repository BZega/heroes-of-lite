import { SYSTEM_ID } from './constants.ts';
import type { RefineSlot } from '../types/hol.ts';

export class RefinementError extends Error {}

const WEAPON_TYPE_NAMES: Record<string, string> = {
  sword: 'Sword', lance: 'Lance', axe: 'Axe', bow: 'Bow', dagger: 'Dagger',
  anima: 'Anima', light: 'Light', dark: 'Dark', staff: 'Heal', strike: 'Strike',
  talons: 'Talons', breath: 'Breath', shiftingStone: 'Shifting Stone', curse: 'Curse', siege: 'Siege'
};

export function refinedWeaponName(weapon: Pick<CommerceItem, 'name' | 'system'>, refines: RefineSlot[]): string {
  const group: string = weapon.system.weaponGroup ?? '';
  const names = refines.map(refine => refine?.name).filter(Boolean);
  let type = WEAPON_TYPE_NAMES[group]
    ?? Object.values(WEAPON_TYPE_NAMES).find(name => weapon.name.includes(name)) ?? 'Weapon';
  if (group === 'dark' && !names.length) type = 'Flux';
  return [...names, ...(group !== 'staff' || !names.length ? [type] : [])].join(' ');
}

export interface CommerceItem {
  id: string;
  name: string;
  img: string;
  type: string;
  system: Item['system'];
  flags: DocumentFlags;
  aliases?: string[];
}

export function commerceItem(item: Item): CommerceItem {
  const data = item.toObject();
  return {
    id: String(item.flags?.[SYSTEM_ID]?.sourceId ?? (item.uuid || item.id)),
    name: item.name, img: item.img, type: item.type,
    system: foundry.utils.deepClone(data.system), flags: foundry.utils.deepClone(data.flags ?? {}),
    aliases: [item.id, item.uuid, ...(item.flags?.[SYSTEM_ID]?.legacyItemIds as string[] ?? [])].filter(Boolean)
  };
}

export function resolveRefine(id: string, catalog: CommerceItem[]): CommerceItem {
  const item = catalog.find(item => item.type === 'refine' && (item.id === id || item.aliases?.includes(id)));
  if (!item) throw new Error(`The Attribute ${id} is no longer available. Ask the GM to check the catalog.`);
  return item;
}

/** Rebuild baked Might/range/value from the old and new Attributes, without stacking them twice. */
export function refineWeapon(
  weapon: Pick<CommerceItem, 'name' | 'system'> & Partial<Pick<CommerceItem, 'flags'>>, ids: string[], catalog: CommerceItem[],
  { preservePermanent = true }: { preservePermanent?: boolean } = {}
): { system: Item['system']; refines: RefineSlot[]; changed: number[] } {
  if (ids.length !== 2 || ids.some(id => typeof id !== 'string')) throw new RefinementError('A weapon requires exactly two refine slots.');
  const old = (weapon.system.refines ?? [{ id: '' }, { id: '' }]) as RefineSlot[];
  const lookup = (id: string) => resolveRefine(id, catalog);
  const previous = old.map(slot => slot.id ? lookup(slot.id) : null);
  const next = ids.map(id => id ? resolveRefine(id, catalog) : null);
  const innate = (weapon.system.innateAttributes ?? []).map((id: string) => lookup(id)) as CommerceItem[];
  const all = [...innate, ...next.filter((item): item is CommerceItem => !!item)];
  if (new Set(all.map(item => item.id)).size !== all.length
    || new Set(all.map(item => item.name)).size !== all.length) throw new RefinementError('An Attribute cannot appear twice, including innate Attributes.');
  if (next.filter(item => item?.system.category === 'advanced').length > 1) throw new RefinementError('Only one Advanced Attribute is allowed.');
  if (next[0]?.system.category === 'advanced') throw new RefinementError('Use Slot 2 for an Advanced Attribute.');
  if (next[1]?.id === 'refine.sealed') throw new RefinementError('Sealed must occupy the Basic Attribute slot.');
  for (const refine of next) {
    if (refine?.system.appliesToWeaponGroups?.length
      && !refine.system.appliesToWeaponGroups.includes(weapon.system.weaponGroup)) {
      throw new RefinementError(`${refine.name} cannot be applied to this weapon type.`);
    }
  }
  const changed = next.flatMap((item, index) => (item?.id ?? '') !== (previous[index]?.id ?? '') ? [index] : []);
  if (preservePermanent && changed.some(index => previous[index]?.system.tags?.includes('refine:permanent'))) {
    throw new RefinementError('Permanent Attributes cannot be removed or replaced.');
  }
  const system = foundry.utils.deepClone(weapon.system);
  const bonus = (items: (CommerceItem | null)[], key: string): number =>
    items.reduce((sum, item) => sum + Number(item?.system.statBonuses?.[key] ?? 0), 0);
  system.might += bonus(next, 'might') - bonus(previous, 'might');
  const fixed = all.some(item => item.system.tags?.includes('range:fixed:1'));
  if (fixed) system.range = { min: 1, max: 1 };
  else if (system.weaponGroup === 'staff') {
    system.range = all.reduce((range, item) => Number(item.system.statBonuses?.maxRange ?? 0) > range.max
      ? { min: Math.max(1, Number(item.system.statBonuses.minRange ?? 1)), max: Number(item.system.statBonuses.maxRange) }
      : range, { min: 1, max: 1 });
  } else if (previous.some(item => item?.system.tags?.includes('range:fixed:1'))) {
    const baseId = weapon.flags?.[SYSTEM_ID]?.sourceId;
    const base = catalog.find(item => item.id === baseId && item.type === 'weapon'
      && !item.system.refines?.some((slot: RefineSlot) => slot.id));
    if (!base) throw new Error('Cannot recover the range before Close. Create this variant from an unrefined base weapon.');
    system.range = {
      min: Math.max(1, base.system.range.min + bonus(next, 'minRange')),
      max: base.system.range.max + bonus(next, 'maxRange')
    };
  } else {
    system.range = {
      min: Math.max(1, system.range.min + bonus(next, 'minRange') - bonus(previous, 'minRange')),
      max: system.range.max + bonus(next, 'maxRange') - bonus(previous, 'maxRange')
    };
  }
  if (system.range.max < system.range.min) throw new RefinementError('These Attributes produce an invalid weapon range.');
  if (system.costG != null) {
    system.costG = changed.some(index => previous[index]?.system.costG === null || next[index]?.system.costG === null)
      ? null : Math.max(0, system.costG + changed.reduce((sum, index) =>
        sum + Number(next[index]?.system.costG ?? 0) - Number(previous[index]?.system.costG ?? 0), 0));
  }
  const refines = next.map(item => ({ id: item?.id ?? '', name: item?.name ?? '' }));
  system.refines = refines;
  return { system, refines, changed };
}
