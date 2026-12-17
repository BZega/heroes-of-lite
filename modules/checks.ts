import { buildUnitProfile } from './rules.ts';
import { diceSound, readRollParts, rollBreakdownHTML } from './diceDisplay.ts';

export const NON_COMBAT_STATS = [
  'strength', 'intellect', 'perception', 'charisma', 'fate', 'finesse', 'acrobatics'
] as const;
export const COMBAT_CHECK_STATS = ['hp', 'atk', 'spd', 'dex', 'def', 'res', 'luck', 'hit', 'avoid'] as const;
export type NonCombatStat = typeof NON_COMBAT_STATS[number];
export type CombatCheckStat = typeof COMBAT_CHECK_STATS[number];

export type CheckDegree =
  | 'complete failure'
  | 'failure or success at a great cost'
  | 'success, but at a minor cost'
  | 'success at no cost'
  | 'complete success';

export interface CheckResult {
  stat: string;
  dc: number;
  formula: string;
  dice: number[];
  natural: number;
  total: number;
  degree: CheckDegree;
}

const DC_MIN = 1;
const DC_MAX = 20;

export function isNonCombatStat(value: unknown): value is NonCombatStat {
  return typeof value === 'string' && (NON_COMBAT_STATS as readonly string[]).includes(value);
}

function isCombatCheckStat(value: unknown): value is CombatCheckStat {
  return typeof value === 'string' && (COMBAT_CHECK_STATS as readonly string[]).includes(value);
}

const combatLabels: Record<CombatCheckStat, string> = {
  hp: 'HP', atk: 'Attack', spd: 'Speed', dex: 'Dexterity', def: 'Defense',
  res: 'Resistance', luck: 'Luck', hit: 'Hit', avoid: 'Avoid'
};

export function validateCheckDC(dc: unknown): asserts dc is number {
  if (!Number.isInteger(dc) || Number(dc) < DC_MIN || Number(dc) > DC_MAX) {
    throw new Error(`Difficulty must be a whole number from ${DC_MIN} to ${DC_MAX}.`);
  }
}

export function checkDegree(total: number, dc: number, natural: number): CheckDegree {
  if (!Number.isFinite(total) || !Number.isInteger(dc) || !Number.isFinite(natural)
    || dc < DC_MIN || dc > DC_MAX || natural < 1 || natural > 20) {
    throw new Error('Invalid check result.');
  }
  if (natural === 20) return 'complete success';
  if (natural === 1) return 'complete failure';
  const difference = total - dc;
  if (difference <= -5) return 'complete failure';
  if (difference < 0) return 'failure or success at a great cost';
  if (difference === 0) return 'success, but at a minor cost';
  if (difference < 5) return 'success at no cost';
  return 'complete success';
}

function validateNonCombatStat(actor: Actor, stat: unknown): NonCombatStat {
  if (actor.type !== 'unit' || !isNonCombatStat(stat)) throw new Error('Choose a valid non-combat stat.');
  const value = Number(buildUnitProfile(actor).nonCombatStats[stat]);
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new Error(`The ${stat} stat must be a whole number from 0 to 3.`);
  }
  return stat;
}

function readKeptDie(roll: Roll): { natural: number; dice: number[] } {
  type DieResult = { result: number; active?: boolean };
  const term = roll.dice?.find(die =>
    Number((die as unknown as { faces?: number }).faces) === 20);
  const results = (term as unknown as { results?: DieResult[] } | undefined)?.results ?? [];
  const dice = results.map(result => Number(result.result));
  const kept = results.find(result => result.active)?.result;
  const natural = Number(kept ?? roll.total);
  if (!Number.isInteger(natural) || natural < 1 || natural > 20 || dice.some(value => value < 1 || value > 20)) {
    throw new Error('Foundry returned an invalid d20 result.');
  }
  return { natural, dice };
}

function escapeHTML(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

function announceRoll(actor: Actor, roll: Roll, result: CheckResult): Promise<ChatMessage> {
  const parts = readRollParts(roll);
  const content = `<div class="heroes-of-lite hol-chat-roll"><p><strong>${escapeHTML(actor.name)}</strong> rolls ${escapeHTML(result.stat)}</p>`
    + `<p>${rollBreakdownHTML({ ...parts, kept: parts.kept ?? result.natural, total: result.total, target: `DC ${result.dc}`,
      ...(parts.dice.length > 1 ? { note: result.formula.includes('kl') ? 'keep lowest' : 'keep highest' } : {}) })}</p>`
    + `<p class="hol-roll-outcome">${escapeHTML(result.degree)}</p></div>`;
  // Attaching the Roll lets Dice So Nice animate it; the custom content replaces Foundry's default card.
  return ChatMessage.create({ speaker: ChatMessage.getSpeaker({ actor }), content,
    flavor: `${result.stat} check against DC ${result.dc}`, rolls: [roll], sound: diceSound() });
}

export async function rollNonCombatCheck(
  actor: Actor, stat: string, dc = 9
): Promise<CheckResult> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  const key = validateNonCombatStat(actor, stat);
  validateCheckDC(dc);
  const count = Number(buildUnitProfile(actor).nonCombatStats[key]);
  const formula = count === 0 ? '2d20kl1' : `${count}d20kh1`;
  const roll = await new Roll(formula).evaluate();
  const { natural, dice } = readKeptDie(roll);
  const total = Number(roll.total);
  const result: CheckResult = {
    stat: key, dc, formula, dice, natural, total,
    degree: checkDegree(total, dc, natural)
  };
  await announceRoll(actor, roll, result);
  return result;
}

