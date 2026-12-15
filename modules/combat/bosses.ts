import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { phaseState } from './phaseState.ts';
import { onBeforeAction } from './skillLifecycle.ts';
import { spendWholeAction } from './actionState.ts';
import { withTurnLock } from './turnLock.ts';
import { legalAdjacentPlacements, assertLegalPlacement } from './placement.ts';
import type { CombatContext, CombatResult } from '../../types/hol.ts';
import { tokenDocumentDistance } from './apply.ts';
import { isLivingProfile } from '../personalSkills.ts';
import type { UnitProfile } from '../../types/hol.ts';

export interface BossState {
  barriers: boolean;
  broken: string[];
  markers: number;
  skillThresholds: Record<string, number>;
  stagger?: { encounterId: string; round: number; type: string };
}
export const escapeBossText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const escape = escapeBossText;

export function readBossState(actor: Actor): BossState | null {
  const value = actor.flags?.[SYSTEM_ID]?.boss;
  if (value == null) return null;
  if (typeof value !== 'object') throw new Error('Invalid boss configuration.');
  const data = value as BossState;
  if (typeof data.barriers !== 'boolean' || !Array.isArray(data.broken)
    || !data.broken.every(key => typeof key === 'string' && /^\d+,\d+$/.test(key))
    || !Number.isInteger(data.markers) || data.markers < 0
    || !data.skillThresholds || typeof data.skillThresholds !== 'object'
    || !Object.values(data.skillThresholds).every(n => Number.isInteger(n) && n >= 0)
    || data.stagger && (typeof data.stagger.encounterId !== 'string'
      || !Number.isInteger(data.stagger.round) || typeof data.stagger.type !== 'string')) {
    throw new Error('Invalid boss state; ask the GM to configure the boss again.');
  }
  return data;
}

export function bossSkillEnabled(actor: Actor, itemId: string): boolean {
  const boss = readBossState(actor);
  const threshold = boss?.skillThresholds[itemId];
  return threshold === undefined || boss!.markers <= threshold;
}

export function occupiedCells(token: TokenDocument): string[] {
  if (!Number.isInteger(token.width) || !Number.isInteger(token.height) || token.width < 1 || token.height < 1) {
    throw new Error('Bosses require whole-square token dimensions.');
  }
  return Array.from({ length: token.height }, (_, y) =>
    Array.from({ length: token.width }, (_, x) => `${x},${y}`)).flat();
}

export function targetCell(token: TokenDocument, key?: string): { key: string; x: number; y: number } {
  const cells = occupiedCells(token);
  if (key === undefined && cells.length > 1) throw new Error('Choose the exact occupied square to target.');
  const selected = key ?? cells[0]!;
  if (!cells.includes(selected)) throw new Error('That square is no longer occupied by the target.');
  const [col, row] = selected.split(',').map(Number);
  const size = token.parent!.grid.size;
  return { key: selected, x: token.x + col! * size, y: token.y + row! * size };
}

export function targetedDistance(attacker: TokenDocument, defender: TokenDocument, cell?: string): number {
  const point = targetCell(defender, cell);
  return tokenDocumentDistance(attacker, { parent: defender.parent, x: point.x, y: point.y, width: 1, height: 1 });
}

export function attackerTargetCell(attacker: TokenDocument, defender: TokenDocument, cell?: string): Point {
  const point = targetCell(defender, cell);
  const size = attacker.parent!.grid.size;
  const positions = occupiedCells(attacker).map(key => {
    const [x, y] = key.split(',').map(Number);
    return { x: attacker.x + x! * size, y: attacker.y + y! * size };
  });
  return positions.sort((a, b) => Math.abs(a.x - point.x) + Math.abs(a.y - point.y)
    - Math.abs(b.x - point.x) - Math.abs(b.y - point.y))[0]!;
}

