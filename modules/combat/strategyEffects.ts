import { SYSTEM_ID } from '../constants.ts';
import { applyPhaseSkillBuff } from '../effects/buffs.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { skillKey } from './actionSkills.ts';
import { refreshableUnit, refreshUnit } from './actionState.ts';
import { tokenDocumentDistance } from './apply.ts';
import { phaseState, unitPhase } from './phaseState.ts';
import { alliedTypes } from './skillLifecycle.ts';
import { isCarried } from './rescueState.ts';
import type { CombatResult, CombatStrategy } from '../../types/hol.ts';

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function phaseKey(token: TokenDocument): string {
  const combat = game.combat, state = phaseState(combat);
  if (!combat || !state || state.index < 0 || state.blocked || !unitPhase(combat, token)) {
    throw new Error('This Strategy requires a running, configured encounter.');
  }
  return `${combat.id}:${state.round}:${state.types[state.index]}`;
}

function pickpocketOptions(target: Actor): { items: Item[]; gold: number | null } {
  const equipped = target.system.inventory?.equipped;
  const ids = new Set<string>([...(target.system.inventory?.weapons ?? []), ...(target.system.inventory?.items ?? [])]);
  const items = Array.from(ids).flatMap(id => {
    const item = target.items.get(id);
    return item && id !== equipped && (item.type === 'weapon' || item.type === 'consumable') ? [item] : [];
  });
  const price = target.items.get(equipped)?.system.costG;
  return { items, gold: typeof price === 'number' && Number.isSafeInteger(price) && price >= 0 ? Math.floor(price / 2) : null };
}

export function validateStrategyEffects(source: TokenDocument, target: TokenDocument, strategies: CombatStrategy[]): void {
  if (strategies.includes('galeforce')) {
    refreshableUnit(source);
    if (source.actor!.flags?.[SYSTEM_ID]?.galeforce === phaseKey(source)) throw new Error('Galeforce has already been used this phase.');
  }
  if (strategies.includes('fire-emblem')) phaseKey(source);
  if (strategies.includes('pickpocket')) {
    if (source.actor!.uuid === target.actor!.uuid) throw new Error('Pickpocket requires a different actor.');
    if (tokenDocumentDistance(source, target) !== 1) throw new Error('Pickpocket requires an adjacent opponent.');
    const options = pickpocketOptions(target.actor!);
    if (!options.items.length && !(options.gold && options.gold > 0)) throw new Error('The opponent has no unequipped inventory item or priced equipped weapon to Pickpocket.');
  }
}

export async function approveTriangleAttack(source: TokenDocument, target: TokenDocument): Promise<void> {
  const stamp = (): string => JSON.stringify({
    phase: game.combat?.flags?.[SYSTEM_ID], round: game.combat?.round,
    units: Array.from(source.parent?.tokens ?? []).map(token => ({
      id: token.id, x: token.x, y: token.y, width: token.width, height: token.height,
      actor: token.actor?.uuid, system: token.actor?.system, effects: token.actor?.effects, flags: token.flags
    }))
  });
  const snapshot = stamp();
  const approved = await foundry.applications.api.DialogV2.confirm({
    window: { title: 'GM Approval - Triangle Attack' },
    content: `<p>Approve Triangle Attack by <strong>${escape(source.name)}</strong> against <strong>${escape(target.name)}</strong>?</p>
      <p>Confirm two other allies with Triangle Attack are in the required cardinal, equidistant positions within 2 spaces of the target. Geometry is adjudicated by the GM.</p>
      <p>Only the next strike automatically hits and criticals. The user cannot follow up.</p>`
  });
  if (!approved) throw new Error('The GM did not approve Triangle Attack. No action or Charge was spent.');
  if (!game.users.activeGM?.isSelf || snapshot !== stamp()) throw new Error('The battlefield changed during Triangle Attack approval. Review and retry; no resources were spent.');
}

