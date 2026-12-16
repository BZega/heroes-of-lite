/**
 * Support automation.
 *
 * Two supported units gain stat bonuses while within 2 tiles of one another
 * (rules p.21). The pairing must be mutual and only one support may be active
 * per map, so both conditions are checked before any bonus is granted.
 */

import { SUPPORT_RANGE, syncSupportEffect, buffFlags, BUFF_KINDS } from '../effects/buffs.ts';
import { tokenDistance } from '../combat/apply.ts';
import type { SupportRank } from '../../types/hol.ts';
import { isCarried } from '../combat/rescueState.ts';
import { SYSTEM_ID } from '../constants.ts';
import { phaseState } from '../combat/phaseState.ts';

interface SupportChoice {
  partnerId: string;
  rank: SupportRank | null;
}
type SupportChoices = Record<string, SupportChoice>;

function isRank(value: unknown): value is SupportRank {
  return value === 'C' || value === 'B' || value === 'A' || value === 'S';
}

function choiceFor(actor: Actor): SupportChoice {
  const partnerId = actor.system?.activeSupport || '';
  const rank = actor.system?.supports?.[partnerId];
  return { partnerId, rank: isRank(rank) ? rank : null };
}

function choicesFor(combat: Combat): SupportChoices | null {
  const value = combat.flags?.[SYSTEM_ID]?.supportChoices;
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(choice =>
    !choice || typeof choice !== 'object' || typeof choice.partnerId !== 'string'
    || choice.rank !== null && !isRank(choice.rank))) {
    throw new Error('Invalid encounter support choices. The GM must repair the encounter.');
  }
  return value as SupportChoices;
}

function started(combat: Combat): boolean {
  const phase = phaseState(combat);
  return phase ? phase.index >= 0 : combat.round > 0;
}

function locksActor(combat: Combat, actor: Actor): boolean {
  return !!choicesFor(combat)?.[actor.id] || Array.from(combat.combatants).some(entry =>
    entry.actor?.id === actor.id || entry.actor?.system?.activeSupport === actor.id);
}

function encounterFor(actor: Actor): Combat | undefined {
  return Array.from(game.combats ?? (game.combat ? [game.combat] : []))
    .find(combat => (started(combat) || choicesFor(combat) !== null) && locksActor(combat, actor));
}

export function supportLocked(actor: Actor): boolean {
  return !!encounterFor(actor);
}

/** Enforce the map-long choice on document updates, not only sheet buttons. */
export function supportUpdateError(actor: Actor, changes: Record<string, unknown>): string | null {
  const system = changes.system && typeof changes.system === 'object' ? changes.system as Record<string, unknown> : undefined;
  const nextPartner = Object.hasOwn(changes, 'system.activeSupport') ? changes['system.activeSupport'] : system?.activeSupport;
  const ranks = Object.hasOwn(changes, 'system.supports') ? changes['system.supports'] : system?.supports;
  const changedRank = (id: string, rank: unknown): boolean => id.startsWith('-=')
    ? actor.system.supports?.[id.slice(2)] !== undefined : actor.system.supports?.[id] !== rank;
  const prefix = 'system.supports.';
  const rankChanged = ranks !== undefined && (ranks === null || typeof ranks !== 'object'
    || Object.entries(ranks).some(([id, rank]) => changedRank(id, rank)))
    || Object.entries(changes).some(([path, rank]) => path.startsWith(prefix) && changedRank(path.slice(prefix.length), rank));
  if ((nextPartner !== undefined && nextPartner !== (actor.system.activeSupport || '') || rankChanged
    || changes['system.-=supports'] !== undefined || system?.['-=supports'] !== undefined
    || changes['system.-=activeSupport'] !== undefined || system?.['-=activeSupport'] !== undefined)
    && supportLocked(actor)) {
    return 'Support partners and ranks are locked for this encounter. Choose them before the next map begins.';
  }
  // A rank change is copied to the partner, so the partner's lock applies as well.
  for (const [id, rank] of supportRankChanges(changes)) {
    const partner = game.actors?.get(id);
    if (rank !== actor.system.supports?.[id] && partner && partner.system?.supports?.[actor.id] !== undefined && supportLocked(partner)) {
      return `${partner.name}'s supports are locked for this encounter, so this rank cannot change until the next map.`;
    }
  }
  return null;
}