export async function chooseTargetCell(token: TokenDocument): Promise<string | null> {
  const cells = occupiedCells(token);
  if (cells.length === 1) return cells[0]!;
  const state = readBossState(token.actor!);
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Target Occupied Square' },
    content: `<p>Range, terrain, and barriers use this square.</p><select name="cell">${cells.map(key =>
      `<option value="${key}">${key}${state?.barriers ? state.broken.includes(key) ? ' - broken barrier' : ' - intact barrier' : ''}</option>`).join('')}</select>`,
    ok: { label: 'Target', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form!.elements.namedItem('cell') as HTMLSelectElement).value }
  });
  if (value == null) return null;
  if (typeof value !== 'string' || !cells.includes(value)) throw new Error('Choose an occupied square.');
  return value;
}

export function bossBlocked(actor: Actor): boolean {
  const stagger = readBossState(actor)?.stagger;
  return !!stagger && stagger.encounterId === game.combat?.id;
}

export function assertBossCanAct(actor: Actor): void {
  if (bossBlocked(actor)) throw new Error('All barriers are broken: this unit is staggered until the end of the attacker\'s next phase.');
}

export function bossCombatContext(attacker: TokenDocument, defender: TokenDocument, cell?: string): CombatContext {
  const barrier = (token: TokenDocument, key: string): boolean => {
    const state = readBossState(token.actor!);
    if (state && (state.barriers || state.markers > 0) && token.actorLink) throw new Error('Use an unlinked token for a boss with barriers or markers.');
    return !!state?.barriers && !state.broken.includes(key);
  };
  // Counterattacks target the initiating unit's nearest occupied square.
  const size = attacker.parent!.grid.size;
  const point = targetCell(defender, cell);
  const nearest = occupiedCells(attacker).sort((a, b) => {
    const distance = (key: string): number => {
      const [x, y] = key.split(',').map(Number);
      return Math.abs(attacker.x + x! * size - point.x) + Math.abs(attacker.y + y! * size - point.y);
    };
    return distance(a) - distance(b);
  })[0]!;
  return { attackerBarrier: barrier(attacker, nearest), defenderBarrier: barrier(defender, point.key),
    attackerBlocked: bossBlocked(attacker.actor!), defenderBlocked: bossBlocked(defender.actor!) };
}

export async function finishBossCombat(
  attacker: TokenDocument, defender: TokenDocument, cell: string | undefined, result: CombatResult
): Promise<void> {
  const boss = readBossState(defender.actor!);
  if (!boss?.barriers) return;
  const key = targetCell(defender, cell).key;
  if (boss.broken.includes(key)) return;
  const broken = [...boss.broken, key];
  const state = phaseState(game.combat);
  if (!state || state.index < 0 || !game.combat) throw new Error('Barrier encounters require configured phases.');
  const stagger = occupiedCells(defender).every(square => broken.includes(square))
    ? { encounterId: game.combat.id, round: state.round, type: state.types[state.index]! } : undefined;
  await defender.actor!.setFlag(SYSTEM_ID, 'boss', { ...boss, broken, ...(stagger ? { stagger } : {}) });
  await ChatMessage.create({ content: `<p>${escape(defender.name)}: barrier ${escape(key)} breaks.${
    stagger ? ' All barriers are broken; staggered through the end of the attacker\'s next phase.' : ''}</p>`,
  ...(defender.hidden || attacker.hidden || result.hidden ? { whisper: [game.users.activeGM!.id] } : {}) });
}

export async function expireBossStagger(combat: Combat, actors: Iterable<Actor>, type: string, round: number): Promise<void> {
  for (const actor of actors) {
    const state = readBossState(actor);
    if (state?.stagger?.encounterId !== combat.id || state.stagger.type !== type || round <= state.stagger.round) continue;
    const { stagger: _expired, ...rest } = state;
    await actor.setFlag(SYSTEM_ID, 'boss', rest);
  }
}

