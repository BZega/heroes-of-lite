import { SYSTEM_ID, WEAPON_GROUP_LABELS } from './constants.ts';
import { buildUnitProfile, STAT_FLOOR, STAT_LABELS, statCapsForLevel as statCaps } from './rules.ts';
import { checkSkillEligibility, skillCapForLevel, skillSlotError, slugForSkill, weaponProficiencies, type SkillCandidate, type SkillContext } from './skills.ts';
import { syncRefineEffects } from './effects/buffs.ts';
import { weaponTags, weaponRefineNames } from './refineIndex.ts';
import { withTurnLock } from './combat/turnLock.ts';
import type { StatBlock, StatKey } from '../types/hol.ts';
import { choosePerformStats, readPerformStats, type PerformStat } from './perform.ts';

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
  performStats?: PerformStat[];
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

export function creationSkillContext(actor: Actor, system: CreationDraft | Actor['system'], known: Item[], requester = game.user): SkillContext {
  return {
    level: Number(system.level), movementType: system.movementType,
    weaponProficiencies: weaponProficiencies(system, known),
    trait: String(system.trait ?? ''), knownSlugs: new Set(known.map(slugForSkill)),
    hasCombatArt: known.some(item => Number(item.system.requiredCharge) > 0 || item.system.tags?.includes('combatArt')),
    isGM: requester.isGM,
    allowPersonal: creationPermissions(actor).personal === true
  };
}

const CUSTOM_PERSONAL: SkillCandidate = { system: { typeGroup: 'personal', prerequisite: ['gmApproval:personal'] } };

export function validateCreation(draft: CreationDraft, actor: Actor, catalog: Item[], requester = game.user): void {
  const permissions = creationPermissions(actor);
  if (!Number.isSafeInteger(draft.level) || draft.level < 1
    || (!requester.isGM && draft.level > Number(permissions.higherLevel ? permissions.startingLevel ?? 1 : 1))) {
    throw new Error('The GM must authorize the starting level.');
  }
  if (!Object.hasOwn(STARTING_WEAPONS, draft.weaponProficiency) || !Object.hasOwn(MOVEMENT_SKILLS, draft.movementType)
    || !['small', 'medium', 'large'].includes(draft.size)) throw new Error('Choose a proficiency, movement type and size.');
  validateCreationPoints(draft);
  if (draft.skills.includes('skill.perform')) readPerformStats(draft.performStats);
  if (draft.skills.length !== skillCapForLevel(draft.level) || new Set(draft.skills).size !== draft.skills.length) {
    throw new Error('Choose one movement bonus skill and one different skill for every remaining unlocked slot.');
  }
  const slots = draft.skills.map(id => id === 'personal.custom' ? CUSTOM_PERSONAL : catalog.find(item => sourceId(item) === id));
  const known: Item[] = [];
  for (const [index, id] of draft.skills.entries()) {
    const candidate = slots[index];
    if (!candidate) throw new Error('A selected skill is no longer available.');
    const slotError = skillSlotError(candidate, index, slots, draft.level);
    if (slotError) throw new Error(slotError);
    if (id === 'personal.custom') {
      if ((!requester.isGM && !permissions.personal) || !draft.personal?.name.trim() || !draft.personal.effect.trim()) {
        throw new Error('A GM-approved personal replaces the Level 1 choice, or the Level 5 choice for Perform. Enter a name and effect.');
      }
      continue;
    }
    const item = catalog.find(item => sourceId(item) === id && item.type === 'skill');
    if (!item) throw new Error('A selected skill is no longer available.');
    if (!index) {
      if (!MOVEMENT_SKILLS[draft.movementType]!.includes(slugForSkill(item))) throw new Error('Choose a movement-type bonus skill.');
    } else {
      const context = creationSkillContext(actor, draft, known, requester);
      context.level = index === 1 ? 1 : (index - 1) * 5;
      const verdict = checkSkillEligibility(item, context);
      if (!verdict.ok) throw new Error(`${item.name} ${verdict.reason}.`);
    }
    known.push(item);
  }
}

export function combatPointBudget(level: number): number { return 12 + (level - 1) * 3; }

