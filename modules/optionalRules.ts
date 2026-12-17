import { SYSTEM_ID } from './constants.ts';
import { escapeHTML } from './creation.ts';
import { phaseRound, phaseState } from './combat/phaseState.ts';
import { availableWholeAction } from './combat/actionState.ts';
import { tokenDocumentDistance } from './combat/apply.ts';
import { applyStatus, cureStatuses, activeStatusKeys, clearStatusesOnKO } from './effects/statuses.ts';
import { deferredKOClock } from './personalSkills.ts';
import { weaponProficiencies } from './skills.ts';
import { withTurnLock } from './combat/turnLock.ts';
import { alliedTypes } from './combat/skillLifecycle.ts';
import { isCarried } from './combat/rescueState.ts';
import { diceSound, readRollParts, rollBreakdownHTML } from './diceDisplay.ts';

export interface KnockoutState {
  encounter: string;
  round: number;
  phase: string;
  removed: '' | 'map' | 'permanent';
}
interface DivineState { session: number; recharged: number; used: number[] }

export function registerOptionalSettings(): void {
  game.settings.register(SYSTEM_ID, 'divineDice', {
    name: 'Divine Dice', hint: 'Enable the shared Divine 1, 10 and 20. The active GM reviews system rolls before results are applied.',
    scope: 'world', config: true, type: Boolean, default: false,
    onChange: () => Hooks.callAll('holOptionalRulesChanged')
  });
  game.settings.register(SYSTEM_ID, 'divineRecharge', {
    name: 'Divine Dice recharge (sessions)', scope: 'world', config: true, type: Number, default: 3
  });
  game.settings.register(SYSTEM_ID, 'divineState', {
    name: 'Party Divine Dice', scope: 'world', config: false, type: Object,
    default: { session: 1, recharged: 1, used: [] }
  });
  game.settings.register(SYSTEM_ID, 'classicMode', {
    name: 'Classic Mode', hint: 'A KO expires one full round later; a KO while Injured removes the unit immediately.',
    scope: 'world', config: true, type: Boolean, default: false,
    onChange: () => Hooks.callAll('holOptionalRulesChanged')
  });
  game.settings.register(SYSTEM_ID, 'classicMapOnly', {
    name: 'Classic Mode: remove for this map only', scope: 'world', config: true, type: Boolean, default: false,
    onChange: () => Hooks.callAll('holOptionalRulesChanged')
  });
}

export function knockoutState(actor: Actor): KnockoutState | null {
  const value = actor.flags?.[SYSTEM_ID]?.['knockout'];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw new Error('Invalid KO state. The GM must correct this unit.');
  const state = value as Partial<KnockoutState>;
  if (typeof state.encounter !== 'string' || typeof state.phase !== 'string' || !Number.isInteger(state.round)
    || Number(state.round) < 0 || !['', 'map', 'permanent'].includes(state.removed ?? 'invalid')) {
    throw new Error('Invalid KO state. The GM must correct this unit.');
  }
  return state as KnockoutState;
}

/** Called before HP is changed, while Injured is still present. */
export function knockoutUpdate(actor: Actor, hp: number): KnockoutState | null {
  if (!game.settings.get(SYSTEM_ID, 'classicMode') || actor.system.resources.hp.value <= 0 || hp > 0) return null;
  return knockoutAtZero(actor);
}

export function knockoutAtZero(actor: Actor): KnockoutState | null {
  if (!game.settings.get(SYSTEM_ID, 'classicMode')) return null;
  const combat = game.combat;
  const state = phaseState(combat);
  return {
    encounter: combat?.id ?? '', round: phaseRound(combat),
    phase: state && state.index >= 0 ? state.types[state.index]! : combat?.combatant?.id ?? '',
    removed: activeStatusKeys(actor).has('injured')
      ? game.settings.get(SYSTEM_ID, 'classicMapOnly') ? 'map' : 'permanent' : ''
  };
}

/** End For a Cause at the start of the unit's next configured turn. */
export async function expireDeferredKO(actor: Actor, combat: Combat, phase: string, round: number): Promise<boolean> {
  const clock = deferredKOClock(actor);
  if (!clock || clock.encounterId !== combat.id || clock.phase !== phase || clock.round > round) return false;
  const atZero = Number(actor.system.resources.hp.value) <= 0;
  const knockout = atZero ? knockoutAtZero(actor) : null;
  await actor.update({ [`flags.${SYSTEM_ID}.deferredKO`]: null,
    ...(knockout ? { [`flags.${SYSTEM_ID}.knockout`]: knockout } : {}) });
  if (atZero) await clearStatusesOnKO(actor);
  return atZero;
}

