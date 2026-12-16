import { SYSTEM_ID } from './constants.ts';
import { escapeHTML } from './creation.ts';
import { bonusChanges, buffFlags } from './effects/buffs.ts';
import { withTurnLock } from './combat/turnLock.ts';
import { buildUnitProfile, STAT_LABELS } from './rules.ts';
import type { StatKey } from '../types/hol.ts';

const STAT_KEYS = Object.keys(STAT_LABELS) as StatKey[];

async function removeBlessings(actor: Actor, effects: ActiveEffect[]): Promise<void> {
  if (!effects.length) return;
  const changesHP = effects.some(effect => !effect.disabled && effect.changes.some(change => change.key === 'system.temp.hp'));
  await actor.deleteEmbeddedDocuments('ActiveEffect', effects.map(effect => effect.id));
  if (changesHP) {
    const maximum = buildUnitProfile(actor).totals.hp;
    if (actor.system.resources.hp.value > maximum) await actor.update({ 'system.resources.hp.value': maximum });
  }
}

export async function grantTempleBlessing(actor: Actor, bonuses: Partial<Record<StatKey, number>>): Promise<void> {
  await withTurnLock(async () => {
    if (!game.user.isGM || !game.users.activeGM?.isSelf) throw new Error('Only the active GM may grant temple blessings.');
    if (actor.type !== 'unit' || actor.token) throw new Error('Choose a world character for the temple blessing.');
    const entries = Object.entries(bonuses);
    if (entries.length < 1 || entries.length > 2 || entries.some(([key, value]) =>
      !STAT_KEYS.includes(key as StatKey) || !Number.isInteger(value) || Number(value) < 1 || Number(value) > 3)) {
      throw new Error('Choose one or two different stats, each with a bonus from 1 to 3.');
    }
    const existing = actor.effects.filter(effect => buffFlags(effect)?.kind === 'temple');
    const changes = bonusChanges(bonuses, { statPath: 'system.temp' });
    await actor.createEmbeddedDocuments('ActiveEffect', [{
      name: 'Temple Blessing', img: 'icons/svg/holy.svg', origin: actor.uuid, disabled: true, changes,
      flags: { [SYSTEM_ID]: { buff: { kind: 'temple', key: 'temple' } } }
    }]);
    await removeBlessings(actor, existing);
  });
}

/** Activate pending blessings when this character's next encounter starts. */
export async function startTempleBlessings(combat: Combat): Promise<void> {
  const actors = new Map<string, Actor>();
  for (const entry of combat.combatants) {
    const actor = entry.actor;
    if (!actor || actor.type !== 'unit') continue;
    actors.set(actor.uuid, actor);
    const worldActor = entry.token?.actorId ? game.actors?.get(entry.token.actorId) : undefined;
    if (worldActor?.type === 'unit') actors.set(worldActor.uuid, worldActor);
  }
  const pendingActors = [...actors.values()].filter(actor => actor.effects.some(effect => {
    const buff = buffFlags(effect);
    return buff?.kind === 'temple' && !buff.encounterId;
  }));
  if (pendingActors.length) {
    const previous = combat.getFlag(SYSTEM_ID, 'templeActors');
    const uuids = Array.isArray(previous) ? previous.filter((id): id is string => typeof id === 'string') : [];
    await combat.setFlag(SYSTEM_ID, 'templeActors', [...new Set([...uuids, ...pendingActors.map(actor => actor.uuid)])]);
  }
  for (const actor of pendingActors) {
    const pending = actor.effects.filter(effect => {
      const buff = buffFlags(effect);
      return buff?.kind === 'temple' && !buff.encounterId;
    });
    if (pending.length) await actor.updateEmbeddedDocuments('ActiveEffect', pending.map(effect => ({
      _id: effect.id, disabled: false, [`flags.${SYSTEM_ID}.buff.encounterId`]: combat.id
    })));
  }
}

/** Clear only blessings bound to this encounter, even if a unit was removed from it. */
export async function clearTempleBlessings(combat: Combat): Promise<void> {
  const actors = new Map<string, Actor>();
  for (const actor of game.actors) if (actor.type === 'unit') actors.set(actor.uuid, actor);
  for (const entry of combat.combatants) if (entry.actor?.type === 'unit') actors.set(entry.actor.uuid, entry.actor);
  const tracked = combat.getFlag(SYSTEM_ID, 'templeActors');
  if (Array.isArray(tracked)) for (const uuid of tracked) {
    if (typeof uuid !== 'string' || actors.has(uuid)) continue;
    const actor = await fromUuid(uuid);
    if (actor instanceof Actor && actor.type === 'unit') actors.set(actor.uuid, actor);
  }
  for (const actor of actors.values()) {
    const effects = actor.effects.filter(effect => {
      const buff = buffFlags(effect);
      return buff?.kind === 'temple' && buff.encounterId === combat.id;
    });
    await removeBlessings(actor, effects);
  }
}

export async function openTemple(actor: Actor): Promise<void> {
  if (!game.user.isGM || !game.users.activeGM?.isSelf) throw new Error('Only the active GM may grant temple blessings.');
  if (actor.type !== 'unit' || actor.token) throw new Error('Choose a world character for the temple blessing.');
  const options = STAT_KEYS.map(key => `<option value="${key}">${escapeHTML(STAT_LABELS[key])}</option>`).join('');
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: `Temple - ${actor.name}` },
    content: `<p>Grant 1-3 points in one or two different stats for this character's next encounter.</p>
      <label>First stat <select name="stat1">${options}</select></label>
      <label>Bonus <input name="amount1" type="number" min="1" max="3" value="1"></label>
      <label>Second stat <select name="stat2"><option value="">None</option>${options}</select></label>
      <label>Bonus <input name="amount2" type="number" min="1" max="3" value="1"></label>`,
    ok: { label: 'Grant Blessing', callback: (_event: Event, button: HTMLButtonElement) => {
      if (!button.form) throw new Error('The temple form is unavailable.');
      const data = new FormData(button.form);
      return { stat1: String(data.get('stat1') ?? ''), stat2: String(data.get('stat2') ?? ''),
        amount1: Number(data.get('amount1')), amount2: Number(data.get('amount2')) };
    } }
  }) as { stat1: string; stat2: string; amount1: number; amount2: number } | null;
  if (!result) return;
  if (result.stat1 === result.stat2) throw new Error('Choose two different stats.');
  const bonuses = { [result.stat1]: result.amount1, ...(result.stat2 ? { [result.stat2]: result.amount2 } : {}) };
  if (actor.effects.some(effect => buffFlags(effect)?.kind === 'temple')) {
    const replace = await foundry.applications.api.DialogV2.confirm({
      window: { title: 'Replace Temple Blessing?' },
      content: '<p>This character already has a temple blessing. Replace it?</p>'
    });
    if (!replace) return;
  }
  await grantTempleBlessing(actor, bonuses);
  ui.notifications.info(`Temple blessing granted to ${actor.name} for the next encounter.`);
}
