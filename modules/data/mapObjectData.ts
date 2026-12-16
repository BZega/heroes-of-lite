import { choice, integer, text } from './common.ts';
import { buildUnitProfile, TERRAIN } from '../rules.ts';
import { MAP_OBJECT_NAMES } from '../mapObjects/state.ts';

export default class MapObjectData extends foundry.abstract.TypeDataModel {
  declare maxHP: number;
  declare resources: { hp: { value: number; max?: number } };
  static override defineSchema(): Record<string, DataField> {
    const { SchemaField } = foundry.data.fields;
    return {
      kind: choice(Object.keys(MAP_OBJECT_NAMES), 'wall'),
      maxHP: integer(30, { min: 20, max: 50 }),
      resources: new SchemaField({ hp: new SchemaField({ value: integer(30, { min: 0, max: 50 }) }) }),
      openState: choice(['closed', 'opening', 'open'], 'closed'),
      lootUuid: text(),
      wallIds: text(),
      weaponUuid: text(),
      ammo: integer(8, { min: -1 }),
      terrainKey: choice(Object.keys(TERRAIN), 'forest'),
      terrainPriority: integer(0)
    };
  }

  override prepareDerivedData(): void {
    const profile = buildUnitProfile(this.parent);
    this.resources.hp.max = this.maxHP;
    Object.assign(this, { totals: profile.totals, derived: profile.derived });
  }
}
