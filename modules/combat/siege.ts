import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { tokenDocumentDistance } from './apply.ts';
import type { UnitProfile } from '../../types/hol.ts';
import { profileAtTargetCell } from '../automation/terrain.ts';
import { legalAdjacentPlacements } from './placement.ts';
import { withTurnLock } from './turnLock.ts';
import { readMapObject } from '../mapObjects/state.ts';

type SiegeEmplacement = TileDocument | TokenDocument;
export interface SiegeUse { emplacement: SiegeEmplacement; weapon: Item; ammo: number | null }

function isSiegeToken(emplacement: SiegeEmplacement): emplacement is TokenDocument {
  return 'actor' in emplacement;
}

export function siegeEmplacementId(emplacement: SiegeEmplacement): string {
  return isSiegeToken(emplacement) ? `token:${emplacement.id}` : emplacement.id;
}

function siegeConfiguration(emplacement: SiegeEmplacement): { weaponUuid: unknown; ammo: unknown } {
  if (isSiegeToken(emplacement)) {
    if (!emplacement.actor || emplacement.actor.type !== 'mapObject') throw new Error('The siege Actor is unavailable.');
    const data = readMapObject(emplacement.actor);
    if (data.kind !== 'siege') throw new Error('This token is not a siege emplacement.');
    return { weaponUuid: data.weaponUuid, ammo: data.ammo === -1 ? null : data.ammo };
  }
  const data = emplacement.flags?.[SYSTEM_ID]?.siege as { weaponUuid?: unknown; ammo?: unknown } | undefined;
  return { weaponUuid: data?.weaponUuid, ammo: data?.ammo };
}

export function adjacentSiege(token: TokenDocument): SiegeEmplacement[] {
  const scene = token.parent;
  if (!scene) return [];
  const tiles = Array.from(scene.tiles).filter(tile => !!tile.flags?.[SYSTEM_ID]?.siege
    && tokenDocumentDistance(token, { parent: scene, x: tile.x, y: tile.y,
      width: tile.width / scene.grid.size, height: tile.height / scene.grid.size }) === 1);
  const tokens = Array.from(scene.tokens ?? []).filter(entry => entry.actor?.type === 'mapObject'
    && readMapObject(entry.actor).kind === 'siege' && tokenDocumentDistance(token, entry) === 1);
  return [...tiles, ...tokens];
}

export async function loadSiege(token: TokenDocument, id: string, requester: GameUser = game.user): Promise<SiegeUse> {
  const emplacement = adjacentSiege(token).find(entry => siegeEmplacementId(entry) === id);
  if (!emplacement || emplacement.hidden && !requester.isGM) throw new Error('Stand adjacent to a visible siege emplacement.');
  const data = siegeConfiguration(emplacement);
  if (typeof data?.weaponUuid !== 'string') throw new Error('The GM must configure the siege weapon.');
  const weapon = await fromUuid(data.weaponUuid);
  if (!(weapon instanceof Item) || weapon.type !== 'weapon' || weapon.system.weaponGroup !== 'siege') {
    throw new Error('The emplacement must reference a siege weapon Item.');
  }
  const ammo = data.ammo;
  if (ammo !== null && (!Number.isInteger(ammo) || Number(ammo) < 0)) throw new Error('Invalid siege ammunition configuration.');
  if (ammo === 0) throw new Error('This emplacement has no ammunition remaining.');
  return { emplacement, weapon, ammo: ammo === null ? null : Number(ammo) };
}

export function siegeProfile(actor: Actor, siege: SiegeUse, token?: TokenDocument, position?: Point): UnitProfile {
  const source = actor.toObject();
  const weapon = siege.weapon.toObject();
  weapon._id = 'HoLSiegeWeapon01';
  const clone = actor.clone({ system: { inventory: { equipped: weapon._id } },
    items: [...actor.items.filter(item => item.id !== weapon._id).map(item => item.toObject()), weapon],
    effects: Array.from(actor.effects).map(effect => effect.toObject())
  });
  const profile = token && position ? profileAtTargetCell(clone, token, position) : buildUnitProfile(clone, { weaponTags });
  profile.usingSiege = true;
  if (!profile.equipped || profile.equipped.group !== 'siege') throw new Error('The siege weapon could not be prepared.');
  profile.equipped.range = { min: 3, max: 10 };
  profile.equipped.tags.add('limit:noFollowUp');
  // Keep the real user's HP and resources; this clone is never saved.
  profile.currentHP = source.system.resources.hp.value;
  return profile;
}