export function validateCombatPoints(draft: CreationDraft): void {
  if (!Number.isSafeInteger(draft.level) || draft.level < 1) throw new Error('Choose a valid starting level.');
  const caps = statCaps(draft.level);
  let spent = 0;
  for (const key of Object.keys(STAT_FLOOR) as StatKey[]) {
    const value = draft.stats[key];
    if (!Number.isInteger(value) || value < STAT_FLOOR[key] || value > (key === 'hp' ? caps.hp : caps.stat)) {
      throw new Error(`${STAT_LABELS[key]} is outside its level ${draft.level} bounds.`);
    }
    spent += value - STAT_FLOOR[key];
  }
  if (spent !== combatPointBudget(draft.level)) throw new Error(`Allocate exactly ${combatPointBudget(draft.level)} combat points.`);
  // Only the last level of each earlier cap band can constrain reachability.
  for (const level of [1, 10, 15, 20, 25]) {
    if (level >= draft.level) continue;
    const earlierCaps = statCaps(level);
    const deferred = (Object.keys(STAT_FLOOR) as StatKey[]).reduce((sum, key) =>
      sum + Math.max(0, draft.stats[key] - (key === 'hp' ? earlierCaps.hp : earlierCaps.stat)), 0);
    const available = (draft.level - level) * 3;
    if (deferred > available) {
      throw new Error(`This allocation cannot be reached by normal leveling: ${deferred} points exceed the Level ${level} caps, but only ${available} points are gained afterward.`);
    }
  }
}

export function validateCreationPoints(draft: CreationDraft): void {
  validateCombatPoints(draft);
  if (NON_COMBAT_KEYS.some(key => !Number.isInteger(draft.nonCombat[key]) || draft.nonCombat[key] < 0 || draft.nonCombat[key] > 3)
    || NON_COMBAT_KEYS.reduce((sum, key) => sum + draft.nonCombat[key], 0) !== 6) {
    throw new Error('Allocate exactly 6 non-combat points, with 0-3 in each stat.');
  }
}

function creationUpdates(draft: CreationDraft, catalog: Item[]): Record<string, unknown> {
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
  const updates: Record<string, unknown> = {
      'system.level': draft.level, 'system.movementType': draft.movementType,
      'system.weaponProficiency': draft.weaponProficiency, 'system.size': draft.size,
      'system.stats': draft.stats, 'system.nonCombat': draft.nonCombat,
      'system.money': 1000, 'system.resources.hp.value': draft.stats.hp - (draft.skills.includes('skill.perform') ? 3 : 0),
      [`flags.${SYSTEM_ID}.creationComplete`]: true,
      [`flags.${SYSTEM_ID}.creationDraft`]: null,
      ...(draft.skills.includes('skill.perform') ? { [`flags.${SYSTEM_ID}.performStats`]: readPerformStats(draft.performStats) } : {}),
      items: sources.map((data, index) => ({ ...data, _id: `HOLStart${index.toString(36).padStart(8, '0')}`, sort: index }))
  };
  const embedded = updates.items as { _id: string }[];
  updates['system.inventory'] = { weapons: [embedded[0]!._id], items: [embedded[1]!._id], equipped: embedded[0]!._id };
  updates['system.skills'] = embedded.slice(2).map(item => item._id);
  return updates;
}