async function reportRemoval(actor: Actor, state: KnockoutState, hidden = false): Promise<void> {
  await ChatMessage.create({
    content: `<p><strong>${escapeHTML(actor.name)}</strong> is ${state.removed === 'map' ? 'removed for the remainder of this map' : 'permanently removed from the party'} (Classic Mode).</p>`,
    ...(hidden ? { whisper: [game.users.activeGM!.id] } : {})
  });
}

export async function expireKnockouts(combat: Combat, phase: string, round: number): Promise<void> {
  if (!game.settings.get(SYSTEM_ID, 'classicMode')) return;
  const seen = new Set<string>();
  for (const entry of combat.combatants) {
    const actor = entry.actor;
    if (!actor || seen.has(actor.uuid)) continue;
    seen.add(actor.uuid);
    const state = knockoutState(actor);
    if (!state || state.removed || state.encounter !== combat.id || actor.system.resources.hp.value > 0
      || state.phase !== phase || state.round >= round) continue;
    const next: KnockoutState = { ...state, removed: game.settings.get(SYSTEM_ID, 'classicMapOnly') ? 'map' : 'permanent' };
    await actor.setFlag(SYSTEM_ID, 'knockout', next);
    await reportRemoval(actor, next, !!entry.hidden || !!entry.token?.hidden);
  }
}

const stabilizing = new WeakSet<Actor>();
export function isStabilizing(actor: Actor): boolean { return stabilizing.has(actor); }

export async function stabilizeUnits(helpers: Token[], target: Token, requester: GameUser): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve stabilization.');
  const actor = target.actor;
  if (!actor || actor.type !== 'unit' || actor.system.resources.hp.value !== 0 || knockoutState(actor)?.removed || isCarried(target.document)) {
    throw new Error('Target a knocked-out unit that has not been removed from the party.');
  }
  if (!helpers.length || new Set(helpers.map(token => token.actor?.uuid)).size !== helpers.length) throw new Error('Choose distinct stabilizing units.');
  let strength = 0;
  for (const helper of helpers) {
    if (!helper.actor?.testUserPermission(requester, 'OWNER') || helper.actor.system.resources.hp.value <= 0) throw new Error('You must control each conscious stabilizing unit.');
    if (tokenDocumentDistance(helper.document, target.document) !== 1) throw new Error('Each stabilizing unit must be adjacent.');
    const phase = phaseState(game.combat);
    if (phase) {
      const sourceEntry = game.combat!.combatants.find(entry => entry.token?.uuid === helper.document.uuid);
      const targetEntry = game.combat!.combatants.find(entry => entry.token?.uuid === target.document.uuid);
      if (!sourceEntry || !targetEntry || !alliedTypes(phase.assignments[sourceEntry.id] ?? '', phase.assignments[targetEntry.id] ?? '')) throw new Error('Only allied units may stabilize each other.');
    } else if (helper.document.disposition !== target.document.disposition) throw new Error('Only allied units may stabilize each other.');
    // Helpers act together, but must be in the current phase and still have their full action.
    availableWholeAction(helper, true, false);
    const combatant = game.combat!.combatants.find(entry => entry.token?.uuid === helper.document.uuid)!;
    const half = combatant.flags?.[SYSTEM_ID]?.['halfActions'] as { round?: number; type?: string; count?: number } | undefined;
    if (half?.round === phase!.round && half.type === phase!.types[phase!.index] && half.count) throw new Error('Each helper must have its whole action unspent.');
    const known = (helper.actor.system.skills ?? []).map((id: string) => helper.actor!.items.get(id)).filter(Boolean);
    strength += weaponProficiencies(helper.actor.system, known).has('staff') ? 2 : 1;
  }
  if (strength > 4) throw new Error('At most four units of stabilization strength may contribute (staff users count as two).');
  for (const helper of helpers) {
    const entry = availableWholeAction(helper, true, false)!;
    const state = phaseState(game.combat)!;
    await entry.setFlag(SYSTEM_ID, 'wholeAction', { round: state.round, type: state.types[state.index] });
  }
  stabilizing.add(actor);
  try { await actor.update({ 'system.resources.hp.value': 1, [`flags.${SYSTEM_ID}.knockout`]: null }); }
  finally { stabilizing.delete(actor); }
  if (strength < 4) {
    const phase = phaseState(game.combat)!;
    await applyStatus(actor, 'injured', { turns: 4 - strength, phaseOwner: `phase:${phase.types[phase.index]}` });
  }
  await ChatMessage.create({
    content: `<p><strong>${escapeHTML(actor.name)}</strong> is stabilized at 1 HP${strength < 4 ? `; Injured for ${4 - strength} turn(s)` : ' without Injured'}.</p>`,
    ...(target.document.hidden ? { whisper: [game.users.activeGM!.id] } : {})
  });
}