/** Partner ranks set by an update, from nested or flattened changes; removals are excluded. */
function supportRankChanges(changes: Record<string, any>): [string, unknown][] {
  const entries = new Map<string, unknown>();
  const nested = changes?.system?.supports ?? changes?.['system.supports'];
  if (nested && typeof nested === 'object') for (const [id, rank] of Object.entries(nested)) entries.set(id, rank);
  const prefix = 'system.supports.';
  for (const [path, rank] of Object.entries(changes ?? {})) {
    if (path.startsWith(prefix) && !path.slice(prefix.length).includes('.')) entries.set(path.slice(prefix.length), rank);
  }
  return [...entries].filter(([id]) => !id.startsWith('-='));
}

/** Copy rank changes to partners who already list this character, so both sheets always agree. */
export async function mirrorSupportRanks(actor: Actor, changes: Record<string, any>, ownedOnly = false): Promise<void> {
  if (actor.type !== 'unit' || actor.token) return;
  const updates: Record<string, unknown>[] = [];
  for (const [id] of supportRankChanges(changes)) {
    const rank = actor.system.supports?.[id];
    const partner = game.actors?.get(id);
    if (!isRank(rank) || !partner || partner.type !== 'unit' || partner.id === actor.id || (ownedOnly && !partner.isOwner)) continue;
    const current = partner.system?.supports?.[actor.id];
    if (current === undefined || current === rank) continue;
    updates.push({ _id: partner.id, [`system.supports.${actor.id}`]: rank });
  }
  if (updates.length) await Actor.updateDocuments(updates);
}

function encounterChoices(combat: Combat): SupportChoices {
  const choices = { ...(choicesFor(combat) ?? {}) };
  const participants = Array.from(combat.combatants).flatMap(entry => entry.actor?.type === 'unit' ? [entry.actor] : []);
  for (const actor of participants) {
    choices[actor.id] ??= choiceFor(actor);
    const partner = game.actors?.get(choices[actor.id]!.partnerId);
    if (partner) choices[partner.id] ??= choiceFor(partner);
  }
  for (const actor of participants) {
    const choice = choices[actor.id]!;
    if (!choice.partnerId) continue;
    const partner = choices[choice.partnerId];
    if (choice.partnerId === actor.id || !choice.rank || partner?.partnerId !== actor.id || partner.rank !== choice.rank) {
      throw new Error(`${actor.name}: choose a mutual support with matching ranks, or clear the active support before starting the map.`);
    }
  }
  return choices;
}

/** Save choices on the encounter so removing/readding a unit cannot change its partner. */
export async function lockEncounterSupports(combat: Combat): Promise<void> {
  const choices = encounterChoices(combat);
  if (JSON.stringify(choices) !== JSON.stringify(choicesFor(combat))) {
    await combat.setFlag(SYSTEM_ID, 'supportChoices', choices);
  }
}

/**
 * The partner an actor has nominated for this map, but only if the nomination
 * is mutual and both sides agree on a rank.
 */
export function activeSupportFor(actor: Actor): { partner: Actor; rank: SupportRank } | null {
  const encounter = encounterFor(actor);
  const choices = encounter ? choicesFor(encounter) : null;
  const choice = choices ? choices[actor.id] : choiceFor(actor);
  const partnerId = choice?.partnerId;
  if (!partnerId) return null;

  const partner = game.actors?.get(partnerId);
  if (!partner || partner.id === actor.id) return null;

  // Mutual nomination (rules p.21): A must pick B and B must pick A.
  const partnerChoice = choices ? choices[partner.id] : choiceFor(partner);
  if (partnerChoice?.partnerId !== actor.id) return null;
  const rank = choice?.rank;
  if (!rank || partnerChoice.rank !== rank) return null;

  return { partner, rank };
}

/** The token representing an actor on the current scene, if any. */
function tokenFor(actor: Actor | null): Token | null {
  const document = actor?.getActiveTokens?.(false, true)?.[0];
  return (document?.object as Token | undefined) ?? null;
}

/**
 * Re-evaluate one actor's support bonus against its partner's position.
 * Safe to call repeatedly; the effect layer only writes when something changed.
 */