export function divisionHealingBlocked(actor: Actor): boolean {
  const division = actor.flags?.[SYSTEM_ID]?.divisionCopy as { groupId?: string } | undefined;
  const group = division?.groupId ?? actor.flags?.[SYSTEM_ID]?.divisionGroup;
  if (typeof group !== 'string' || !group) return false;
  return Array.from(game.scenes ?? []).some(scene => Array.from(scene.tokens).some(token => {
    const copy = token.actor?.flags?.[SYSTEM_ID]?.divisionCopy as { groupId?: string } | undefined;
    return copy?.groupId === group;
  }));
}

export function canRecoverHP(actor: Actor, profile: UnitProfile = buildUnitProfile(actor, { weaponTags })): boolean {
  return isLivingProfile(profile) && !divisionHealingBlocked(actor);
}

export async function configureBoss(actor: Actor): Promise<void> {
  if (!game.user.isGM || actor.type !== 'unit') throw new Error('Only the GM may configure unit barriers and HP markers.');
  const previous = readBossState(actor);
  const snapshot = JSON.stringify(previous);
  const skills = actor.items.filter(item => item.type === 'skill');
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Barriers and HP Markers' },
    content: `<p>Use an unlinked token. Saving resets broken barriers and stagger. Markers are additional full HP bars.</p>
      <label><input type="checkbox" name="barriers" ${previous?.barriers ? 'checked' : ''}>One barrier per occupied square</label>
      <label>Remaining HP markers <input name="markers" type="number" min="0" step="1" value="${previous?.markers ?? 0}"></label>
      <p>Skill unlock thresholds: available when remaining markers are at or below this number. Leave blank for always.</p>
      ${skills.map((item, index) => `<label>${escape(item.name)}<input name="skill${index}" type="number" min="0" step="1"
        value="${previous?.skillThresholds[item.id] ?? ''}"></label>`).join('')}`,
    ok: { label: 'Save boss', callback: (_event: Event, button: HTMLButtonElement) => {
      const form = button.form!;
      const input = (name: string): HTMLInputElement => form.elements.namedItem(name) as HTMLInputElement;
      return { barriers: input('barriers').checked, markers: input('markers').value,
        thresholds: skills.map((_, index) => input(`skill${index}`).value) };
    } }
  });
  if (!choice) return;
  if (JSON.stringify(readBossState(actor)) !== snapshot) throw new Error('Boss state changed; reopen its configuration.');
  const { barriers, markers, thresholds } = choice as { barriers: boolean; markers: string; thresholds: string[] };
  const skillThresholds: Record<string, number> = {};
  if (!/^\d+$/.test(markers)) throw new Error('Enter a nonnegative whole marker count.');
  thresholds.forEach((value, index) => {
    if (!value) return;
    if (!/^\d+$/.test(value)) throw new Error('Enter whole skill thresholds or leave them blank.');
    skillThresholds[skills[index]!.id] = Number(value);
  });
  await withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM may configure boss state.');
    if (JSON.stringify(readBossState(actor)) !== snapshot) throw new Error('Boss state changed; reopen its configuration.');
    await actor.setFlag(SYSTEM_ID, 'boss', { barriers, markers: Number(markers), broken: [], skillThresholds });
  });
}

interface PendingDivision {
  id: string;
  encounterId: string;
  phase: string;
  token: Record<string, unknown>;
}

