/**
 * Heroes of Lite - Main System File
 * Initializes the Heroes of Lite system for Foundry VTT.
 */

import HolWeaponSheet from './modules/sheets/holWeaponSheet.ts';
import HolRefineSheet from './modules/sheets/holRefineSheet.ts';
import HolConsumableSheet from './modules/sheets/holConsumableSheet.ts';
import HolSkillSheet from './modules/sheets/holSkillSheet.ts';
import HolActorSheet from './modules/sheets/holActorSheet.ts';
import { SYSTEM_ID } from './modules/constants.ts';
import { buildRefineIndex } from './modules/refineIndex.ts';
import { moveSeededItems, refreshSeededItems, removeEmptyFolders, withUnlockedPacks } from './modules/compendium.ts';
import UnitData from './modules/data/unitData.ts';
import MapObjectData from './modules/data/mapObjectData.ts';
import HolMapObjectSheet from './modules/sheets/holMapObjectSheet.ts';
import { registerCreationPermissionsMenu } from './modules/sheets/creationPermissionsApp.ts';
import { registerMapObjects } from './modules/mapObjects/register.ts';
import { WeaponData, SkillData, RefineData, ConsumableData } from './modules/data/itemData.ts';
import HeroesOfLiteActor from './modules/documents/holActor.ts';
import HeroesOfLiteItem from './modules/documents/holItem.ts';
import HeroesOfLiteToken, { registerKeenVision, registerUnitTokenDefaults } from './modules/documents/holToken.ts';
import { SCHEMA_VERSION, migrateIfNeeded } from './modules/migration.ts';
import { statusEffectConfig } from './modules/effects/statuses.ts';
import { registerStatusHudAutomation } from './modules/effects/statusHud.ts';
import { registerTerrainAutomation } from './modules/automation/terrain.ts';
import { registerMovementAutomation } from './modules/combat/movement.ts';
import { registerRangeOverlay } from './modules/combat/rangeOverlay.ts';
import { registerThreatOverlay } from './modules/combat/threatOverlay.ts';
import { registerRescueAutomation } from './modules/combat/rescue.ts';
import { registerSupportAutomation } from './modules/automation/supports.ts';
import { registerSupportTransactions } from './modules/supportTransactions.ts';
import { registerCombatAuthority } from './modules/combat/authority.ts';
import { registerPhaseTracker } from './modules/combat/tracker.ts';
import { registerPhaseAutomation } from './modules/combat/phases.ts';
import { registerOptionalAutomation, registerOptionalSettings } from './modules/optionalRules.ts';
import { registerCreationAuthority, registerCreationAutoOpen } from './modules/creation.ts';
import { registerPostCombatMovementPrompts } from './modules/combat/movementPrompt.ts';
import { registerReflexPrompts } from './modules/combat/reflexPrompt.ts';
import { registerCommerce } from './modules/commerce.ts';
import { registerRefineRewardPrompts } from './modules/sheets/refineRewardApp.ts';
import { registerInventoryTransactions } from './modules/inventoryTransactions.ts';
import { registerUtilityItems } from './modules/mapObjects/utilityItems.ts';
import { registerBossActions } from './modules/combat/bosses.ts';
import {
  registerApi,
  registerChatCommands,
  registerKeybindings,
  registerSceneControls,
  registerActionSelection,
  registerTurnAutomation
} from './modules/automation/register.ts';

/** The inventory slots an actor template can reference. */
const SEED_SLOTS = ['skills', 'weapons', 'items'] as const;
type SeedSlot = typeof SEED_SLOTS[number];
let refineIndexRefresh = Promise.resolve();

function refreshRefineIndex(): Promise<void> {
  refineIndexRefresh = refineIndexRefresh.then(buildRefineIndex, buildRefineIndex);
  return refineIndexRefresh;
}