export async function requestStabilize(source: Token, target: Token | null): Promise<void> {
  if (!source.actor?.isOwner || !target) throw new Error('Select your unit and target an adjacent knocked-out ally.');
  const gm = game.users.activeGM;
  if (!gm || !source.document.parent) throw new Error('An active GM and scene are required.');
  // The selected unit always contributes; other controlled adjacent allies may join.
  const candidates = (canvas?.tokens?.controlled ?? []).filter(token => token.id !== source.id
    && token.actor?.isOwner && token.actor.system.resources.hp.value > 0
    && tokenDocumentDistance(token.document, target.document) === 1);
  const selected = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Stabilize Ally' },
    content: `<p>${escapeHTML(source.name)} contributes one whole action. Staff-proficient units count as two; maximum strength 4. Selected additional helpers also spend their whole actions.</p>`
      + candidates.map((token, index) => `<label><input type="checkbox" name="helper" value="${index}">${escapeHTML(token.name)}</label>`).join(''),
    ok: { label: 'Stabilize', callback: (_event: Event, button: HTMLButtonElement) =>
      new FormData(button.form!).getAll('helper').map(value => Number(value)) }
  });
  if (!Array.isArray(selected)) return;
  const ids = [source.id, ...selected.map(index => {
    const token = candidates[index];
    if (!token) throw new Error('Invalid helper selection.');
    return token.id;
  })];
  if (gm.isSelf) {
    const tokens = [source, ...candidates.filter(token => ids.includes(token.id))];
    await withTurnLock(() => stabilizeUnits(tokens, target, game.user));
  } else {
    await ChatMessage.create({
      content: '<p>Stabilization requested; awaiting the GM.</p>', whisper: [gm.id, game.user.id],
      flags: { [SYSTEM_ID]: { stabilizeRequest: { sceneId: source.document.parent.id, helpers: ids, target: target.id } } }
    });
  }
}

export function divineState(): DivineState {
  const state = game.settings.get(SYSTEM_ID, 'divineState') as DivineState;
  if (!state || !Array.isArray(state.used) || state.used.some(value => ![1, 10, 20].includes(value))
    || new Set(state.used).size !== state.used.length || !Number.isInteger(state.session) || state.session < 1
    || !Number.isInteger(state.recharged) || state.recharged < 1 || state.recharged > state.session) {
    throw new Error('Invalid party Divine Dice state. The GM must correct the system setting.');
  }
  return state;
}

export async function manageDivineDice(): Promise<void> {
  if (!game.settings.get(SYSTEM_ID, 'divineDice')) throw new Error('The GM has not enabled Divine Dice.');
  const state = divineState();
  const available = [1, 10, 20].filter(value => !state.used.includes(value));
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Party Divine Dice' },
    content: `<p>Session ${state.session}. Shared available dice: ${available.join(', ') || 'none'}.</p><p>The active GM offers replacements after system accuracy rolls, before applying results. Tell the GM which roll the party wants to replace. For other rolls use /hol divine-roll &lt;formula&gt;.</p>`
      + (game.user.isGM ? '<label><input type="checkbox" name="session"> Advance session (recharge automatically when due)</label><label><input type="checkbox" name="recharge"> Recharge now (GM override)</label>' : ''),
    ok: { label: game.user.isGM ? 'Save' : 'Close', callback: (_event: Event, button: HTMLButtonElement) =>
      ({ session: new FormData(button.form!).has('session'), recharge: new FormData(button.form!).has('recharge') }) }
  });
  if (!game.user.isGM || !result || typeof result !== 'object') return;
  const choices = result as { session: boolean; recharge: boolean };
  await withTurnLock(async () => {
    const next = { ...divineState(), used: [...divineState().used] };
    if (choices.session) next.session++;
    const cooldown = Number(game.settings.get(SYSTEM_ID, 'divineRecharge'));
    if (!Number.isInteger(cooldown) || cooldown < 1) throw new Error('Divine Dice recharge must be at least one session.');
    if (choices.recharge || next.session - next.recharged >= cooldown) { next.used = []; next.recharged = next.session; }
    await game.settings.set(SYSTEM_ID, 'divineState', next);
  });
}