/** Recheck current permissions and grants inside the active GM's shared queue. */
export async function finalizeCreation(actor: Actor, draft: CreationDraft, catalog: Item[], requester = game.user): Promise<void> {
  await withTurnLock(async () => {
    if (!game.user.isGM || !game.users.activeGM?.isSelf) throw new Error('Only the active GM can finalize character creation.');
    if (actor.type !== 'unit' || !actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this character.');
    if (actor.flags?.[SYSTEM_ID]?.['creationComplete']) throw new Error('Character creation has already been completed.');
    validateCreation(draft, actor, catalog, requester);
    if (actor.items.size || actor.system.money || (actor.system.skills ?? []).some(Boolean)) {
      throw new Error('Guided creation is for an empty inventory with no Gold or assigned skills. Use the normal sheet to finish an existing character.');
    }
    const updates = creationUpdates(draft, catalog);
    await actor.update(updates);
    if (!actor.flags?.[SYSTEM_ID]?.['creationComplete']) throw new Error('Character creation was rejected; no successful completion was recorded.');
    await syncRefineEffects(actor, actor.items.get(actor.system.inventory.equipped) ?? null, []);
  });
}

function readCreationDraft(value: unknown): CreationDraft {
  if (!value || typeof value !== 'object') throw new Error('Invalid character creation request.');
  const draft = value as Record<string, unknown>;
  const stats = draft.stats;
  const nonCombat = draft.nonCombat;
  if (typeof draft.level !== 'number' || typeof draft.movementType !== 'string'
    || typeof draft.weaponProficiency !== 'string' || typeof draft.size !== 'string'
    || !stats || typeof stats !== 'object' || !nonCombat || typeof nonCombat !== 'object'
    || !Array.isArray(draft.skills) || draft.skills.length > 8 || !draft.skills.every(id => typeof id === 'string')) {
    throw new Error('Invalid character creation request.');
  }
  const readPoints = <K extends string>(data: object, keys: readonly K[]): Record<K, number> => {
    const values: Record<string, number> = {};
    for (const key of keys) {
      const value = (data as Record<string, unknown>)[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('Creation points must be whole numbers.');
      values[key] = value;
    }
    return values as Record<K, number>;
  };
  let personal: CreationDraft['personal'];
  if (draft.personal !== undefined) {
    const value = draft.personal;
    if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string'
      || !('effect' in value) || typeof value.effect !== 'string') throw new Error('Invalid personal skill.');
    personal = { name: value.name, effect: value.effect };
  }
  return { step: 4, level: draft.level, movementType: draft.movementType, weaponProficiency: draft.weaponProficiency,
    size: draft.size, stats: readPoints(stats, Object.keys(STAT_FLOOR) as StatKey[]),
    nonCombat: readPoints(nonCombat, NON_COMBAT_KEYS), skills: [...draft.skills], personal,
    ...(draft.performStats !== undefined ? { performStats: readPerformStats(draft.performStats) } : {}) };
}

/** Private ChatMessage hooks provide the authenticated author, not a claimed socket identity. */
export function registerCreationAuthority(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const request = message.flags?.[SYSTEM_ID]?.['creationRequest'];
    if (request === undefined) return;
    return (async () => {
      try {
        if (!request || typeof request !== 'object' || !('actorUuid' in request) || typeof request.actorUuid !== 'string'
          || !('draft' in request)) throw new Error('Invalid character creation request.');
        const requester = game.users.get(userId);
        const actor = await fromUuid(request.actorUuid);
        if (!requester || !(actor instanceof Actor)) throw new Error('The character or requesting user no longer exists.');
        await finalizeCreation(actor, readCreationDraft(request.draft), await creationCatalog(), requester);
        await message.update({ content: '<p>Character creation completed: starting Gold, Herb, weapon and skills granted.</p>' });
      } catch (error) {
        console.error('HoL | Character creation request failed:', error);
        const reason = error instanceof Error ? error.message : 'Unexpected error. See the GM console.';
        await message.update({ content: `<p>Character creation failed: ${escapeHTML(reason)} Check the character before retrying; any recorded grants will not be repeated.</p>` });
        ui.notifications.error(`Character creation failed: ${reason}`);
      }
    })().catch(error => {
      console.error('HoL | Could not acknowledge character creation:', error);
      ui.notifications.error('Could not acknowledge character creation. Check the character and the GM console before retrying.');
    });
  });
}

export async function requestCreation(actor: Actor, draft: CreationDraft): Promise<boolean> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to finalize character creation. Your draft is still saved.');
  if (gm.isSelf && game.user.isGM) {
    await finalizeCreation(actor, readCreationDraft(draft), await creationCatalog());
    return true;
  }
  await ChatMessage.create({
    content: '<p>Character creation requested; awaiting the active GM. Completion or failure will appear here.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { creationRequest: { actorUuid: actor.uuid, draft: readCreationDraft(draft) } } }
  });
  return false;
}

