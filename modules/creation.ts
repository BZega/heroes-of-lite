import { SYSTEM_ID, WEAPON_GROUP_LABELS } from './constants.ts';
import { STAT_FLOOR, STAT_LABELS, statCapsForLevel as statCaps } from './rules.ts';
import { checkSkillEligibility, skillCapForLevel, slugForSkill, weaponProficiencies, type SkillContext } from './skills.ts';
import { syncRefineEffects } from './effects/buffs.ts';
import type { StatBlock, StatKey } from '../types/hol.ts';

export const STARTING_WEAPONS: Record<string, string> = {
  sword: 'weapon.sword.iron', lance: 'weapon.lance.iron', axe: 'weapon.axe.iron',
  bow: 'weapon.bow.iron', dagger: 'weapon.dagger.iron', anima: 'weapon.anima.anima',
  light: 'weapon.light.light', dark: 'weapon.dark.flux', staff: 'weapon.staff.heal',
  strike: 'weapon.strike.strike', talons: 'weapon.talons.talon', breath: 'weapon.breath.breath',
  shiftingStone: 'weapon.shiftingStone.shiftingStone', curse: 'weapon.curse.curse'
};
export const MOVEMENT_SKILLS: Record<string, string[]> = {
  infantry: ['shove', 'reposition', 'swap', 'draw-back', 'pivot'],
  cavalry: ['canter'], flier: ['canter'], armor: ['shove', 'smite']
};
export const NON_COMBAT_KEYS = ['strength', 'intellect', 'perception', 'charisma'] as const;
export interface CreationDraft {
  step: number;
  level: number;
  movementType: string;
  weaponProficiency: string;
  size: string;
  stats: StatBlock;
  nonCombat: Record<typeof NON_COMBAT_KEYS[number], number>;
  skills: string[];
  personal?: { name: string; effect: string };
}

