/**
 * One chat presentation for every roll: each die face, then "+ modifier = total",
 * optionally against a target. Kept dice are highlighted; dropped ones are dimmed.
 */

export interface RollBreakdown {
  /** Every die rolled, in order. */
  dice: number[];
  /** The die value that counts; defaults to the first die. */
  kept?: number | undefined;
  modifier?: number;
  total: number;
  /** e.g. "Avoid 12" or "DC 9". */
  target?: string;
  /** e.g. "Advantage". */
  note?: string;
  faces?: number;
}

const escape = (value: string): string => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function rollBreakdownHTML({ dice, kept, modifier = 0, total, target, note, faces = 20 }: RollBreakdown): string {
  // Without a single kept die (e.g. 2d6), every die counts toward the total.
  const keptIndex = kept === undefined ? -1 : dice.indexOf(kept);
  const shape = faces === 20 ? 'd20' : 'dx';
  const faceHTML = dice.map((value, index) => {
    const dropped = keptIndex >= 0 && dice.length > 1 && index !== keptIndex;
    const extreme = faces === 20 && value === 20 ? ' is-max' : faces === 20 && value === 1 ? ' is-min' : '';
    return `<span class="hol-die ${shape}${dropped ? ' is-dropped' : ''}${extreme}" title="d${faces}: ${value}${dropped ? ' (dropped)' : ''}">${value}</span>`;
  }).join('');
  const parts = [`<span class="hol-dice">${faceHTML}</span>`];
  if (modifier) parts.push(`<span class="hol-roll-mod">${modifier < 0 ? '&minus;' : '+'} ${Math.abs(modifier)}</span>`);
  parts.push(`<span class="hol-roll-total">= <strong>${total}</strong></span>`);
  if (target) parts.push(`<span class="hol-roll-target">vs ${escape(target)}</span>`);
  const summary = `${dice.join(', ')}${modifier ? ` ${modifier < 0 ? '-' : '+'} ${Math.abs(modifier)}` : ''} = ${total}${target ? ` vs ${target}` : ''}`;
  return `<span class="hol-roll-breakdown" title="${escape(summary)}">${parts.join(' ')}`
    + `${note ? ` <em class="hol-roll-note">${escape(note)}</em>` : ''}</span>`;
}

/** Foundry's dice sound, when available. */
export function diceSound(): string | undefined {
  return (globalThis as { CONFIG?: { sounds?: { dice?: string } } }).CONFIG?.sounds?.dice;
}

/** Dice results, the single kept die (if any) and the flat modifier of an evaluated Roll. */
export function readRollParts(roll: Roll): { dice: number[]; kept: number | undefined; modifier: number; faces: number } {
  type Result = { result: number; active?: boolean; discarded?: boolean };
  const terms = (roll.dice ?? []) as unknown as { faces?: number; results?: Result[] }[];
  const results = terms.flatMap(term => term.results ?? []);
  const dice = results.map(result => Number(result.result));
  const active = results.filter(result => result.active !== false && !result.discarded);
  const diceSum = active.reduce((sum, result) => sum + Number(result.result), 0);
  return {
    dice,
    kept: results.length > 1 && active.length === 1 ? Number(active[0]!.result) : undefined,
    modifier: Number(roll.total) - diceSum,
    faces: Number(terms[0]?.faces) || 20
  };
}