export function allocationContent(draft: CreationDraft, combat: boolean): string {
  const caps = statCaps(draft.level);
  const total = combat ? combatPointBudget(draft.level) : 6;
  const fields = (combat ? Object.keys(STAT_FLOOR) : [...NON_COMBAT_KEYS]).map(key => {
    const combatKey = key as StatKey;
    const nonKey = key as typeof NON_COMBAT_KEYS[number];
    const min = combat ? STAT_FLOOR[combatKey] : 0;
    const max = combat ? (key === 'hp' ? caps.hp : caps.stat) : 3;
    const value = combat ? draft.stats[combatKey] : draft.nonCombat[nonKey];
    return `<label>${escapeHTML(combat ? STAT_LABELS[combatKey] : key)} <input type="number" step="1" required name="${key}" min="${min}" max="${max}" value="${value}"></label>`;
  }).join('');
  const spent = combat
    ? (Object.keys(STAT_FLOOR) as StatKey[]).reduce((sum, key) => sum + draft.stats[key] - STAT_FLOOR[key], 0)
    : NON_COMBAT_KEYS.reduce((sum, key) => sum + draft.nonCombat[key], 0);
  return `<section class="hol-creation-allocation" data-combat="${combat}">`
    + `<p>${combat ? `Spend ${total} points above the base stats (12 at Level 1, then 3 per level). HP cap ${caps.hp}; other caps ${caps.stat}. Higher-level allocations must be reachable through each earlier cap band.` : 'Spend exactly 6 points; each stat can be 0-3. Leveling never adds non-combat points.'}</p>`
    + `<output class="hol-creation-budget" aria-live="polite" data-budget>${total - spent} remaining / ${total}</output>`
    + `<div class="hol-creation-grid">${fields}</div></section>`;
}

/** Attach only to this dialog's DOM; listeners disappear when the step closes. */
export function bindAllocationCounters(element: HTMLElement, draft: CreationDraft): void {
  const section = element.querySelector<HTMLElement>('.hol-creation-allocation');
  const counter = section?.querySelector<HTMLOutputElement>('[data-budget]');
  if (!section || !counter) return;
  const combat = section.dataset['combat'] === 'true';
  const inputs = Array.from(section.querySelectorAll<HTMLInputElement>('input[type="number"]'));
  const update = (): void => {
    const total = combat ? combatPointBudget(draft.level) : 6;
    let remaining = total;
    let valid = true;
    const proposed = foundry.utils.deepClone(draft);
    for (const input of inputs) {
      const value = input.valueAsNumber;
      if (!Number.isSafeInteger(value) || !input.checkValidity()) valid = false;
      remaining -= value - (combat ? STAT_FLOOR[input.name as StatKey] : 0);
      if (combat) proposed.stats[input.name as StatKey] = value;
      else proposed.nonCombat[input.name as typeof NON_COMBAT_KEYS[number]] = value;
    }
    let text = Number.isFinite(remaining)
      ? remaining < 0 ? `${-remaining} overspent / ${total}` : `${remaining} remaining / ${total}`
      : `Enter whole numbers for all stats / ${total}`;
    if (!valid) text += '. Check the displayed bounds.';
    if (valid && remaining === 0 && combat) {
      try { validateCombatPoints(proposed); }
      catch (error) {
        valid = false;
        text += `. ${error instanceof Error ? error.message : 'Invalid combat allocation.'}`;
      }
    }
    counter.textContent = text;
    counter.dataset['state'] = !valid || remaining < 0 ? 'invalid' : remaining === 0 ? 'complete' : 'remaining';
  };
  section.addEventListener('input', update);
  update();
}

