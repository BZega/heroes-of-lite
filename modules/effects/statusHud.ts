import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { activeStatusKeys, isStatusKey, SELF_PHASE, STATUS_DEFS, statusDuration, statusEffectData, statusFlags } from './statuses.ts';

/**
 * Token HUD toggles create bare Active Effects. Give them the system's status data so the
 * sheet and rules see them, counting down on the affected unit's own phase.
 */
export function registerStatusHudAutomation(): void {
  Hooks.on('preCreateActiveEffect', (effect: ActiveEffect) => {
    const parent = effect.parent as (Actor & { documentName?: string }) | null;
    if (parent?.documentName !== 'Actor' || parent.type !== 'unit' || statusFlags(effect)) return;
    const actor: Actor = parent;
    const statuses = Array.from(effect.statuses ?? []);
    const key = statuses.length === 1 ? statuses[0] : undefined;
    if (!isStatusKey(key)) return;
    if (activeStatusKeys(actor).has(key)) return false;
    const tags = buildUnitProfile(actor, { weaponTags }).skillTags;
    if (tags.has('immune:statusEffects')) {
      ui.notifications?.warn(`${actor.name} is immune to statuses.`);
      return false;
    }
    const data = statusEffectData(key, { phaseOwner: SELF_PHASE, turns: statusDuration(tags) })!;
    effect.updateSource({ ...data, name: STATUS_DEFS[key].label });
  });
}