Hooks.once('init', function () {
  console.log('Heroes of Lite | Initializing system...');

  CONFIG.Actor.documentClass = HeroesOfLiteActor;
  CONFIG.Item.documentClass = HeroesOfLiteItem;
  CONFIG.Token.documentClass = HeroesOfLiteToken;
  registerKeenVision();
  registerUnitTokenDefaults();
  registerCreationPermissionsMenu();
  CONFIG.Actor.dataModels = { unit: UnitData, mapObject: MapObjectData };
  CONFIG.Item.dataModels = {
    weapon: WeaponData,
    skill: SkillData,
    refine: RefineData,
    consumable: ConsumableData
  };

  // Replace Foundry's generic conditions with the statuses from the rules (p.29).
  CONFIG.statusEffects = statusEffectConfig();
  CONFIG.specialStatusEffects.DEFEATED = 'injured';
  registerStatusHudAutomation();

  Handlebars.registerHelper('includes', (array, value) => Array.isArray(array) && array.includes(value));
  Handlebars.registerHelper('join', (array, separator) => (Array.isArray(array) ? array.join(separator) : ''));
  Handlebars.registerHelper('eq', (a, b) => a === b);
  Handlebars.registerHelper('add', (a, b) => Number(a ?? 0) + Number(b ?? 0));

  const { Actors, Items } = foundry.documents.collections;

  Actors.registerSheet(SYSTEM_ID, HolActorSheet, {
    types: ['unit'],
    makeDefault: true,
    label: 'HoL Character Sheet'
  });
  Actors.registerSheet(SYSTEM_ID, HolMapObjectSheet, {
    types: ['mapObject'], makeDefault: true, label: 'HoL Map Object'
  });

  const itemSheets = [
    [HolWeaponSheet, 'weapon', 'HoL Weapon Sheet'],
    [HolRefineSheet, 'refine', 'HoL Refine Sheet'],
    [HolConsumableSheet, 'consumable', 'HoL Consumable Sheet'],
    [HolSkillSheet, 'skill', 'HoL Skill Sheet']
  ];
  for (const [sheetClass, type, label] of itemSheets) {
    Items.registerSheet(SYSTEM_ID, sheetClass, { types: [type], makeDefault: true, label });
  }

  game.settings.register(SYSTEM_ID, 'seedVersion', {
    name: 'Compendium Seed Version',
    scope: 'world',
    config: false,
    type: Number,
    default: 0
  });

  game.settings.register(SYSTEM_ID, 'schemaVersion', {
    name: 'World Schema Version',
    scope: 'world',
    config: false,
    type: Number,
    default: 0
  });

  game.settings.register(SYSTEM_ID, 'actionMenuPosition', {
    name: 'Action Menu Position',
    scope: 'user',
    config: false,
    type: Object,
    default: {}
  });

  registerKeybindings();
  registerOptionalSettings();
  registerOptionalAutomation();
  registerActionSelection();
  registerChatCommands();
  registerSceneControls();
  registerTerrainAutomation();
  registerMapObjects();
  registerTurnAutomation();
  registerSupportAutomation();
  registerSupportTransactions();
  registerCombatAuthority();
  registerPostCombatMovementPrompts();
  registerReflexPrompts();
  registerCreationAuthority();
  registerCreationAutoOpen();
  registerCommerce();
  registerInventoryTransactions();
  registerUtilityItems();
  registerBossActions();
  registerRefineRewardPrompts();
  registerPhaseTracker();
  registerPhaseAutomation();
  registerMovementAutomation();
  registerRangeOverlay();
  registerThreatOverlay();
  registerRescueAutomation();
});

Hooks.once('ready', async function () {
  console.log('Heroes of Lite | System ready!');
  registerApi();
  game.socket.on(`system.${SYSTEM_ID}`, message => {
    if (message !== 'compendiums-refreshed') return;
    void refreshRefineIndex().catch(error => {
      console.error('HoL | Could not refresh refine index:', error);
      ui.notifications?.error('Heroes of Lite: could not refresh the refine index. See the console for details.');
    });
  });

  if (!game.user.isGM) {
    await refreshRefineIndex();
    return;
  }

  // Refines must be indexed before migration so weapon tags resolve during derivation.
  await refreshRefineIndex();
  await migrateIfNeeded();

  if (!game.users.activeGM?.isSelf) return;

  try {
    const seeds = await loadAndValidateSeeds();
    await seedWeapons(seeds.weapons);
    await seedRefines(seeds.refines);
    await seedConsumables(seeds.consumables);
    await seedSkills(seeds.skills);
    await seedActorTemplates(seeds.actors);
  } catch (error) {
    console.error('HoL | Compendium seeding aborted:', error);
    ui.notifications?.error('Heroes of Lite: compendium seeding failed. See the console for details.');
  } finally {
    try {
      await refreshRefineIndex();
    } finally {
      game.socket.emit(`system.${SYSTEM_ID}`, 'compendiums-refreshed');
    }
  }
});