export async function rollCombatStatCheck(
  actor: Actor, stat: string, dc = 9
): Promise<CheckResult> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  if (actor.type !== 'unit' || !isCombatCheckStat(stat)) {
    throw new Error('Choose a valid combat stat for this check.');
  }
  validateCheckDC(dc);
  const profile = buildUnitProfile(actor);
  const modifier = stat === 'hit' || stat === 'avoid' ? profile.derived[stat] : profile.totals[stat];
  if (!Number.isInteger(modifier)) throw new Error('The combat modifier is invalid.');
  const formula = modifier > 0 ? `1d20 + ${modifier}` : modifier < 0 ? `1d20 - ${Math.abs(modifier)}` : '1d20';
  const roll = await new Roll(formula).evaluate();
  const { natural, dice } = readKeptDie(roll);
  const total = Number(roll.total);
  const result: CheckResult = {
    stat: combatLabels[stat], dc, formula, dice, natural, total,
    degree: checkDegree(total, dc, natural)
  };
  await announceRoll(actor, roll, result);
  return result;
}

export async function promptNonCombatCheck(actor: Actor, stat: string): Promise<CheckResult | null> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  const key = validateNonCombatStat(actor, stat);
  const selection = await foundry.applications.api.DialogV2.prompt({
    window: { title: `${stat[0]!.toUpperCase()}${stat.slice(1)} Check` },
    content: `<p>Set the task difficulty (common guidelines: 6, 9, 12, or 15).</p>
      <label>Difficulty <input name="dc" type="number" min="${DC_MIN}" max="${DC_MAX}" step="1" value="9"></label>`,
    ok: {
      label: 'Roll',
      callback: (_event: Event, button: HTMLButtonElement) => {
        const dc = Number((button.form?.elements.namedItem('dc') as HTMLInputElement | null)?.value);
        validateCheckDC(dc);
        return dc;
      }
    }
  }) as number | null | undefined;
  if (selection === null || selection === undefined) return null;
  if (!actor.isOwner) throw new Error('You no longer control this character.');
  const revalidatedStat = validateNonCombatStat(actor, key);
  validateCheckDC(selection);
  return rollNonCombatCheck(actor, revalidatedStat, selection);
}

/** Select a rulebook non-combat or combat-stat check and its difficulty. */
export async function promptUnitCheck(actor: Actor): Promise<void> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  if (actor.type !== 'unit') throw new Error('Choose a unit for this check.');
  const options = NON_COMBAT_STATS.map(stat =>
    `<option value="${stat}">${stat[0]!.toUpperCase()}${stat.slice(1)}</option>`
  ).join('') + COMBAT_CHECK_STATS.map(stat =>
    `<option value="${stat}">${combatLabels[stat]} (combat)</option>`
  ).join('');
  const selection = await foundry.applications.api.DialogV2.prompt({
    window: { title: 'Unit Check' },
    content: `<label>Stat <select name="stat">${options}</select></label>
      <p>Set the task difficulty (common guidelines: 6, 9, 12, or 15).</p>
      <label>Difficulty <input name="dc" type="number" min="${DC_MIN}" max="${DC_MAX}" step="1" value="9"></label>`,
    ok: { label: 'Roll', callback: (_event: Event, button: HTMLButtonElement) => {
      const stat = (button.form?.elements.namedItem('stat') as HTMLSelectElement | null)?.value;
      const dc = Number((button.form?.elements.namedItem('dc') as HTMLInputElement | null)?.value);
      if (!isNonCombatStat(stat) && !isCombatCheckStat(stat)) throw new Error('Choose a valid check stat.');
      validateCheckDC(dc);
      return { stat, dc };
    } }
  }) as { stat: string; dc: number } | null | undefined;
  if (!selection) return;
  if (!actor.isOwner) throw new Error('You no longer control this character.');
  validateCheckDC(selection.dc);
  if (isNonCombatStat(selection.stat)) await rollNonCombatCheck(actor, selection.stat, selection.dc);
  else if (isCombatCheckStat(selection.stat)) await rollCombatStatCheck(actor, selection.stat, selection.dc);
  else throw new Error('Choose a valid check stat.');
}