/** Review only dice actually consumed by the resolved exchange, never future KO-skipped rolls. */
export async function reviewDivineDice(
  values: number[], labels: string[], title: string, hidden = false
): Promise<number[] | null> {
  if (!game.settings.get(SYSTEM_ID, 'divineDice')) return null;
  if (!game.users.activeGM?.isSelf) throw new Error('The active GM must resolve Divine Dice replacements.');
  const state = divineState();
  const available = [1, 10, 20].filter(value => !state.used.includes(value));
  if (!available.length || !values.length) return null;
  const choices = values.map((value, index) => `<option value="${index}">${escapeHTML(labels[index] ?? `Die ${index + 1}`)}: ${value}</option>`).join('');
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: `Divine Dice - ${title}` },
    content: '<p>Optional: replace a rolled die with a shared party Divine Die. Confirm the party’s choice before continuing. Modifiers are unchanged. Leave “Keep roll” to spend nothing.</p>'
      + `<label>Roll<select name="index">${choices}</select></label><label>Replacement<select name="value"><option value="">Keep roll</option>${available.map(value => `<option value="${value}">Divine ${value}</option>`).join('')}</select></label>`,
    ok: { label: 'Continue', callback: (_event: Event, button: HTMLButtonElement) =>
      ({ index: Number(new FormData(button.form!).get('index')), value: Number(new FormData(button.form!).get('value')) }) },
    rejectClose: false
  });
  if (!result || typeof result !== 'object') return null;
  const { index, value } = result as { index: number; value: number };
  if (!value) return null;
  if (!available.includes(value) || !Number.isInteger(index) || index < 0 || index >= values.length) throw new Error('Invalid Divine Dice selection.');
  const latest = divineState();
  if (latest.used.includes(value)) throw new Error('That party Divine Die has already been spent.');
  await game.settings.set(SYSTEM_ID, 'divineState', { ...latest, used: [...latest.used, value] });
  await ChatMessage.create({ content: `<p>The party spends <strong>Divine ${value}</strong>: ${escapeHTML(labels[index])} changes from ${values[index]} to ${value}.</p>`,
    ...(hidden ? { whisper: [game.users.activeGM!.id] } : {}) });
  const next = [...values];
  next[index] = value;
  return next;
}

export async function divineRoll(formula: string): Promise<void> {
  if (!formula.trim() || formula.length > 200) throw new Error('Enter a dice formula of at most 200 characters.');
  if (!/^\s*(?:\d*d\d+|\d+)(?:\s*\+\s*(?:\d*d\d+|\d+)|\s*-\s*\d+)*\s*$/i.test(formula)) {
    throw new Error('Divine roll supports additive dice plus numeric modifiers, such as 1d20+3 or 2d6+1. Use the normal roller and GM adjudication for other formulas.');
  }
  if (!game.users.activeGM) throw new Error('An active GM is required for Divine Dice.');
  if (!game.users.activeGM.isSelf) {
    await ChatMessage.create({
      content: `<p>Divine Dice roll requested: ${escapeHTML(formula)}. Awaiting the GM.</p>`,
      whisper: [game.users.activeGM.id, game.user.id], flags: { [SYSTEM_ID]: { divineRollRequest: formula } }
    });
    return;
  }
  await withTurnLock(async () => {
    const roll = await new Roll(formula).evaluate();
    const dice = roll.dice.flatMap(term => (term.results ?? []).filter(result => result.active !== false).map(result => result.result));
    const changed = await reviewDivineDice(dice, dice.map((_, index) => `Die ${index + 1}`), formula);
    const parts = readRollParts(roll);
    const original = rollBreakdownHTML({ ...parts, total: Number(roll.total) });
    const adjusted = changed ? rollBreakdownHTML({ ...parts, dice: changed, kept: undefined,
      total: roll.total + changed.reduce((sum, value, index) => sum + value - dice[index]!, 0) }) : '';
    await ChatMessage.create({
      speaker: ChatMessage.getSpeaker(),
      flavor: `Divine Dice roll: ${formula}`,
      content: `<div class="heroes-of-lite hol-chat-roll"><p><strong>Divine Dice</strong> &middot; ${escapeHTML(formula)}</p>`
        + (changed ? `<p>Adjusted: ${adjusted}</p><p class="hol-roll-original">Original: ${original}</p>`
          : `<p>${original}</p><p class="hol-roll-original">Original roll kept.</p>`) + '</div>',
      rolls: [roll], sound: diceSound()
    });
  });
}

