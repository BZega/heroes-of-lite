import { choice, integer, text } from './common.ts';
import { buildUnitProfile } from '../rules.ts';

export default class MapObjectData extends foundry.abstract.TypeDataModel {
  declare maxHP: number;
  declare resources: { hp: { value: number; max?: number } };
  static override defineSchema(): Record<string, DataField> {
    const { SchemaField } = foundry.data.fields;
    return {
      kind: choice(['wall', 'chest'], 'wall'),
      maxHP: integer(30, { min: 20, max: 50 }),
      resources: new SchemaField({ hp: new SchemaField({ value: integer(30, { min: 0, max: 50 }) }) }),
      openState: choice(['closed', 'opening', 'open'], 'closed'),
      lootUuid: text(),
      wallIds: text()
    };
  }

  override prepareDerivedData(): void {
    const profile = buildUnitProfile(this.parent);
    this.resources.hp.max = this.maxHP;
    Object.assign(this, { totals: profile.totals, derived: profile.derived });
  }
}