export async function syncSupportFor(actor: Actor): Promise<void> {
  const support = activeSupportFor(actor);
  if (!support) {
    await syncSupportEffect(actor, null, null, false);
    return;
  }

  const self = tokenFor(actor);
  const other = tokenFor(support.partner);
  // Off-scene partners simply provide nothing rather than erroring.
  const inRange = !!self && !!other && !isCarried(self.document) && !isCarried(other.document)
    && tokenDistance(self, other) <= SUPPORT_RANGE;

  await syncSupportEffect(actor, support.partner, support.rank, inRange);
}

/** Re-evaluate both halves of a pairing after one of them moves. */
export async function syncSupportPair(actor: Actor): Promise<void> {
  const affected = new Set([actor, ...(game.actors?.contents ?? []).filter(other =>
    other.id === actor.system.activeSupport || other.system?.activeSupport === actor.id
    || other.effects?.some(effect => {
      const buff = buffFlags(effect);
      return buff?.kind === BUFF_KINDS.support && buff.key === actor.id;
    }))]);
  const support = activeSupportFor(actor);
  if (support) affected.add(support.partner);
  for (const other of affected) if (other.type === 'unit') await syncSupportFor(other);
}

export function registerSupportAutomation(): void {
  const report = (error: unknown): void => {
    console.error('HoL | Support automation failed:', error);
    ui.notifications.error(error instanceof Error ? error.message : 'Support automation failed.');
  };
  const refresh = async (): Promise<void> => {
    if (!game.users.activeGM?.isSelf) return;
    for (const actor of game.actors) if (actor.type === 'unit') await syncSupportFor(actor);
  };
  Hooks.on('preUpdateCombat', (combat: Combat, changes: Record<string, unknown>) => {
    if (phaseState(combat)) return;
    if (changes.round === 0) changes[`flags.${SYSTEM_ID}.supportChoices`] = null;
    if (typeof changes.round !== 'number' || changes.round <= 0 || started(combat)) return;
    try {
      changes[`flags.${SYSTEM_ID}.supportChoices`] = encounterChoices(combat);
    } catch (error) {
      report(error);
      return false;
    }
  });
  Hooks.on('ready', async () => {
    if (!game.users.activeGM?.isSelf) return;
    try {
      for (const combat of game.combats ?? (game.combat ? [game.combat] : [])) {
        if (started(combat)) await lockEncounterSupports(combat);
      }
    } catch (error) { report(error); }
  });
  Hooks.on('createCombatant', async (entry: Combatant) => {
    if (!game.users.activeGM?.isSelf || !entry.parent || !started(entry.parent)) return;
    try { await lockEncounterSupports(entry.parent); } catch (error) { report(error); }
  });
  for (const hook of ['ready', 'updateCombat', 'deleteCombat']) {
    Hooks.on(hook, async () => { try { await refresh(); } catch (error) { report(error); } });
  }
  Hooks.on('updateToken', async (tokenDocument: TokenDocument, changes: Record<string, unknown>) => {
    if (!game.users.activeGM?.isSelf) return;
    if (!('x' in changes) && !('y' in changes) && !('flags' in changes)
      && !(`flags.heroes-of-lite.rescue` in changes)) return;

    const actor = tokenDocument.actor;
    if (actor?.type !== 'unit') return;
    await syncSupportPair(actor);
  });

  // A nomination or rank change can make a bonus apply without anyone moving.
  Hooks.on('updateActor', async (actor: Actor, changes: Record<string, any>) => {
    if (!game.users.activeGM?.isSelf) return;
    if (actor.type !== 'unit') return;
    const system = changes?.system ?? {};
    if (!('activeSupport' in system) && !('supports' in system) && !('supportLine' in system)
      && !Object.keys(changes).some(key => /^system\.(activeSupport|supports|supportLine)(\.|$)/.test(key))) return;
    await syncSupportPair(actor);
  });

  // Keep both sheets of a support pairing on the same rank.
  Hooks.on('updateActor', (actor: Actor, changes: Record<string, any>, _options: unknown, userId: string) => {
    if (actor.type !== 'unit' || !supportRankChanges(changes).length) return;
    const gm = game.users.activeGM;
    if (gm ? !gm.isSelf : userId !== game.user.id) return;
    void mirrorSupportRanks(actor, changes, !gm).catch(report);
  });
}