/* -------------------------------------------- */
/*  Seeding helpers                              */
/* -------------------------------------------- */

/** Fetch a JSON seed file bundled with the system. */
async function loadSeedFile(fileName: string): Promise<Record<string, any>[]> {
  const path = `systems/${SYSTEM_ID}/data/seed/${fileName}`;
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Unable to read seed file ${path} (HTTP ${response.status})`);
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error(`Seed file ${path} did not contain an array`);
  return data;
}

async function loadAndValidateSeeds() {
  for (const name of ['hol-weapons', 'hol-player-refines', 'hol-gm-refines', 'hol-consumables', 'hol-skills', 'hol-gm-skills', 'hol-templates-actors']) {
    getPack(name);
  }
  const [weapons, refines, consumables, skills, actors] = await Promise.all([
    loadSeedFile('weapons.json'), loadSeedFile('refines.json'), loadSeedFile('consumables.json'),
    loadSeedFile('skills.json'), loadSeedFile('actor-templates.json')
  ]);
  for (const [name, entries] of Object.entries({ weapons, refines, consumables, skills, actors })) {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || !entry.name || ids.has(entry.id)) {
        throw new Error(`Invalid or duplicate seed in ${name}.json: ${entry.id}`);
      }
      ids.add(entry.id);
    }
  }
  for (const [name, entries, field] of [
    ['weapons', weapons, 'weaponGroup'], ['refines', refines, 'category'], ['skills', skills, 'type']
  ] as const) {
    for (const entry of entries) {
      if (typeof entry[field] !== 'string' || !entry[field]) throw new Error(`Missing ${field} in ${name}: ${entry.id}`);
    }
  }
  for (const skill of skills) {
    if (!/^\d+(?:\+X)?$/.test(String(skill.requiredCharge ?? '0'))) {
      throw new Error(`Invalid charge requirement on ${skill.id}.`);
    }
  }
  const available = {
    weapons: new Set(weapons.map(entry => entry.id)),
    skills: new Set(skills.map(entry => entry.id)),
    items: new Set(consumables.map(entry => entry.id))
  };
  for (const actor of actors) {
    const refs = actor._seedRefs ?? {};
    for (const slot of SEED_SLOTS) {
      if (refs[slot] !== undefined && !Array.isArray(refs[slot])) throw new Error(`Invalid ${slot} references on ${actor.id}.`);
      for (const id of refs[slot] ?? []) {
        if (typeof id !== 'string' || !available[slot].has(id)) throw new Error(`Missing ${slot} reference ${id} on ${actor.id}.`);
      }
    }
    if (refs.equipped && !refs.weapons?.includes(refs.equipped)) throw new Error(`Invalid equipped weapon on ${actor.id}.`);
  }
  return { weapons, refines, consumables, skills, actors };
}

/** Resolve a required system pack. */
function getPack(name: string): CompendiumCollection {
  const pack = game.packs.get(`${SYSTEM_ID}.${name}`);
  if (!pack) throw new Error(`Heroes of Lite compendium ${name} was not found.`);
  return pack;
}

const titleCase = (value: string): string => value
  .replace(/([a-z])([A-Z])/g, '$1 $2')
  .replace(/^./, char => char.toUpperCase());

const weaponArtwork: Record<string, string> = {
  sword: 'icons/weapons/swords/greatsword-blue.webp',
  lance: 'icons/weapons/polearms/glaive-simple.webp',
  axe: 'icons/weapons/axes/axe-battle-black.webp',
  bow: 'icons/weapons/bows/bow-ornamental-carved-brown.webp'
};
const magicArtwork = 'icons/magic/symbols/chevron-elipse-circle-blue.webp';
const refineArtwork = 'icons/commodities/gems/gem-cluster-blue-white.webp';
const consumableArtwork = 'icons/consumables/potions/bottle-bulb-corked-labeled-blue.webp';

/* -------------------------------------------- */
/*  Seeders                                      */
/* -------------------------------------------- */

async function seedWeapons(weapons: Record<string, any>[]) {
  const pack = getPack('hol-weapons');

  await withUnlockedPacks([pack], async () => {
    const itemData = weapons.map(weapon => ({
        id: weapon.id,
        name: weapon.name,
        type: 'weapon',
        img: weaponArtwork[weapon.weaponGroup] ?? magicArtwork,
        folderName: titleCase(weapon.weaponGroup),
        system: {
          weaponGroup: weapon.weaponGroup,
          damageType: weapon.damageType,
          range: weapon.range,
          might: weapon.might,
          costG: weapon.costG,
          innateAttributes: weapon.innateAttributes ?? [],
          attributeRules: weapon.attributeRules,
          refines: [{ id: '', name: '' }, { id: '', name: '' }]
        }
      }));
    await refreshSeededItems(pack, itemData);
    console.log(`HoL | Refreshed ${itemData.length} weapons`);
  });
}

async function seedRefines(refines: Record<string, any>[]) {
  const playerPack = getPack('hol-player-refines');
  const gmPack = getPack('hol-gm-refines');

  await withUnlockedPacks([playerPack, gmPack], async () => {
    const toItemData = (refine: Record<string, any>) => ({
      id: refine.id,
      name: refine.name,
      type: 'refine',
      img: refineArtwork,
      folderName: titleCase(refine.category),
      system: {
        category: refine.category,
        costG: refine.costG,
        appliesToWeaponGroups: refine.appliesToWeaponGroups,
        description: refine.description,
        statBonuses: refine.statBonuses ?? {},
        tags: refine.tags ?? []
      }
    });

    const playerData = refines.filter(refine => refine.category !== 'gmOnly').map(toItemData);
    const gmData = refines.filter(refine => refine.category === 'gmOnly').map(toItemData);

    await moveSeededItems(playerPack, gmPack, new Set(gmData.map(refine => refine.id)));
    await refreshSeededItems(playerPack, playerData);
    await refreshSeededItems(gmPack, gmData);
    await removeEmptyFolders(playerPack, new Set(['Gm Only', 'GM Only', 'GM-Only', 'gmOnly']));
    console.log(`HoL | Refreshed ${playerData.length} player and ${gmData.length} GM refines`);
  });
}

async function seedConsumables(consumables: Record<string, any>[]) {
  const pack = getPack('hol-consumables');

  await withUnlockedPacks([pack], async () => {
    const itemData = consumables.map(consumable => ({
        id: consumable.id,
        name: consumable.name,
        type: 'consumable',
        img: consumableArtwork,
        folderName: consumable.tags?.includes('healing') ? 'Healing'
          : consumable.tags?.includes('status-cure') ? 'Status Cures'
          : consumable.tags?.includes('stat-boost') ? 'Tonics' : 'Utility',
        system: {
          range: consumable.range,
          uses: consumable.uses,
          costG: consumable.costG,
          effect: consumable.effect,
          temporaryStatBonuses: consumable.temporaryStatBonuses ?? {},
          tags: consumable.tags ?? []
        }
      }));
    await refreshSeededItems(pack, itemData);
    console.log(`HoL | Refreshed ${itemData.length} consumables`);
  });
}

async function seedSkills(skills: Record<string, any>[]) {
  const playerPack = getPack('hol-skills');
  const gmPack = getPack('hol-gm-skills');

  await withUnlockedPacks([playerPack, gmPack], async () => {
    const toItemData = (skill: Record<string, any>) => ({
        id: skill.id,
        name: skill.name,
        type: 'skill',
        img: magicArtwork,
        folderName: titleCase(skill.type),
        system: {
          type: skill.type,
          typeGroup: skill.typeGroup,
          prerequisite: skill.prereq ?? [],
          requiredCharge: Number.parseInt(String(skill.requiredCharge ?? '0'), 10),
          effect: skill.effect,
          statBonuses: skill.statBonuses ?? {},
          tags: skill.tags ?? []
        },
        // `skillKey` is what prerequisite strings reference, so store it alongside the source id.
        flags: { skillKey: skill.id }
      });
    const isGMOnly = (skill: Record<string, any>): boolean =>
      skill.prereq?.includes('gmOnly') || skill.tags?.includes('gmOnly');
    const playerData = skills.filter(skill => !isGMOnly(skill)).map(toItemData);
    const gmData = skills.filter(isGMOnly).map(toItemData);
    await moveSeededItems(playerPack, gmPack, new Set(gmData.map(skill => skill.id)));
    await refreshSeededItems(playerPack, playerData);
    await refreshSeededItems(gmPack, gmData);
    console.log(`HoL | Refreshed ${playerData.length} player and ${gmData.length} GM skills`);
  });
}

/**
 * Resolve template references from this system's freshly refreshed item packs.
 * @returns {Promise<Map<string, Item>>}
 */
async function buildItemSourceIndex() {
  const index = new Map();
  for (const pack of game.packs) {
    if (pack.documentName !== 'Item' || !pack.collection.startsWith(`${SYSTEM_ID}.`)) continue;
    for (const doc of await pack.getDocuments()) {
      const sourceId = doc.flags?.[SYSTEM_ID]?.sourceId;
      if (sourceId && !index.has(sourceId)) index.set(sourceId, doc);
    }
  }
  return index;
}

/**
 * Refresh actor templates and their seeded embedded items while preserving their IDs.
 */
async function seedActorTemplates(templates: Record<string, any>[]) {
  const pack = getPack('hol-templates-actors');

  await withUnlockedPacks([pack], async () => {
    const existingActors = await pack.getDocuments();
    const itemIndex = await buildItemSourceIndex();

    for (const template of templates) {
      const refs = template['_seedRefs'] ?? {};
      const equippedSourceId: string = refs.equipped ?? '';
      const entries: { sourceId: string; slot: SeedSlot; source: Item }[] = [];
      for (const slot of SEED_SLOTS) {
        for (const sourceId of (refs[slot] ?? []) as string[]) {
          const source = itemIndex.get(sourceId);
          if (!source) throw new Error(`Actor template ${template.id}: missing ${slot} reference ${sourceId}.`);
          entries.push({ sourceId, slot, source });
        }
      }

      const matches = existingActors.filter(actor => actor.flags?.[SYSTEM_ID]?.sourceId === template.id);
      if (matches.length > 1) throw new Error(`Duplicate actor template ${template.id} in ${pack.collection}.`);
      let actor = matches[0] as Actor | undefined;
      if (!actor) {
        [actor] = await Actor.createDocuments([{
          name: template.name,
          img: weaponArtwork.sword,
          type: template.type ?? 'unit',
          system: template.system,
          flags: { [SYSTEM_ID]: { sourceId: template.id, notes: template['_notes'] ?? '' } }
        }], { pack: pack.collection });
        if (!actor) throw new Error(`Could not create actor template ${template.id}.`);
      }

      const slots: Record<SeedSlot, string[]> = { skills: [], weapons: [], items: [] };
      let equipped = '';
      for (const entry of entries) {
        const matches = actor.items.filter(item => item.flags?.[SYSTEM_ID]?.sourceId === entry.sourceId);
        if (matches.length > 1) throw new Error(`Duplicate embedded seed ${entry.sourceId} on ${template.name}.`);
        let embedded = matches[0];
        const source = entry.source.toObject();
        if (embedded) {
          await embedded.update({
            name: source.name, img: source.img, system: source.system,
            flags: { ...embedded.flags, [SYSTEM_ID]: { ...embedded.flags?.[SYSTEM_ID], ...source.flags?.[SYSTEM_ID] } }
          }, { diff: false, recursive: false });
        } else {
          delete source._id;
          source.folder = null;
          [embedded] = await actor.createEmbeddedDocuments('Item', [source]);
          if (!embedded) throw new Error(`Could not embed ${entry.sourceId} on ${template.name}.`);
        }
        slots[entry.slot].push(embedded.id);
        if (entry.sourceId === equippedSourceId) equipped = embedded.id;
      }
      const expectedSources = new Set(entries.map(entry => entry.sourceId));
      for (const slot of SEED_SLOTS) {
        const previous: (string | null)[] = slot === 'skills' ? actor.system.skills ?? [] : actor.system.inventory?.[slot] ?? [];
        for (const id of previous) {
          if (!id) continue;
          const item = actor.items.get(id);
          const sourceId = item?.flags?.[SYSTEM_ID]?.sourceId;
          if (item && !expectedSources.has(String(sourceId)) && !slots[slot].includes(id)) slots[slot].push(id);
        }
      }
      await actor.update({
        name: template.name,
        img: weaponArtwork.sword,
        system: {
          ...template.system,
          skills: slots.skills,
          inventory: { weapons: slots.weapons, items: slots.items, equipped }
        },
        flags: {
          ...actor.flags,
          [SYSTEM_ID]: { ...actor.flags?.[SYSTEM_ID], sourceId: template.id, notes: template['_notes'] ?? '' }
        }
      }, { diff: false, recursive: false });
    }

    console.log(`HoL | Refreshed ${templates.length} actor templates`);
  });
}