export function escapeHTML(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export interface CreationPermissions {
  personal?: boolean;
  higherLevel?: boolean;
  startingLevel?: number;
  purchases?: boolean;
  weapons?: boolean;
}
export function creationPermissions(actor: Actor): CreationPermissions {
  return (actor.flags?.[SYSTEM_ID]?.['creationPermissions'] ?? {}) as CreationPermissions;
}

/** Deliberately whitelist player catalogs: never enumerate the GM compendiums. */
export async function creationCatalog(): Promise<Item[]> {
  const items = await Promise.all(['hol-skills', 'hol-weapons', 'hol-consumables'].map(async name => {
    const pack = game.packs.get(`${SYSTEM_ID}.${name}`);
    if (!pack) throw new Error(`The ${name} compendium is missing. Ask the GM to initialize the system compendiums.`);
    return await pack.getDocuments() as Item[];
  }));
  return items.flat();
}

export const sourceId = (item: Item): string => String(item.flags?.[SYSTEM_ID]?.['sourceId'] ?? '');

export function creationSkillContext(actor: Actor, system: CreationDraft | Actor['system'], known: Item[]): SkillContext {
  return {
    level: Number(system.level), movementType: system.movementType,
    weaponProficiencies: weaponProficiencies(system, known),
    trait: String(system.trait ?? ''), knownSlugs: new Set(known.map(slugForSkill)),
    hasCombatArt: known.some(item => Number(item.system.requiredCharge) > 0 || item.system.tags?.includes('combatArt')),
    isGM: game.user.isGM,
    allowPersonal: creationPermissions(actor).personal === true
  };
}

export function validateCreation(draft: CreationDraft, actor: Actor, catalog: Item[]): void {
  const permissions = creationPermissions(actor);
  if (!Number.isInteger(draft.level) || draft.level < 1
    || (!game.user.isGM && draft.level > Number(permissions.higherLevel ? permissions.startingLevel ?? 1 : 1))) {
    throw new Error('The GM must authorize the starting level.');
  }
  if (!STARTING_WEAPONS[draft.weaponProficiency] || !MOVEMENT_SKILLS[draft.movementType]
    || !['small', 'medium', 'large'].includes(draft.size)) throw new Error('Choose a proficiency, movement type and size.');
  validateCreationPoints(draft);
  if (draft.skills.length !== skillCapForLevel(draft.level) || new Set(draft.skills).size !== draft.skills.length) {
    throw new Error('Choose one movement bonus skill and one different skill for every remaining unlocked slot.');
  }
  const known: Item[] = [];
  for (const [index, id] of draft.skills.entries()) {
    if (id === 'personal.custom') {
      if ((!game.user.isGM && !permissions.personal) || !draft.personal?.name.trim() || !draft.personal.effect.trim()
        || (index !== 1 && !(index === 2 && known.some(item => slugForSkill(item) === 'perform')))) {
        throw new Error('A GM-approved personal replaces the Level 1 choice, or the Level 5 choice for Perform. Enter a name and effect.');
      }
      continue;
    }
    const item = catalog.find(item => sourceId(item) === id && item.type === 'skill');
    if (!item) throw new Error('A selected skill is no longer available.');
    if (!index) {
      if (!MOVEMENT_SKILLS[draft.movementType]!.includes(slugForSkill(item))) throw new Error('Choose a movement-type bonus skill.');
    } else {
      const context = creationSkillContext(actor, draft, known);
      context.level = index === 1 ? 1 : (index - 1) * 5;
      const verdict = checkSkillEligibility(item, context);
      if (!verdict.ok) throw new Error(`${item.name} ${verdict.reason}.`);
    }
    known.push(item);
  }
}

export function validateCreationPoints(draft: CreationDraft): void {
  const caps = statCaps(draft.level);
  let spent = 0;
  for (const key of Object.keys(STAT_FLOOR) as StatKey[]) {
    const value = draft.stats[key];
    if (!Number.isInteger(value) || value < STAT_FLOOR[key] || value > (key === 'hp' ? caps.hp : caps.stat)) {
      throw new Error(`${STAT_LABELS[key]} is outside its level ${draft.level} bounds.`);
    }
    spent += value - STAT_FLOOR[key];
  }
  if (spent !== 12 + (draft.level - 1) * 3) throw new Error(`Allocate exactly ${12 + (draft.level - 1) * 3} combat points.`);
  if (NON_COMBAT_KEYS.some(key => !Number.isInteger(draft.nonCombat[key]) || draft.nonCombat[key] < 0 || draft.nonCombat[key] > 3)
    || NON_COMBAT_KEYS.reduce((sum, key) => sum + draft.nonCombat[key], 0) !== 6) {
    throw new Error('Allocate exactly 6 non-combat points, with 0-3 in each stat.');
  }
}

const finalizing = new Set<string>();

/** Commit source data, inventory and the one-time grant receipt in one Actor update. */
export async function finalizeCreation(actor: Actor, draft: CreationDraft, catalog: Item[]): Promise<void> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  if (actor.flags?.[SYSTEM_ID]?.['creationComplete'] || finalizing.has(actor.uuid)) throw new Error('Character creation has already been completed or is being saved.');
  validateCreation(draft, actor, catalog);
  if (actor.items.size || actor.system.money || (actor.system.skills ?? []).some(Boolean)) {
    throw new Error('Guided creation is for an empty inventory with no Gold or assigned skills. Use the normal sheet to finish an existing character.');
  }
  const ids = [STARTING_WEAPONS[draft.weaponProficiency]!, 'consumable.herb', ...draft.skills];
  const sources = ids.map(id => {
    if (id === 'personal.custom') return {
      name: draft.personal!.name.trim(), type: 'skill', img: 'icons/svg/book.svg',
      system: { type: 'passive', typeGroup: 'personal', prerequisite: ['gmApproval:personal'], effect: draft.personal!.effect.trim() },
      flags: { [SYSTEM_ID]: { personal: true } }
    };
    const item = catalog.find(item => sourceId(item) === id);
    if (!item) throw new Error(`Missing starting content: ${id}. Ask the GM to refresh compendiums.`);
    const data = item.toObject();
    delete data._id;
    return data;
  });
  finalizing.add(actor.uuid);
  try {
    // Embedded items are part of the same document update as the grant receipt.
    const updates: Record<string, unknown> = {
      'system.level': draft.level, 'system.movementType': draft.movementType,
      'system.weaponProficiency': draft.weaponProficiency, 'system.size': draft.size,
      'system.stats': draft.stats, 'system.nonCombat': draft.nonCombat,
      'system.money': 1000, 'system.resources.hp.value': draft.stats.hp,
      [`flags.${SYSTEM_ID}.creationComplete`]: true,
      [`flags.${SYSTEM_ID}.creationDraft`]: null,
      items: sources.map((data, index) => ({ ...data, _id: `HOLStart${index.toString(36).padStart(8, '0')}`, sort: index }))
    };
    const embedded = updates.items as { _id: string }[];
    updates['system.inventory'] = { weapons: [embedded[0]!._id], items: [embedded[1]!._id], equipped: embedded[0]!._id };
    updates['system.skills'] = embedded.slice(2).map(item => item._id);
    await actor.update(updates);
    if (!actor.flags?.[SYSTEM_ID]?.['creationComplete']) throw new Error('Character creation was rejected; no successful completion was recorded.');
    await syncRefineEffects(actor, actor.items.get(embedded[0]!._id) ?? null, []);
  } finally { finalizing.delete(actor.uuid); }
}

