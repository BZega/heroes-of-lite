import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { buildForecast } from './engine.ts';
import { boardCombatContext, boardSkillSnapshot } from './boardSkills.ts';
import { isCarried } from './rescueState.ts';
import { occupiedCells, targetedDistance, bossCombatContext, escapeBossText } from './bosses.ts';
import type { UnitProfile } from '../../types/hol.ts';

export function berserkTargets(token: Token, profile = buildUnitProfile(token.actor!, { weaponTags })): { token: Token; cell: string }[] {
  if (!profile.status.indiscriminate) return [];
  const targets: { token: Token; cell: string }[] = [];
  for (const other of canvas?.tokens?.placeables ?? []) {
    if (other.id === token.id || other.actor?.type !== 'unit' || other.actor.uuid === token.actor!.uuid
      || other.document.parent?.id !== token.document.parent?.id || isCarried(other.document)) continue;
    const defender = buildUnitProfile(other.actor, { weaponTags });
    for (const cell of occupiedCells(other.document)) {
      const forecast = buildForecast({ attacker: profile, defender,
        distance: targetedDistance(token.document, other.document, cell), context: {
          ...boardCombatContext(token.document, other.document), ...bossCombatContext(token.document, other.document, cell)
        } });
      if (forecast.attacker.canAct) targets.push({ token: other, cell });
    }
  }
  return targets;
}

export function assertBerserkOtherAction(token: Token): void {
  if (berserkTargets(token).length) throw new Error('Berserk requires an attack while a legal target is in range. The GM chooses the target, regardless of affiliation.');
}

export async function chooseBerserkTarget(token: Token, profile?: UnitProfile): Promise<{ token: Token; cell: string } | null> {
  const attack = profile ?? buildUnitProfile(token.actor!, { weaponTags });
  if (!attack.status.indiscriminate) return null;
  const targets = berserkTargets(token, attack);
  if (!targets.length) throw new Error('There is no legal in-range Berserk target.');
  const snapshot = boardSkillSnapshot(token.document);
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Berserk: GM Target Choice' },
    content: `<p>Berserk must attack an in-range unit, friend or foe. Choose its target.</p><select name="target">${
      targets.map(({ token: target, cell }, index) => `<option value="${index}">${escapeBossText(target.name)} - ${cell}</option>`).join('')}</select>`,
    ok: { label: 'Choose target', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form!.elements.namedItem('target') as HTMLSelectElement).value }
  });
  if (choice == null) throw new Error('Berserk attack cancelled; a legal target must be chosen before using another action.');
  if (!game.users.activeGM?.isSelf || boardSkillSnapshot(token.document) !== snapshot) throw new Error('The battlefield changed during Berserk target selection.');
  const selected = targets[Number(choice)];
  if (!selected || !berserkTargets(token, attack).some(entry => entry.token.id === selected.token.id && entry.cell === selected.cell)) {
    throw new Error('That Berserk target is no longer legal.');
  }
  return selected;
}