export function creationSummary(actor: Actor, draft: CreationDraft, catalog: Item[]): string {
  const proposed = actor.clone(foundry.utils.expandObject(creationUpdates(draft, catalog)), { keepId: true });
  const profile = buildUnitProfile(proposed, { weaponTags });
  const table = (heading: string, values: Record<string, unknown>): string => `<h3>${heading}</h3><dl class="hol-creation-grid">`
    + Object.entries(values).map(([label, value]) => `<div><dt>${escapeHTML(label)}</dt><dd>${escapeHTML(value)}</dd></div>`).join('') + '</dl>';
  const equipped = proposed.items.get(proposed.system.inventory.equipped)!;
  const herb = proposed.items.get(proposed.system.inventory.items[0])!;
  const permissions = creationPermissions(actor);
  const enabled = [
    permissions.personal && 'GM-approved personal', permissions.higherLevel && `Starting level up to ${permissions.startingLevel ?? 1}`,
    permissions.purchases && 'Starting consumable purchases', permissions.weapons && 'Additional starting weapons'
  ].filter(Boolean);
  const refines = weaponRefineNames(equipped);
  let content = `<section class="hol-creation-summary"><h2>${escapeHTML(actor.name)}</h2>`
    + table('Identity', { Level: draft.level, Movement: draft.movementType, Size: draft.size,
      Proficiency: WEAPON_GROUP_LABELS[draft.weaponProficiency], Race: actor.system.race || 'Not specified' })
    + table(`Base combat stats (${combatPointBudget(draft.level)} spent; 0 remaining)`,
      Object.fromEntries((Object.keys(STAT_FLOOR) as StatKey[]).map(key => [STAT_LABELS[key], draft.stats[key]])))
    + table('Non-combat stats (6 spent; 0 remaining)', { ...profile.nonCombatStats })
    + table('Effective combat stats', Object.fromEntries((Object.keys(STAT_FLOOR) as StatKey[]).map(key => [STAT_LABELS[key], profile.totals[key]])))
    + table('Equipped sheet values', {
      'Max HP': profile.totals.hp, Power: profile.derived.power, Tri: profile.derived.tri,
      Hit: profile.derived.hit, Avoid: profile.derived.avoid, 'Critical avoid': profile.derived.critAvoid,
      Move: profile.derived.move, Size: profile.derived.size, Con: profile.derived.con, Aid: profile.derived.aid,
      Charge: profile.derived.charge, 'Transformation gauge': profile.derived.gauge, Traits: profile.traits.join(', ') || 'None'
    })
    + '<h3>Skills</h3><ol>'
    + draft.skills.map((id, index) => {
      const item = id === 'personal.custom' ? null : catalog.find(item => sourceId(item) === id);
      const label = index === 0 ? 'Movement bonus' : `Level ${index === 1 ? 1 : (index - 1) * 5}`;
      return `<li><strong>${label}: ${escapeHTML(item?.name ?? draft.personal?.name)}</strong>`
        + `<p>${escapeHTML(item?.system.effect ?? draft.personal?.effect)}</p>`
        + (item ? `<p>${escapeHTML(item.system.type)}; Charge ${Number(item.system.requiredCharge) || 0}; prerequisites: ${escapeHTML((item.system.prerequisite ?? []).join(', ') || 'None')}</p>`
          : '<p>GM-approved personal; written effects require manual adjudication.</p>') + '</li>';
    }).join('') + '</ol>'
    + (draft.skills.includes('skill.perform') ? `<p>Perform drawbacks: maximum HP -3; ${escapeHTML(readPerformStats(draft.performStats).join(', '))} -2 each, while assigned.</p>` : '')
    + table('One-time starting grants', {
      Gold: '1,000', 'Free weapon (equipped)': equipped.name, Might: equipped.system.might,
      Range: `${profile.equipped?.range.min}-${profile.equipped?.range.max}`, 'Damage type': equipped.system.damageType,
      'Innate / weapon Attributes': refines.join(', ') || 'None', Consumable: `1 ${herb.name}`
    })
    + `<p>${escapeHTML(herb.system.effect ?? herb.system.description ?? '')}</p>`
    + `<p>Enabled GM permissions: ${escapeHTML(enabled.join('; ') || 'None')}.</p>`
    + '<p>Conditional skill effects apply during combat. Starting grants are recorded once; existing inventory or Gold prevents finalization. An active GM must be connected.</p>';
  const milestones: [number, string][] = [
    [7, 'Basic Attribute'], [17, 'Any Attribute on a weapon with a Basic Attribute; otherwise Basic'],
    [27, 'Any Attribute on any weapon']
  ];
  const earned = milestones.filter(([level]) => level <= draft.level);
  if (earned.length) content += '<h3>Earned weapon Attributes (choose manually after creation)</h3><ul>'
    + earned.map(([level, description]) => `<li>Level ${level}: ${description}</li>`).join('')
    + '</ul><p>At most two added Attributes per weapon, no duplicates, and at most one Advanced.</p>';
  return content + '<p>Review all choices above, then select Finish Creation to confirm.</p></section>';
}