function select(name: string, values: Record<string, string>, selected: string): string {
  return `<select name="${name}"><option value="">Choose...</option>${Object.entries(values).map(([key, label]) =>
    `<option value="${escapeHTML(key)}" ${key === selected ? 'selected' : ''}>${escapeHTML(label)}</option>`).join('')}</select>`;
}

/** A saved draft never grants anything until the explicit review confirmation. */
export async function openCreation(actor: Actor): Promise<void> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  if (actor.flags?.[SYSTEM_ID]?.['creationComplete']) throw new Error('This character has already completed creation.');
  if (actor.items.size || actor.system.money || (actor.system.skills ?? []).some(Boolean)) {
    throw new Error('This character already has items, skills or Gold. Guided creation will not overwrite existing characters.');
  }
  const catalog = await creationCatalog();
  const saved = actor.flags?.[SYSTEM_ID]?.['creationDraft'] as CreationDraft | undefined;
  const draft: CreationDraft = saved ? foundry.utils.deepClone(saved) : {
    step: 0, level: game.user.isGM ? actor.system.level : creationPermissions(actor).higherLevel ? creationPermissions(actor).startingLevel ?? 1 : 1,
    movementType: '', weaponProficiency: '', size: '',
    stats: { ...STAT_FLOOR }, nonCombat: { strength: 0, intellect: 0, perception: 0, charisma: 0 }, skills: []
  };
  while (true) {
    const step = draft.step;
    const titles = ['Identity', 'Combat points', 'Non-combat points', 'Skills', 'Review'];
    let content = `<p>Step ${step + 1} of 5 &middot; ${titles.join(' &rarr; ')}</p>`;
    if (step === 0) {
      content += `<label>Starting level (GM-authorized)<input name="level" type="number" min="1" value="${draft.level}" ${game.user.isGM ? '' : 'readonly'}></label>`
        + `<label>Movement ${select('movementType', { infantry: 'Infantry (Move 5)', cavalry: 'Cavalry (Move 7)', flier: 'Flier (Move 6)', armor: 'Armor (Move 4, Con +2)' }, draft.movementType)}</label>`
        + `<label>Proficiency ${select('weaponProficiency', Object.fromEntries(Object.entries(WEAPON_GROUP_LABELS).filter(([key]) => STARTING_WEAPONS[key])), draft.weaponProficiency)}</label>`
        + `<label>Size ${select('size', { small: 'Small (1)', medium: 'Medium (2)', large: 'Large (3)' }, draft.size)}</label>`;
    } else if (step === 1 || step === 2) {
      const caps = statCaps(draft.level);
      content += step === 1 ? `<p>Spend ${12 + (draft.level - 1) * 3} points above the displayed base stats. HP cap ${caps.hp}; other caps ${caps.stat}.</p>` : '<p>Spend exactly 6 points; each stat can be 0-3.</p>';
      content += (step === 1 ? Object.keys(STAT_FLOOR) : [...NON_COMBAT_KEYS]).map(key => {
        const combatKey = key as StatKey;
        const nonKey = key as typeof NON_COMBAT_KEYS[number];
        const min = step === 1 ? STAT_FLOOR[combatKey] : 0;
        const max = step === 1 ? (key === 'hp' ? caps.hp : caps.stat) : 3;
        const value = step === 1 ? draft.stats[combatKey] : draft.nonCombat[nonKey];
        return `<label>${escapeHTML(step === 1 ? STAT_LABELS[combatKey] : key)} <input type="number" name="${key}" min="${min}" max="${max}" value="${value}"></label>`;
      }).join('');
    } else if (step === 3) {
      content += '<p>Choose your movement bonus first, then your Level 1 skill. Additional slots unlock every 5 levels. Select one skill at a time; each choice refreshes prerequisites for the next.</p>';
      const known: Item[] = [];
      for (let index = 0; index < skillCapForLevel(draft.level); index++) {
        const context = creationSkillContext(actor, draft, known);
        context.level = index === 1 ? 1 : Math.max(1, (index - 1) * 5);
        const choices = catalog.filter(item => item.type === 'skill' && !known.some(known => sourceId(known) === sourceId(item))
          && (index === 0 ? MOVEMENT_SKILLS[draft.movementType]?.includes(slugForSkill(item)) : checkSkillEligibility(item, context).ok));
        const options = Object.fromEntries(choices.map(item => [sourceId(item), `${item.name} (${item.system.type})`]));
        if ((game.user.isGM || creationPermissions(actor).personal)
          && (index === 1 || index === 2 && known.some(item => slugForSkill(item) === 'perform'))) options['personal.custom'] = 'GM-approved personal skill (custom)';
        content += `<label>${index === 0 ? 'Movement bonus' : `Level ${context.level} skill`}${select(`skill${index}`, options, draft.skills[index] ?? '')}</label>`;
        if (draft.skills[index] === 'personal.custom' && options['personal.custom']) {
          content += `<label>Personal skill name<input name="personalName" value="${escapeHTML(draft.personal?.name)}"></label><label>GM-approved background and effect<textarea name="personalEffect">${escapeHTML(draft.personal?.effect)}</textarea></label><p>Custom written effects are resolved manually unless implemented by supported system tags.</p>`;
          continue;
        }
        const selected = choices.find(item => sourceId(item) === draft.skills[index]);
        if (!selected) break;
        content += `<p>${escapeHTML(selected.system.effect)}</p>`;
        known.push(selected);
      }
    } else {
      content += `<p>Level ${draft.level} ${escapeHTML(draft.movementType)}, ${escapeHTML(draft.size)}, ${escapeHTML(WEAPON_GROUP_LABELS[draft.weaponProficiency])}.</p>`
        + `<p>Skills: ${draft.skills.map(id => escapeHTML(id === 'personal.custom' ? draft.personal?.name : catalog.find(item => sourceId(item) === id)?.name)).join(', ')}.</p>`
        + '<p>Confirming grants 1,000 Gold, one Herb and the free basic proficiency weapon (equipped). These grants can only be claimed once. No existing character data is reset.</p>';
      if (draft.level >= 7) content += '<p>Your level also grants weapon Attributes at levels 7, 17 and 27. Choose these on your free weapon’s Refines section after creation; normal attribute restrictions apply.</p>';
    }
    content += '<label><input type="checkbox" name="back"> Go back one step</label>';
    const result = await foundry.applications.api.DialogV2.prompt({
      window: { title: `Create Character - ${titles[step]}` }, content,
      ok: { label: step === 4 ? 'Finish Creation' : step === 3 ? 'Update / Continue' : 'Continue',
        callback: (_event: Event, button: HTMLButtonElement) => Object.fromEntries(new FormData(button.form!).entries()) }
    });
    if (!result || typeof result !== 'object') return;
    const values = result as Record<string, string>;
    if (values.back) draft.step = Math.max(0, step - 1);
    else {
      try {
        if (step === 0) {
          const movementChanged = draft.movementType !== values.movementType;
          Object.assign(draft, { level: Number(values.level), movementType: values.movementType, weaponProficiency: values.weaponProficiency, size: values.size });
          if (!Number.isInteger(draft.level) || draft.level < 1 || (!game.user.isGM && draft.level !== (creationPermissions(actor).higherLevel ? creationPermissions(actor).startingLevel ?? 1 : 1))) throw new Error('Invalid starting level.');
          if (!STARTING_WEAPONS[draft.weaponProficiency] || !MOVEMENT_SKILLS[draft.movementType] || !draft.size) throw new Error('Choose all identity criteria.');
          if (movementChanged) draft.skills = [];
        } else if (step === 1) {
          for (const key of Object.keys(STAT_FLOOR) as StatKey[]) draft.stats[key] = Number(values[key]);
          const nonCombat = draft.nonCombat;
          validateCreationPoints({ ...draft, nonCombat: { strength: 3, intellect: 3, perception: 0, charisma: 0 } });
          draft.nonCombat = nonCombat;
        } else if (step === 2) {
          for (const key of NON_COMBAT_KEYS) draft.nonCombat[key] = Number(values[key]);
          validateCreationPoints(draft);
        } else if (step === 3) {
          draft.skills = Array.from({ length: skillCapForLevel(draft.level) }, (_, index) => values[`skill${index}`] ?? '');
          if (values.personalName !== undefined) draft.personal = { name: values.personalName, effect: values.personalEffect ?? '' };
          if (draft.skills.some(id => !id)) {
            await actor.setFlag(SYSTEM_ID, 'creationDraft', draft);
            continue;
          }
          validateCreation(draft, actor, catalog);
        } else {
          await finalizeCreation(actor, draft, catalog);
          ui.notifications.info('Character created: starting Gold, Herb, weapon and skills granted.');
          return;
        }
        draft.step++;
      } catch (error) {
        ui.notifications.error(error instanceof Error ? error.message : 'Character creation could not continue.');
      }
    }
    await actor.setFlag(SYSTEM_ID, 'creationDraft', draft);
  }
}
