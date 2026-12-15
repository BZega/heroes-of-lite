import { SYSTEM_ID } from './constants.ts';
import type { StatKey } from '../types/hol.ts';

export const PERFORM_STATS = ['atk', 'spd', 'dex', 'def', 'res', 'luck'] as const;
export type PerformStat = typeof PERFORM_STATS[number];

export function readPerformStats(value: unknown): PerformStat[] {
  if (!Array.isArray(value) || value.length !== 4 || new Set(value).size !== 4
    || !value.every(key => PERFORM_STATS.some(stat => stat === key))) {
    throw new Error('Perform requires four different non-HP combat stats.');
  }
  return value;
}

export function performPenalties(actor: Actor): Partial<Record<StatKey, number>> {
  const assigned = (actor.system?.skills ?? []).some((id: string | null) => {
    const skill = id && actor.items.get(id);
    return skill && String(skill.flags?.[SYSTEM_ID]?.skillKey ?? skill.flags?.[SYSTEM_ID]?.sourceId
      ?? skill.name.toLowerCase().replace(/\s+/g, '-')).replace(/^skill\./, '') === 'perform';
  });
  if (!assigned) return {};
  const choices = actor.flags?.[SYSTEM_ID]?.performStats;
  return { hp: -3, ...Object.fromEntries((choices == null ? [] : readPerformStats(choices)).map(key => [key, -2])) };
}

export function assertPerformConfigured(actor: Actor): void {
  if ('hp' in performPenalties(actor) && actor.flags?.[SYSTEM_ID]?.performStats == null) {
    throw new Error(`${actor.name}: configure Perform's four stat drawbacks using Perform in Skills, or remove and reassign it.`);
  }
}

export async function choosePerformStats(current?: unknown): Promise<PerformStat[] | null> {
  const selected = current === undefined ? PERFORM_STATS.slice(0, 4) : readPerformStats(current);
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Perform - Stat Drawbacks' },
    content: '<p>While Perform is assigned, maximum HP decreases by 3 and four different combat stats decrease by 2. Base point allocations are unchanged. Removing Perform removes these penalties.</p>'
      + selected.map((value, index) => `<label>Combat stat ${index + 1}<select name="stat${index}">`
        + PERFORM_STATS.map(key => `<option value="${key}" ${key === value ? 'selected' : ''}>${key.toUpperCase()}</option>`).join('')
        + '</select></label>').join(''),
    ok: { label: 'Confirm drawbacks', callback: (_event: Event, button: HTMLButtonElement) =>
      readPerformStats(Array.from({ length: 4 }, (_, index) =>
        (button.form!.elements.namedItem(`stat${index}`) as HTMLSelectElement).value)) }
  });
  return choice == null ? null : readPerformStats(choice);
}