export function registerOptionalAutomation(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const formula = message.flags?.[SYSTEM_ID]?.['divineRollRequest'];
    if (typeof formula === 'string' && game.users.get(userId)) {
      void divineRoll(formula).then(() => message.delete()).catch(async error => {
        console.error('HoL | Divine Dice roll failed:', error);
        await message.update({ content: `<p>Divine Dice roll failed: ${escapeHTML(error instanceof Error ? error.message : 'Unexpected error')}.</p>` });
      });
      return;
    }
    const request = message.flags?.[SYSTEM_ID]?.['stabilizeRequest'];
    if (!request || typeof request !== 'object') return;
    const data = request as Record<string, unknown>;
    void withTurnLock(async () => {
      const user = game.users.get(userId);
      if (!user || typeof data.sceneId !== 'string' || canvas?.scene?.id !== data.sceneId
        || !Array.isArray(data.helpers) || data.helpers.length < 1 || data.helpers.length > 4
        || !data.helpers.every(id => typeof id === 'string') || typeof data.target !== 'string') throw new Error('Invalid stabilization request or scene.');
      const helpers = data.helpers.map(id => canvas!.tokens!.placeables.find(token => token.id === id));
      const target = canvas?.tokens?.placeables.find(token => token.id === data.target);
      if (!target || helpers.some(token => !token)) throw new Error('A stabilizing token is no longer available.');
      await stabilizeUnits(helpers.filter((token): token is Token => !!token), target, user);
      await message.delete();
    }).catch(async error => {
      console.error('HoL | Stabilization failed:', error);
      await message.update({ content: `<p>Stabilization failed: ${escapeHTML(error instanceof Error ? error.message : 'Unexpected error')}. Check units before retrying.</p>` });
    });
  });
  Hooks.on('updateActor', (actor: Actor, changes: Record<string, unknown>) => {
    if (!game.users.activeGM?.isSelf) return;
    const state = knockoutState(actor);
    if (!state?.removed || (!Object.hasOwn(changes, `flags.${SYSTEM_ID}.knockout`)
      && !foundry.utils.getProperty(changes, `flags.${SYSTEM_ID}.knockout`))) return;
    if (!Object.hasOwn(changes, 'system.resources.hp.value') && foundry.utils.getProperty(changes, 'system.resources.hp.value') === undefined) return;
    void reportRemoval(actor, state, !!actor.token?.hidden).catch(error => {
      console.error('HoL | Could not announce Classic Mode removal:', error);
      ui.notifications.error('Could not announce Classic Mode removal.');
    });
  });
  Hooks.on('combatTurnChange', (combat: Combat, _previous: unknown, current: { combatantId: string }) => {
    if (!game.users.activeGM?.isSelf || phaseState(combat)) return;
    void withTurnLock(() => expireKnockouts(combat, current.combatantId, combat.round)).catch(error => {
      console.error('HoL | Classic Mode deadline failed:', error);
      ui.notifications.error('Classic Mode deadline failed. Check KO state before continuing.');
    });
  });
  Hooks.on('deleteCombat', (combat: Combat) => {
    if (!game.users.activeGM?.isSelf) return;
    void withTurnLock(async () => {
      const seen = new Set<string>();
      for (const entry of combat.combatants) {
        const actor = entry.actor;
        if (!actor || seen.has(actor.uuid)) continue;
        seen.add(actor.uuid);
        const state = knockoutState(actor);
        if (state?.removed === 'permanent') continue;
        await cureStatuses(actor, { includeUnhealable: true });
        stabilizing.add(actor);
        try {
          await actor.update({ 'system.resources.hp.value': actor.system.totals?.hp ?? actor.system.stats.hp,
            [`flags.${SYSTEM_ID}.knockout`]: null });
        } finally { stabilizing.delete(actor); }
      }
    }).catch(error => {
      console.error('HoL | Post-battle recovery failed:', error);
      ui.notifications.error('Post-battle recovery failed. Check unit HP and KO state.');
    });
  });
}
