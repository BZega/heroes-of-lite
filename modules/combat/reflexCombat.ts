import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { clearStatusesOnKO } from '../effects/statuses.ts';
import { reviewDivineDice } from '../optionalRules.ts';
import { tokenDocumentDistance } from './apply.ts';
import { combatSteps } from './engine.ts';
import { alliedTypes } from './skillLifecycle.ts';
import { unitPhase } from './phaseState.ts';
import { isCarried } from './rescueState.ts';
import { techniqueReservations } from './techniques.ts';
import { promptReflex } from './reflexPrompt.ts';
import { boardSkillSnapshot } from './boardSkills.ts';
import { reactToStrike, type ReflexUnit } from './reflexes.ts';
import { reviewForACause, isLivingProfile, isLivingActor } from '../personalSkills.ts';
import type { CombatForecast, CombatResult, CombatSide, CombatState, StrikeTechniqueSelection, UnitProfile } from '../../types/hol.ts';

interface Participant { actor: Actor; token: TokenDocument; unit: ReflexUnit; snapshot: string }
const stamp = (actor: Actor, token: TokenDocument): string => JSON.stringify({
  system: actor.system, actorFlags: actor.flags, effects: actor.effects, x: token.x, y: token.y, width: token.width, height: token.height,
  disposition: token.disposition, flags: token.flags, actorId: token.actorId, actorUuid: token.actor?.uuid
});

export async function resolveReflexCombat(
  attacker: Token, defender: Token, profiles: Record<CombatSide, UnitProfile>,
  forecast: CombatForecast, state: CombatState, nextDie: () => number,
  techniques: StrikeTechniqueSelection[], strategyCost: number
): Promise<{ result: CombatResult; applyAllies: () => Promise<void> }> {
  const board = boardSkillSnapshot(attacker.document);
  const reserved = techniqueReservations(profiles.attacker, profiles.defender, techniques, strategyCost);
  const participants: Participant[] = (['attacker', 'defender'] as CombatSide[]).map(side => {
    const token = (side === 'attacker' ? attacker : defender).document;
    const actor = (side === 'attacker' ? attacker : defender).actor!;
    return { actor, token, snapshot: stamp(actor, token), unit: {
      id: actor.uuid, name: actor.name, profile: profiles[side], side, protects: [], hp: profiles[side].currentHP,
      remaining: profiles[side].derived.charge - reserved[side], spent: 0
    } };
  });
  const seen = new Set(participants.map(entry => entry.actor.uuid));
  for (const token of attacker.document.parent?.tokens ?? []) {
    const actor = token.actor;
    if (!actor || actor.type !== 'unit' || seen.has(actor.uuid) || isCarried(token)) continue;
    const protects = participants.slice(0, 2).flatMap(entry => {
      if (entry.actor.type !== 'unit') return [];
      const sourcePhase = unitPhase(game.combat, token), targetPhase = unitPhase(game.combat, entry.token);
      const allied = sourcePhase || targetPhase
        ? !!sourcePhase && !!targetPhase && alliedTypes(sourcePhase.slice(6), targetPhase.slice(6))
        : !!token.disposition && token.disposition === entry.token.disposition;
      return allied && tokenDocumentDistance(token, entry.token) === 1 ? [entry.unit.side!] : [];
    });
    if (!protects.length) continue;
    const profile = buildUnitProfile(actor, { weaponTags });
    if (!isLivingProfile(profile) || !profile.skillList.some(skill => skill.type === 'reflex')) continue;
    seen.add(actor.uuid);
    participants.push({ actor, token, snapshot: stamp(actor, token), unit: {
      id: actor.uuid, name: actor.name, profile, protects, hp: profile.currentHP, remaining: profile.derived.charge, spent: 0
    } });
  }
  if (attacker.actor!.uuid === defender.actor!.uuid && participants.some(entry =>
    entry.unit.profile.skillList.some(skill => skill.type === 'reflex'))) {
    throw new Error('Reflex Arts require distinct actors; these linked combatants share HP and Charge.');
  }
  const assertCurrent = (): void => {
    if (!game.users.activeGM?.isSelf || board !== boardSkillSnapshot(attacker.document)
      || participants.some(entry => stamp(entry.actor, entry.token) !== entry.snapshot
      || entry.token.parent && !Array.from(entry.token.parent.tokens).some(token => token.uuid === entry.token.uuid))) {
      throw new Error('A combat participant changed during a Reflex decision. Check spent actions and Charge before retrying.');
    }
  };
  const steps = combatSteps(forecast, state, nextDie);
  let step = steps.next();
  while (!step.done) {
    const window = step.value;
    if (window.stage === 'knockout') {
      assertCurrent();
      const actor = (window.target === 'attacker' ? attacker : defender).actor!;
      const deferredKO = await reviewForACause(actor);
      assertCurrent();
      if (deferredKO) {
        const participant = participants.find(entry => entry.unit.side === window.target)!;
        participant.unit.profile = { ...participant.unit.profile, deferredKO: true };
      }
      step = steps.next({ deferredKO });
    } else if (window.stage === 'accuracy') {
      let dice = window.dice!;
      while (true) {
        const replacement = await reviewDivineDice(dice, dice.map((_, index) =>
          `${window.side === 'attacker' ? attacker.name : defender.name}, strike ${window.strike + 1}, die ${index + 1}`),
        'Combat', !!attacker.document.hidden || !!defender.document.hidden);
        if (!replacement) break;
        dice = replacement;
      }
      assertCurrent();
      step = steps.next({ dice });
    } else {
      const outcome = await reactToStrike(window, forecast, participants.map(entry => entry.unit), async (unit, options, reason) => {
        assertCurrent();
        const entry = participants.find(participant => participant.unit === unit)!;
        const choice = await promptReflex(entry.actor, unit.name, options, reason);
        assertCurrent();
        return choice;
      });
      step = steps.next(outcome);
    }
  }
  const result = step.value;
  assertCurrent();
  const changedAllies = participants.filter(entry => !entry.unit.side && entry.unit.spent > 0);
  result.hidden = !!attacker.document.hidden || !!defender.document.hidden || changedAllies.some(entry => entry.token.hidden);
  return {
    result,
    applyAllies: async () => {
      assertCurrent();
      for (const { actor, unit } of changedAllies) {
        await actor.update({ 'system.resources.hp.value': unit.hp, 'system.charge': unit.profile.derived.charge - unit.spent });
        if (unit.hp <= 0 && !isLivingActor(actor)) await clearStatusesOnKO(actor);
      }
    }
  };
}