async function pickpocket(source: TokenDocument, target: TokenDocument): Promise<string> {
  const actor = source.actor!, victim = target.actor!;
  const options = pickpocketOptions(victim);
  const snapshot = JSON.stringify({ inventory: victim.system.inventory, money: actor.system.money,
    items: options.items.map(item => item.toObject()), gold: options.gold });
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'GM - Pickpocket Loot' },
    content: `<p>Choose loot for ${escape(source.name)} from ${escape(target.name)}. Charge was paid before combat.</p>
      <select name="loot">${options.gold && options.gold > 0 ? `<option value="gold">${options.gold} Gold (half equipped weapon value)</option>` : ''}
      ${options.items.map(item => `<option value="item:${escape(item.id)}">${escape(item.name)}</option>`).join('')}</select>`,
    ok: { label: 'Award loot', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form!.elements.namedItem('loot') as HTMLSelectElement).value }
  });
  if (choice == null) return 'Pickpocket declined; no loot awarded';
  const current = pickpocketOptions(victim);
  if (!game.users.activeGM?.isSelf || source.actor?.uuid !== actor.uuid || target.actor?.uuid !== victim.uuid
    || isCarried(source) || isCarried(target) || buildUnitProfile(actor, { weaponTags }).currentHP <= 0
    || !Array.from(source.parent?.tokens ?? []).some(token => token.uuid === source.uuid)
    || !Array.from(target.parent?.tokens ?? []).some(token => token.uuid === target.uuid)
    || tokenDocumentDistance(source, target) !== 1
    || snapshot !== JSON.stringify({ inventory: victim.system.inventory, money: actor.system.money,
      items: current.items.map(item => item.toObject()), gold: current.gold })) {
    throw new Error('Pickpocket inventory or range changed. Combat is already resolved; the GM must award loot manually.');
  }
  if (choice === 'gold' && current.gold && current.gold > 0) {
    await actor.update({ 'system.money': Number(actor.system.money) + current.gold });
    return `Pickpocket awarded ${current.gold} Gold`;
  }
  const item = current.items.find(item => choice === `item:${item.id}`);
  if (!item) throw new Error('Choose a valid Pickpocket item.');
  const data = item.toObject();
  delete data._id;
  const created = (await actor.createEmbeddedDocuments('Item', [data]))[0];
  if (!created) throw new Error('Could not transfer the Pickpocket item.');
  const category = item.type === 'weapon' ? 'weapons' : 'items';
  await actor.update({ [`system.inventory.${category}`]: [...actor.system.inventory[category], created.id] });
  await victim.update({ [`system.inventory.${category}`]: victim.system.inventory[category].filter((id: string) => id !== item.id) });
  await victim.deleteEmbeddedDocuments('Item', [item.id]);
  return `Pickpocket obtained ${item.name}`;
}

export async function applyStrategyEffects(source: TokenDocument, target: TokenDocument, strategies: CombatStrategy[], result: CombatResult): Promise<void> {
  const actor = source.actor!;
  if (result.hp.attacker <= 0) return;
  const notes: string[] = [];
  if (strategies.includes('galeforce') && result.log.some(entry => entry.side === 'attacker' && !entry.combatEnded)) {
    await actor.setFlag(SYSTEM_ID, 'galeforce', phaseKey(source));
    await refreshUnit(source, true);
    notes.push('Galeforce refreshed Movement and Actions');
  }
  if (strategies.includes('fire-emblem')) {
    const combat = game.combat!, owner = unitPhase(combat, source)!.slice(6);
    const skill = actor.items.find(item => item.type === 'skill' && actor.system.skills.includes(item.id) && skillKey(item) === 'fire-emblem')!;
    const seen = new Set<string>();
    for (const token of source.parent!.tokens) {
      const ally = token.actor, phase = unitPhase(combat, token);
      if (!ally || ally.type !== 'unit' || seen.has(ally.uuid) || isCarried(token)
        || !phase || !alliedTypes(owner, phase.slice(6)) || buildUnitProfile(ally, { weaponTags }).currentHP <= 0) continue;
      seen.add(ally.uuid);
      await applyPhaseSkillBuff(ally, actor, skill, { atk: 2, spd: 2, dex: 2, def: 2, res: 2, luck: 2 }, combat.id, owner);
    }
    notes.push(`Fire Emblem granted +2 Atk/Spd/Dex/Def/Res/Luck to the user and ${Math.max(0, seen.size - 1)} allies until the user's next phase`);
  }
  if (strategies.includes('pickpocket')) notes.push(await pickpocket(source, target));
  if (notes.length) await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ token: source }),
    content: `<p>${escape(source.name)}: ${escape(notes.join('; '))}.</p>`,
    ...(source.hidden || target.hidden ? { whisper: [game.users.activeGM!.id] } : {})
  });
}
