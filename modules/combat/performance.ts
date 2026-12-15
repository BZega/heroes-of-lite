import { SYSTEM_ID } from '../constants.ts';
import { applyPhaseSkillBuff, buffFlags } from '../effects/buffs.ts';
import type { CombatContext, CombatResult, PerformanceBenefits } from '../../types/hol.ts';

const BENEFITS = {
  'performance-of-the-focused': 'focused', 'performance-of-the-fortunate': 'fortunate',
  'performance-of-the-stalwart': 'stalwart'
} as const;

function benefits(actor: Actor): PerformanceBenefits {
  const result: PerformanceBenefits = {};
  for (const effect of actor.effects ?? []) {
    const flag = buffFlags(effect);
    if (!effect.disabled && flag?.performance) result[flag.performance] = true;
  }
  return result;
}

export function performanceContext(attacker: Actor, defender: Actor): CombatContext {
  const first = benefits(attacker), second = benefits(defender);
  return {
    ...(Object.keys(first).length ? { attackerPerformance: first } : {}),
    ...(Object.keys(second).length ? { defenderPerformance: second } : {})
  };
}

export async function applyPerformance(actor: Actor, target: Actor, encounterId: string, phaseOwner: string): Promise<void> {
  for (const id of actor.system.skills ?? []) {
    const skill = actor.items.get(id);
    if (!skill || skill.system.type !== 'passive') continue;
    const key = String(skill.flags?.[SYSTEM_ID]?.skillKey ?? skill.flags?.[SYSTEM_ID]?.sourceId
      ?? skill.name.toLowerCase().replace(/\s+/g, '-')).replace(/^skill\./, '');
    const benefit = Object.hasOwn(BENEFITS, key) ? BENEFITS[key as keyof typeof BENEFITS] : undefined;
    if (benefit || key === 'inspiring-performance') {
      await applyPhaseSkillBuff(target, actor, skill, key === 'inspiring-performance' ? { atk: 2, spd: 2, def: 2, res: 2 } : {},
        encounterId, phaseOwner, benefit);
    }
  }
}

export async function consumePerformance(attacker: Actor, defender: Actor, result: CombatResult): Promise<void> {
  for (const [side, actor] of [['attacker', attacker], ['defender', defender]] as const) {
    const attacked = result.log.some(entry => entry.side === side && !entry.combatEnded);
    const ids = (actor.effects ?? []).filter(effect => {
      const flag = buffFlags(effect);
      return !effect.disabled && !!flag?.performance && (flag.performance !== 'focused' || attacked);
    }).map(effect => effect.id);
    if (ids.length) await actor.deleteEmbeddedDocuments('ActiveEffect', ids);
  }
}