async function completeDivision(token: Token): Promise<void> {
  const actor = token.actor!;
  const pending = actor.flags?.[SYSTEM_ID]?.divisionPending as PendingDivision | undefined;
  const combat = game.combat, scene = token.document.parent;
  const state = phaseState(combat);
  if (!pending || typeof pending.id !== 'string' || typeof pending.token !== 'object'
    || !combat || !scene || combat.id !== pending.encounterId || !state || !state.types.includes(pending.phase)) {
    throw new Error('An interrupted Divide needs its original encounter and scene before it can be resumed.');
  }
  const matches = Array.from(scene.tokens).filter(entry => entry.flags?.[SYSTEM_ID]?.divisionId === pending.id);
  if (matches.length > 1) throw new Error('Duplicate Divide copies require GM correction.');
  const copy = matches[0] ?? (await scene.createEmbeddedDocuments('Token', [pending.token]))[0] as TokenDocument | undefined;
  if (!copy) throw new Error('Copy creation was cancelled. Use Divide again as GM to resume without paying twice.');
  let entry = combat.combatants.find(entry => entry.token?.uuid === copy.uuid);
  if (!entry) {
    entry = (await combat.createEmbeddedDocuments('Combatant', [{
      tokenId: copy.id, actorId: copy.actorId, sceneId: scene.id, hidden: copy.hidden
    }]))[0] as Combatant | undefined;
  }
  if (!entry) throw new Error('Copy encounter registration was cancelled. Use Divide again as GM to resume.');
  const current = phaseState(combat)!;
  await combat.setFlag(SYSTEM_ID, 'phases', { ...current, assignments: { ...current.assignments, [entry.id]: pending.phase } });
  await actor.setFlag(SYSTEM_ID, 'divisionPending', null);
  if (actor.flags?.[SYSTEM_ID]?.divisionPending) throw new Error('Divide completed, but its transaction guard could not be cleared.');
}

export async function resolveBossAction(token: Token, action: string, selection: string, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    if (action === 'divide' && token.actor?.flags?.[SYSTEM_ID]?.divisionPending) {
      if (!game.users.activeGM?.isSelf || !requester.isGM) throw new Error('Only the GM may resume an interrupted Divide.');
      await completeDivision(token);
      return;
    }
    onBeforeAction(token, requester, true);
    const actor = token.actor!;
    if (token.document.actorLink) throw new Error('Use an unlinked token for boss actions.');
    const profile = buildUnitProfile(actor, { weaponTags });
    if (action === 'repair') {
      const state = readBossState(actor);
      const cells = occupiedCells(token.document);
      const chosen = selection.split(';').filter(Boolean);
      if (!state?.barriers || cells.some(key => !state.broken.includes(key))) throw new Error('Repair is available only after all barriers break.');
      if (!chosen.length || new Set(chosen).size !== chosen.length || chosen.some(key => !cells.includes(key))
        || chosen.length > profile.derived.charge) throw new Error('Choose broken barriers within available Charge.');
      await spendWholeAction(token, true);
      await actor.update({ 'system.charge': profile.derived.charge - chosen.length,
        [`flags.${SYSTEM_ID}.boss.broken`]: state.broken.filter(key => !chosen.includes(key)) });
    } else if (action === 'divide') {
      if (!requester.isGM) throw new Error('Divide is a GM-only skill.');
      if ((!profile.skills.has('divide') && !profile.skills.has('gm.divide')) || profile.currentHP < 2) {
        throw new Error('Divide requires its assigned skill and at least 2 HP.');
      }
      const point = JSON.parse(selection) as Point;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
        || !legalAdjacentPlacements(token.document).some(p => p.x === point.x && p.y === point.y)) {
        throw new Error('Choose a legal adjacent square for the copy.');
      }
      assertLegalPlacement(token.document, point);
      const hp = Math.floor(profile.currentHP / 2);
      const source = actor.toObject();
      const groupId = String(actor.flags?.[SYSTEM_ID]?.divisionGroup ?? foundry.utils.randomID());
      const system = foundry.utils.deepClone(source.system);
      system.skills = [];
      system.money = 0;
      system.charge = 0;
      system.resources.hp.value = hp;
      system.inventory.items = [];
      const weapons = actor.items.filter(item => item.type === 'weapon'
        && actor.system.inventory.weapons.includes(item.id)).map(item => item.toObject());
      const copyFlags = { [SYSTEM_ID]: { divisionCopy: { groupId, originalUuid: actor.uuid,
        totals: profile.totals, traits: profile.traits, move: profile.derived.move } } };
      const data = token.document.toObject();
      delete data._id;
      const id = foundry.utils.randomID(), state = phaseState(game.combat)!;
      const copyData = { ...data, ...point, actorLink: false,
        name: `${token.name} (Copy)`, delta: { name: `${actor.name} (Copy)`, type: 'unit', img: actor.img,
          system, items: weapons, effects: [], flags: copyFlags },
        flags: { [SYSTEM_ID]: { divisionId: id } } };
      await spendWholeAction(token, true);
      await actor.update({ 'system.resources.hp.value': hp, [`flags.${SYSTEM_ID}.divisionGroup`]: groupId,
        [`flags.${SYSTEM_ID}.divisionPending`]: { id, encounterId: game.combat!.id,
          phase: state.types[state.index]!, token: copyData } });
      if (!(actor.flags?.[SYSTEM_ID]?.divisionPending as PendingDivision | undefined)?.id) {
        throw new Error('Divide HP/transaction update was cancelled. Resolve the spent action before retrying.');
      }
      await completeDivision(token);
    } else throw new Error('Unknown boss action.');
  });
}