export async function spendSiegeAmmo(use: SiegeUse): Promise<void> {
  if (use.ammo === null) return;
  if (siegeConfiguration(use.emplacement).ammo !== use.ammo || use.ammo <= 0) throw new Error('Siege ammunition changed before firing.');
  if (isSiegeToken(use.emplacement)) {
    await use.emplacement.actor!.update({ 'system.ammo': use.ammo - 1 });
  } else {
    await use.emplacement.update({ [`flags.${SYSTEM_ID}.siege.ammo`]: use.ammo - 1 });
  }
  if (siegeConfiguration(use.emplacement).ammo !== use.ammo - 1) {
    throw new Error('Ammunition update was cancelled. Resolve the spent action before retrying.');
  }
}

export async function chooseSiege(token: Token): Promise<string | null> {
  const tiles = adjacentSiege(token.document).filter(tile => !tile.hidden || game.user.isGM);
  if (!tiles.length) throw new Error('Stand adjacent to a siege emplacement.');
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Use Siege Emplacement' },
    content: `<p>The emplacement replaces your equipped weapon for this attack only.</p><select name="siege">${
      tiles.map((tile, index) => `<option value="${siegeEmplacementId(tile)}">Emplacement ${index + 1}</option>`).join('')}</select>`,
    ok: { label: 'Use', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form!.elements.namedItem('siege') as HTMLSelectElement).value }
  });
  if (value == null) return null;
  if (typeof value !== 'string' || !tiles.some(tile => siegeEmplacementId(tile) === value)) throw new Error('Choose an adjacent emplacement.');
  return value;
}

export async function placeSiege(token: Token): Promise<void> {
  if (!game.users.activeGM?.isSelf || !token.document.parent) throw new Error('Only the active GM may place siege emplacements.');
  const scene = token.document.parent;
  const positions = legalAdjacentPlacements(token.document);
  if (!positions.length) throw new Error('No clear adjacent location is available for a siege emplacement.');
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Place Siege Emplacement' },
    content: '<p>Paste a siege weapon Item UUID (world or compendium). The selected adjacent square becomes impassable terrain.</p>'
      + '<label>Weapon UUID <input name="uuid"></label><label>Ammo (blank = unlimited)<input name="ammo" type="number" min="0" step="1" value="8"></label>'
      + `<label>Location <select name="position">${positions.map((point, index) =>
        `<option value="${index}">${point.x}, ${point.y}</option>`).join('')}</select></label>`,
    ok: { label: 'Place', callback: (_event: Event, button: HTMLButtonElement) => ({
      uuid: (button.form!.elements.namedItem('uuid') as HTMLInputElement).value.trim(),
      ammo: (button.form!.elements.namedItem('ammo') as HTMLInputElement).value,
      position: (button.form!.elements.namedItem('position') as HTMLSelectElement).value
    }) }
  });
  if (!choice) return;
  const { uuid, ammo, position } = choice as { uuid: string; ammo: string; position: string };
  const point = positions[Number(position)];
  if (!point) throw new Error('Choose a clear adjacent location.');
  const weapon = await fromUuid(uuid);
  if (!(weapon instanceof Item) || weapon.type !== 'weapon' || weapon.system.weaponGroup !== 'siege') {
    throw new Error('Choose a siege weapon Item UUID.');
  }
  if (ammo !== '' && (!/^\d+$/.test(ammo) || !Number.isSafeInteger(Number(ammo)))) throw new Error('Enter whole ammunition or leave it blank.');
  await withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf || token.document.parent?.id !== scene.id
      || !legalAdjacentPlacements(token.document).some(entry => entry.x === point.x && entry.y === point.y)) {
      throw new Error('Siege placement changed; reopen the placement dialog.');
    }
    const size = scene.grid.size;
    const created = await scene.createEmbeddedDocuments('Tile', [{
      ...point, width: size, height: size, texture: { src: weapon.img }, flags: { [SYSTEM_ID]: {
        terrain: 'wall', siege: { weaponUuid: uuid, ammo: ammo === '' ? null : Number(ammo) }
      } }
    }]);
    if (created.length !== 1) throw new Error('Siege emplacement creation was cancelled.');
  });
}