function select(name: string, values: Record<string, string>, selected: string): string {
  return `<select name="${name}"><option value="">Choose...</option>${Object.entries(values).map(([key, label]) =>
    `<option value="${escapeHTML(key)}" ${key === selected ? 'selected' : ''}>${escapeHTML(label)}</option>`).join('')}</select>`;
}

export function canStartCreation(actor: Actor): boolean {
  return actor.isOwner && !actor.flags?.[SYSTEM_ID]?.['creationComplete']
    && !actor.items.size && !actor.system.money && !(actor.system.skills ?? []).some(Boolean);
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
      content += allocationContent(draft, step === 1);
    } else if (step === 3) {
      content += '<p>Choose your movement bonus first, then your Level 1 skill. Additional slots unlock every 5 levels. Select one skill at a time; each choice refreshes prerequisites for the next.</p>';
      const known: Item[] = [];
      const slots = draft.skills.map(id => id === 'personal.custom' ? CUSTOM_PERSONAL : catalog.find(item => sourceId(item) === id));
      for (let index = 0; index < skillCapForLevel(draft.level); index++) {
        const context = creationSkillContext(actor, draft, known);
        context.level = index === 1 ? 1 : Math.max(1, (index - 1) * 5);
        const choices = catalog.filter(item => item.type === 'skill' && !known.some(known => sourceId(known) === sourceId(item))
          && !skillSlotError(item, index, slots, draft.level)
          && (index === 0 ? MOVEMENT_SKILLS[draft.movementType]?.includes(slugForSkill(item)) : checkSkillEligibility(item, context).ok));
        const options = Object.fromEntries(choices.map(item => [sourceId(item), `${item.name} (${item.system.type})`]));
        if ((game.user.isGM || creationPermissions(actor).personal)
          && !skillSlotError(CUSTOM_PERSONAL, index, slots, draft.level)) options['personal.custom'] = 'GM-approved personal skill (custom)';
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
      content += creationSummary(actor, draft, catalog);
    }
    content += '<label><input type="checkbox" name="back"> Go back one step</label>';
    const result = await foundry.applications.api.DialogV2.prompt({
      window: { title: `Create Character - ${titles[step]}` }, content,
      classes: ['hol-creation'], rejectClose: false,
      render: (_event: Event, dialog: { element: HTMLElement }) => bindAllocationCounters(dialog.element, draft),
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
          if (!Number.isSafeInteger(draft.level) || draft.level < 1 || (!game.user.isGM && draft.level !== (creationPermissions(actor).higherLevel ? creationPermissions(actor).startingLevel ?? 1 : 1))) throw new Error('Invalid starting level.');
          if (!Object.hasOwn(STARTING_WEAPONS, draft.weaponProficiency) || !Object.hasOwn(MOVEMENT_SKILLS, draft.movementType) || !['small', 'medium', 'large'].includes(draft.size)) throw new Error('Choose all identity criteria.');
          if (movementChanged) draft.skills = [];
        } else if (step === 1) {
          for (const key of Object.keys(STAT_FLOOR) as StatKey[]) draft.stats[key] = Number(values[key]);
          validateCombatPoints(draft);
        } else if (step === 2) {
          for (const key of NON_COMBAT_KEYS) draft.nonCombat[key] = Number(values[key]);
          validateCreationPoints(draft);
        } else if (step === 3) {
          draft.skills = Array.from({ length: skillCapForLevel(draft.level) }, (_, index) => values[`skill${index}`] ?? '');
          if (draft.skills.includes('skill.perform') && !draft.performStats) {
            const choices = await choosePerformStats();
            if (!choices) continue;
            draft.performStats = choices;
          }
          if (values.personalName !== undefined) draft.personal = { name: values.personalName, effect: values.personalEffect ?? '' };
          if (draft.skills.some(id => !id)) {
            await actor.setFlag(SYSTEM_ID, 'creationDraft', draft);
            continue;
          }
          validateCreation(draft, actor, catalog);
        } else {
          const completed = await requestCreation(actor, draft);
          ui.notifications.info(completed ? 'Character created: starting Gold, Herb, weapon and skills granted.'
            : 'Character creation sent to the active GM. Watch the private request in chat for the result.');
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