export async function promptBossAction(token: Token, action: 'divide' | 'repair'): Promise<void> {
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  let selection: unknown;
  if (action === 'divide' && token.actor.flags?.[SYSTEM_ID]?.divisionPending) selection = '';
  else if (action === 'divide') {
    const positions = legalAdjacentPlacements(token.document);
    if (!positions.length) throw new Error('There is no legal adjacent space for a copy.');
    const index = await foundry.applications.api.DialogV2.prompt({
      window: { title: 'Divide: Copy Position' },
      content: `<select name="position">${positions.map((point, i) =>
        `<option value="${i}">${point.x / token.document.parent!.grid.size + 1}, ${point.y / token.document.parent!.grid.size + 1}</option>`).join('')}</select>`,
      ok: { label: 'Divide', callback: (_event: Event, button: HTMLButtonElement) =>
        (button.form!.elements.namedItem('position') as HTMLSelectElement).value }
    });
    if (index == null) return;
    const point = positions[Number(index)];
    if (!point) throw new Error('Choose a copy position.');
    selection = JSON.stringify(point);
  } else {
    const boss = readBossState(token.actor);
    if (!boss?.barriers) throw new Error('This unit has no configured barriers.');
    selection = await foundry.applications.api.DialogV2.prompt({
      window: { title: 'Repair Barriers' },
      content: `<p>Each selected barrier costs 1 Charge.</p>${boss.broken.map(key =>
        `<label><input type="checkbox" name="cell" value="${escape(key)}">${escape(key)}</label>`).join('')}`,
      ok: { label: 'Repair', callback: (_event: Event, button: HTMLButtonElement) =>
        Array.from(button.form!.querySelectorAll<HTMLInputElement>('input:checked')).map(input => input.value).join(';') }
    });
    if (selection == null) return;
  }
  const gm = game.users.activeGM;
  if (!gm || !token.document.parent) throw new Error('An active GM viewing this scene is required.');
  await ChatMessage.create({ content: `<p>${action === 'divide' ? 'Divide' : 'Barrier repair'} requested.</p>`,
    whisper: [gm.id, game.user.id], flags: { [SYSTEM_ID]: { bossAction: {
      sceneId: token.document.parent.id, tokenId: token.id, action, selection
    } } } });
}

export function registerBossActions(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: object, userId: string) => {
    const data = message.flags?.[SYSTEM_ID]?.bossAction as Record<string, unknown> | undefined;
    if (!data || !game.users.activeGM?.isSelf) return;
    const requester = game.users.get(userId);
    const run = async (): Promise<void> => {
      if (!requester || data.sceneId !== canvas?.scene?.id || typeof data.tokenId !== 'string'
        || typeof data.action !== 'string' || typeof data.selection !== 'string') throw new Error('Invalid boss action request.');
      const token = canvas?.tokens?.placeables.find(entry => entry.id === data.tokenId);
      if (!token) throw new Error('The boss token is no longer on this scene.');
      await resolveBossAction(token, data.action, data.selection, requester);
    };
    void run().catch(error => {
      console.error('HoL | Boss action failed', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Boss action failed; check the console.');
    });
  });
}
