import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags, weaponRefines } from '../refineIndex.ts';
import { syncRefineEffects } from '../effects/buffs.ts';
import { applyCombatResult, diceNeeded, rollDicePool, tokenDistance } from './apply.ts';
import { buildForecast } from './engine.ts';
import { resolveReflexCombat } from './reflexCombat.ts';
import { activeUnit, availableWholeAction, finishUnitTurn, halfActionsUsed, spendHalfAction, spendWholeAction } from './actionState.ts';
import { toggleTransform, useConsumable, validateAutomatedConsumable, validateTransform, waitAction } from './actions.ts';
import { onBeforeAction } from './skillLifecycle.ts';
import { withTurnLock } from './turnLock.ts';
import { applyActionSkills, validateActionSkills } from './actionSkills.ts';
import { readStrategyParameters, validateCombatStrategies } from './strategies.ts';
import { canEquipWeapon } from '../skills.ts';
import { phaseRound, phaseState, unitPhase } from './phaseState.ts';
import { applyStaffEffect, validateStaffEffect } from './staff.ts';
import { boardCombatContext, boardSkillSnapshot, recordCombatHistory } from './boardSkills.ts';
import { movementState, resolveAuthoritativeMovement, resolveMovementReset } from './movement.ts';
import { rescueCombatContext, rescueTurnKey, resolveAuthoritativeRescue } from './rescue.ts';
import type { RescueAction } from './rescue.ts';
import { assertRescueAvailable, isCarried } from './rescueState.ts';
import { offerPostCombatMovement, pendingMovement, resolveMovementSkill } from './skillMovement.ts';
import type { MovementSkillRequest } from './skillMovement.ts';
import { isCombatTechnique } from './techniques.ts';
import type { StrategyParameters, StrikeTechniqueSelection } from '../../types/hol.ts';
import { approveTriangleAttack, applyStrategyEffects, validateStrategyEffects } from './strategyEffects.ts';
import { consumePerformance, performanceContext } from './performance.ts';
import { assertPerformConfigured } from '../perform.ts';
import { linkedObjectWalls } from '../mapObjects/objects.ts';
import { readMapObject } from '../mapObjects/state.ts';
import { attackerTargetCell, bossCombatContext, finishBossCombat, readBossState, targetedDistance, targetCell } from './bosses.ts';
import { chooseBerserkTarget } from './berserk.ts';
import { loadSiege, siegeProfile, spendSiegeAmmo } from './siege.ts';
import { applyHuntersGrasp, isLivingActor } from '../personalSkills.ts';
import { profileAtTargetCell } from '../automation/terrain.ts';

interface CombatRequest {
  targetCell?: string;
  siegeId?: string;
  sceneId: string;
  attackerId: string;
  defenderId: string;
  strategies: string[];
  techniques: StrikeTechniqueSelection[];
  strategyParameters: unknown;
}

interface TokenRequest {
  sceneId: string;
  attackerId: string;
}

interface MovementRequest extends TokenRequest {
  path: MovementWaypoint[];
  turnKey: string;
  reset?: boolean;
}

interface RescueRequest extends TokenRequest {
  turnKey: string;
  action: RescueAction;
  targetId: string | null;
  position?: Point;
}

function readMovementSkillRequest(value: unknown): (MovementSkillRequest & TokenRequest) | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if ((data.kind !== 'teleport' && data.kind !== 'postCombat') || typeof data.key !== 'string'
    || typeof data.turnKey !== 'string' || (data.targetId !== null && typeof data.targetId !== 'string')) return null;
  if (data.kind === 'postCombat') {
    if (typeof data.pendingId !== 'string' || !Number.isInteger(data.option) || Number(data.option) < 0 || Number(data.option) > 1) return null;
    return { ...token, kind: data.kind, key: data.key, turnKey: data.turnKey, targetId: null,
      pendingId: data.pendingId, option: Number(data.option) };
  }
  const point = data.destination;
  if (!point || typeof point !== 'object') return null;
  const destination = point as Record<string, unknown>;
  if (typeof destination.x !== 'number' || typeof destination.y !== 'number'
    || !Number.isFinite(destination.x) || !Number.isFinite(destination.y)) return null;
  return { ...token, kind: data.kind, key: data.key, turnKey: data.turnKey, targetId: data.targetId,
    destination: { x: destination.x, y: destination.y } };
}

function readRescueRequest(value: unknown): RescueRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.turnKey !== 'string') return null;
  if (data.action !== 'rescue' && data.action !== 'take' && data.action !== 'drop') return null;
  if (data.action !== 'drop') {
    if (typeof data.targetId !== 'string' || !data.targetId) return null;
    return { ...token, turnKey: data.turnKey, action: data.action, targetId: data.targetId };
  }
  const point = data.position;
  if (!point || typeof point !== 'object') return null;
  const position = point as Record<string, unknown>;
  if (typeof position.x !== 'number' || typeof position.y !== 'number'
    || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  return { ...token, turnKey: data.turnKey, action: data.action, targetId: null, position: { x: position.x, y: position.y } };
}

function readMovementRequest(value: unknown): MovementRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.turnKey !== 'string' || !Array.isArray(data.path) || data.path.length < 2 || data.path.length > 2048) return null;
  const path: MovementWaypoint[] = [];
  for (const point of data.path) {
    if (!point || typeof point !== 'object' || !Number.isFinite(point.x) || !Number.isFinite(point.y)
      || (point.elevation !== undefined && !Number.isFinite(point.elevation))) return null;
    path.push({ x: point.x, y: point.y, ...(point.elevation === undefined ? {} : { elevation: point.elevation }) });
  }
  if (data.reset !== undefined && typeof data.reset !== 'boolean'
    || data.force !== undefined && typeof data.force !== 'boolean') return null;
  return { ...token, path, turnKey: data.turnKey, reset: data.reset };
}

interface ActivationRequest extends TokenRequest {
  combatId: string;
}

interface ConsumableRequest extends TokenRequest {
  itemId: string;
}
interface EquipmentRequest extends TokenRequest {
  itemId: string;
}

interface ActionSkillRequest extends TokenRequest {
  targetId: string | null;
  skillIds: string[];
}

interface StaffRequest extends TokenRequest {
  targetId: string;
  effect: string;
  technique?: string;
  strategy?: string;
  destination?: Point;
}

let pendingRequests = Promise.resolve();

function readRequest(value: unknown): CombatRequest | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (data.targetCell !== undefined && (typeof data.targetCell !== 'string' || !/^\d+,\d+$/.test(data.targetCell))
    || data.siegeId !== undefined && (typeof data.siegeId !== 'string' || !data.siegeId)) return null;
  if (typeof data.sceneId !== 'string' || !data.sceneId
    || typeof data.attackerId !== 'string' || !data.attackerId
    || typeof data.defenderId !== 'string' || !data.defenderId) return null;
  if (data.strategies !== undefined && (!Array.isArray(data.strategies) || data.strategies.length > 13
    || !data.strategies.every(key => typeof key === 'string' && !!key))) return null;
  const techniques: StrikeTechniqueSelection[] = [];
  if (data.techniques !== undefined) {
    if (!Array.isArray(data.techniques) || data.techniques.length > 6) return null;
    for (const value of data.techniques) {
      if (!value || typeof value !== 'object') return null;
      const choice = value as Record<string, unknown>;
      if ((choice.side !== 'attacker' && choice.side !== 'defender')
        || !Number.isInteger(choice.strike) || Number(choice.strike) < 0 || Number(choice.strike) > 3
        || !Array.isArray(choice.skills) || !choice.skills.length || choice.skills.length > 16
        || !choice.skills.every(key => typeof key === 'string' && isCombatTechnique(key))) return null;
      techniques.push({ side: choice.side, strike: Number(choice.strike), skills: choice.skills });
    }
  }
  return { sceneId: data.sceneId, attackerId: data.attackerId, defenderId: data.defenderId,
    strategies: data.strategies ?? [], techniques, strategyParameters: data.strategyParameters,
    ...(typeof data.targetCell === 'string' ? { targetCell: data.targetCell } : {}),
    ...(typeof data.siegeId === 'string' ? { siegeId: data.siegeId } : {}) };
}

function readTokenRequest(value: unknown): TokenRequest | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.sceneId !== 'string' || !data.sceneId
    || typeof data.attackerId !== 'string' || !data.attackerId) return null;
  return { sceneId: data.sceneId, attackerId: data.attackerId };
}

function readConsumableRequest(value: unknown): ConsumableRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const itemId = (value as Record<string, unknown>).itemId;
  return typeof itemId === 'string' && itemId ? { ...token, itemId } : null;
}

function readActivationRequest(value: unknown): ActivationRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const combatId = (value as Record<string, unknown>).combatId;
  return typeof combatId === 'string' && combatId ? { ...token, combatId } : null;
}

function readEquipmentRequest(value: unknown): EquipmentRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const itemId = (value as Record<string, unknown>).itemId;
  return typeof itemId === 'string' ? { ...token, itemId } : null;
}

function readActionSkillRequest(value: unknown): ActionSkillRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (!(data.targetId === null || (typeof data.targetId === 'string' && data.targetId))
    || !Array.isArray(data.skillIds) || !data.skillIds.length || data.skillIds.length > 4
    || !data.skillIds.every(id => typeof id === 'string' && !!id)) return null;
  return { ...token, targetId: data.targetId, skillIds: data.skillIds };
}

function readStaffRequest(value: unknown): StaffRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.targetId !== 'string' || !data.targetId
    || typeof data.effect !== 'string' || !data.effect) return null;
  if (data.technique !== undefined && typeof data.technique !== 'string') return null;
  if (data.strategy !== undefined && typeof data.strategy !== 'string') return null;
  let destination: Point | undefined;
  if (data.destination !== undefined) {
    if (!data.destination || typeof data.destination !== 'object') return null;
    const point = data.destination as Record<string, unknown>;
    if (typeof point.x !== 'number' || typeof point.y !== 'number' || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    destination = { x: point.x, y: point.y };
  }
  return { ...token, targetId: data.targetId, effect: data.effect, technique: data.technique, strategy: data.strategy, destination };
}

/** Rebuild the exchange from the GM's current documents, never from client-supplied results. */
export async function resolveAuthoritativeCombat(
  attackerToken: Token, defenderToken: Token, requester: GameUser, choices: string[] = [], techniques: StrikeTechniqueSelection[] = [],
  parameters: StrategyParameters = {}, options: { targetCell?: string; siegeId?: string } = {}
): Promise<void> {
  return withTurnLock(() => resolveCombatLocked(attackerToken, defenderToken, requester, choices, techniques, parameters, options));
}

async function resolveCombatLocked(
  attackerToken: Token, defenderToken: Token, requester: GameUser, choices: string[], techniques: StrikeTechniqueSelection[],
  parameters: StrategyParameters, options: { targetCell?: string; siegeId?: string }
): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve combat.');
  if (attackerToken.actor?.type !== 'unit') throw new Error('The attacking token must be a unit.');
  onBeforeAction(attackerToken, requester, false, false, true);
  const siege = options.siegeId ? await loadSiege(attackerToken.document, options.siegeId, requester) : null;
  const berserk = await chooseBerserkTarget(attackerToken, siege ? siegeProfile(attackerToken.actor, siege) : undefined);
  if (berserk) {
    defenderToken = berserk.token;
    options = { ...options, targetCell: berserk.cell };
  }
  const attackerActor = attackerToken.actor;
  const defenderActor = defenderToken.actor;
  if (!attackerActor || attackerActor.type !== 'unit' || !defenderActor
    || (defenderActor.type !== 'unit' && defenderActor.type !== 'mapObject')) {
    throw new Error('Attack a unit or a cracked wall with a unit.');
  }
  if (defenderActor.type === 'mapObject') {
    if (readMapObject(defenderActor).kind !== 'wall' || defenderToken.document.actorLink) throw new Error('Only unlinked cracked wall tokens can be attacked.');
    if (attackerToken.document.parent?.id !== defenderToken.document.parent?.id
      || (!requester.isGM && defenderToken.document.hidden)) throw new Error('Target a visible cracked wall on this scene.');
    linkedObjectWalls(defenderToken.document);
  }
  if (attackerToken.id === defenderToken.id) throw new Error('A unit cannot attack itself.');
  onBeforeAction(attackerToken, requester, false, false, true);
  if ((techniques.length || choices.length) && attackerActor.uuid === defenderActor.uuid) {
    throw new Error('Combat Arts require distinct actors; these linked tokens share HP and Charge.');
  }
  if (techniques.some(choice => choice.side === 'defender') && !defenderActor.testUserPermission(requester, 'OWNER')) {
    throw new Error('Only the defender\'s owner or the GM may select its Techniques or spend its Charge.');
  }
  if (isCarried(defenderToken.document)) throw new Error('A carried unit is not on the battlefield.');
  if (!berserk && !requester.isGM && !Array.from(requester.targets).some(token => token.id === defenderToken.id)) {
    throw new Error('Target the defending unit before attacking.');
  }
  for (const actor of [attackerActor, defenderActor].filter(actor => actor.type === 'unit')) {
    assertPerformConfigured(actor);
    if (actor === attackerActor && options.siegeId) continue;
    const id = actor.system.inventory?.equipped;
    if (!id) continue;
    const weapon = actor.items.get(id);
    if (!weapon || !canEquipWeapon(actor, weapon)) {
      throw new Error(`${actor.name} has an invalid or non-proficient equipped weapon. Equip a valid weapon before combat.`);
    }
  }
  const origin = attackerTargetCell(attackerToken.document, defenderToken.document, options.targetCell);
  const attacker = siege ? siegeProfile(attackerActor, siege, attackerToken.document, origin)
    : profileAtTargetCell(attackerActor, attackerToken.document, origin);
  const defender = profileAtTargetCell(defenderActor, defenderToken.document, targetCell(defenderToken.document, options.targetCell));
  for (const [profile, foe] of [[attacker, defenderToken], [defender, attackerToken]] as const) {
    if (profile.skills.has('hunters-grasp') && foe.actor?.type === 'unit'
      && (!game.combat || !unitPhase(game.combat, foe.document))) {
      throw new Error('Hunter\'s Grasp requires the target to be assigned to a configured encounter phase.');
    }
  }
  const { strategies, cost } = validateCombatStrategies(attacker, choices, defender, parameters);
  validateStrategyEffects(attackerToken.document, defenderToken.document, strategies);
  const board = boardCombatContext(attackerToken.document, defenderToken.document);
  const bossContext = bossCombatContext(attackerToken.document, defenderToken.document, options.targetCell);
  if ((readBossState(defenderActor)?.barriers || readBossState(attackerActor)?.barriers)
    && (!unitPhase(game.combat, attackerToken.document) || !unitPhase(game.combat, defenderToken.document))) {
    throw new Error('Barrier encounters require both participants assigned to configured phases to track stagger correctly.');
  }
  const forecast = buildForecast({ attacker, defender, distance: targetedDistance(attackerToken.document, defenderToken.document, options.targetCell),
    turn: phaseRound(game.combat) || 1,
    context: { ...rescueCombatContext(attackerToken.document, defenderToken.document),
      ...board, ...bossContext,
      ...performanceContext(attackerActor, defenderActor), attackerStrategies: strategies, strategyParameters: parameters, techniques } });
  if (!forecast.attacker.canAct) throw new Error(board.attackerBoard?.magicSealed
    ? 'Magic Seal prevents this unit from using its equipped weapon.'
    : 'The attacker cannot attack with its current weapon at that range.');
  if (strategies.includes('triangle-attack')) {
    const snapshot = boardSkillSnapshot(attackerToken.document);
    await approveTriangleAttack(attackerToken.document, defenderToken.document);
    onBeforeAction(attackerToken, requester, false, false, true);
    if (snapshot !== boardSkillSnapshot(attackerToken.document)) throw new Error('The battlefield changed. Review the forecast and retry.');
  }

  await spendWholeAction(attackerToken);
  if (siege) await spendSiegeAmmo(siege);
  if (cost) await attackerActor.update({ 'system.charge': attacker.derived.charge - cost });
  const dice = diceNeeded(forecast);
  let roll: Roll | null = null;
  let next = (): number => { throw new Error('This combat ends before an accuracy roll can be made.'); };
  if (dice) ({ next, roll } = await rollDicePool(dice));
  const hp = {
    attacker: { hp: attacker.currentHP, maxHp: attacker.totals.hp },
    defender: { hp: defender.currentHP, maxHp: defender.totals.hp }
  };
  const { result, applyAllies } = await resolveReflexCombat(attackerToken, defenderToken, { attacker, defender },
    forecast, hp, next, techniques, cost);
  await applyAllies();
  await applyCombatResult({
    attackerToken, defenderToken, forecast, profiles: { attacker, defender }, result, roll
  });
  await finishBossCombat(attackerToken.document, defenderToken.document, options.targetCell, result);
  await recordCombatHistory(attackerToken.document, defenderToken.document);
  await consumePerformance(attackerActor, defenderActor, result);
  for (const [profile, actor, foe] of [[attacker, attackerActor, defenderToken],
    [defender, defenderActor, attackerToken]] as const) {
    if (!profile.skills.has('hunters-grasp') || foe.actor?.type !== 'unit' || !isLivingActor(foe.actor)) continue;
    await applyHuntersGrasp(actor, foe.actor, game.combat!, unitPhase(game.combat, foe.document)!.slice(6));
  }
  await applyStrategyEffects(attackerToken.document, defenderToken.document, strategies, result);
  await offerPostCombatMovement(attackerToken.document, defenderToken.document, strategies, requester.id);
}

export async function resolveAuthoritativeWait(token: Token, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true, true);
    if (pendingMovement(token.document)) await token.document.setFlag(SYSTEM_ID, 'postCombatMovement', null);
    await finishUnitTurn(token);
    await waitAction(token);
  });
}

export async function resolveAuthoritativeActivation(token: Token, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can activate units.');
    const combat = game.combat;
    const actor = token.actor;
    if (!combat || !actor || actor.type !== 'unit') throw new Error('The acting token must be an encounter unit.');
    if (!actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
    if (!isLivingActor(actor)) throw new Error('A defeated unit cannot act.');
    const state = phaseState(combat);
    if (!state?.activationRequired) throw new Error('Advance the encounter to enable unit activation.');
    const combatant = availableWholeAction(token, true, false, true)!;
    const active = activeUnit(combat);
    if (active?.id === combatant.id) return;
    if (active) throw new Error('Another unit is active; it must finish its actions first.');
    await combat.setFlag(SYSTEM_ID, 'activeUnit', {
      id: combatant.id, round: state.round, type: state.types[state.index]
    });
  });
}

export async function resolveAuthoritativeTransform(token: Token, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    if (halfActionsUsed(token)) throw new Error('Transform before using any actions.');
    await toggleTransform(token);
    const combatant = availableWholeAction(token, true)!;
    const phase = phaseState(game.combat)!;
    await combatant.setFlag(SYSTEM_ID, 'movementResetBlocked', { round: phase.round, type: phase.types[phase.index] });
  });
}

export async function resolveAuthoritativeEquipment(token: Token, itemId: string, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    const actor = token.actor!;
    const weapon = itemId ? actor.items.get(itemId) : null;
    if (itemId && (!weapon || !canEquipWeapon(actor, weapon))) {
      throw new Error('That weapon is not carried or the unit lacks its proficiency.');
    }
    if ((actor.system.inventory?.equipped ?? '') === itemId) return;
    await spendHalfAction(token);
    await actor.update({ 'system.inventory.equipped': itemId });
    await syncRefineEffects(actor, weapon ?? null, weapon ? weaponRefines(weapon) : []);
  });
}

export async function resolveAuthoritativeConsumable(token: Token, itemId: string, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    validateAutomatedConsumable(token, itemId);
    await spendWholeAction(token, true);
    await useConsumable(token, itemId);
  });
}

export async function resolveAuthoritativeActionSkill(
  token: Token, target: Token | null, skillIds: string[], requester: GameUser
): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    const plan = validateActionSkills(token, target, skillIds, requester);
    await spendWholeAction(token, true);
    await applyActionSkills(plan);
  });
}

export async function resolveAuthoritativeStaffEffect(
  token: Token, target: Token, effect: string, requester: GameUser, technique?: string, strategy?: string, destination?: Point
): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester);
    const plan = validateStaffEffect(token, target, effect, requester, technique, strategy, destination);
    await spendWholeAction(token);
    await applyStaffEffect(plan);
  });
}

async function processRequest(userId: string, request: CombatRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing both combatants.');
  }
  const attacker = canvas.tokens.placeables.find(token => token.id === request.attackerId);
  const defender = canvas.tokens.placeables.find(token => token.id === request.defenderId);
  if (!attacker || !defender) throw new Error('One or both combatants are no longer on the scene.');
  await resolveAuthoritativeCombat(attacker, defender, user, request.strategies, request.techniques,
    readStrategyParameters(request.strategyParameters), {
      ...(request.targetCell !== undefined ? { targetCell: request.targetCell } : {}),
      ...(request.siegeId !== undefined ? { siegeId: request.siegeId } : {})
    });
}

async function processTokenAction(userId: string, request: TokenRequest, action: 'Wait' | 'Transform' | 'Activate'): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the unit.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The unit is no longer on the scene.');
  if (action === 'Wait') await resolveAuthoritativeWait(token, user);
  else if (action === 'Transform') await resolveAuthoritativeTransform(token, user);
  else await resolveAuthoritativeActivation(token, user);
}

async function processConsumable(userId: string, request: ConsumableRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the unit.');
  }

  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The unit is no longer on the scene.');
  await resolveAuthoritativeConsumable(token, request.itemId, user);
}

async function processEquipment(userId: string, request: EquipmentRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the unit.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The unit is no longer on the scene.');
  await resolveAuthoritativeEquipment(token, request.itemId, user);
}

async function processActionSkill(userId: string, request: ActionSkillRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the units.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  const target = request.targetId ? canvas.tokens.placeables.find(entry => entry.id === request.targetId) : null;
  if (!token || (request.targetId && !target)) throw new Error('One or both units are no longer on the scene.');
  await resolveAuthoritativeActionSkill(token, target ?? null, request.skillIds, user);
}

async function processStaffEffect(userId: string, request: StaffRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the units.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  const target = canvas.tokens.placeables.find(entry => entry.id === request.targetId);
  if (!token || !target) throw new Error('One or both units are no longer on the scene.');
  await resolveAuthoritativeStaffEffect(token, target, request.effect, user, request.technique, request.strategy, request.destination);
}

async function processMovement(userId: string, request: MovementRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId) throw new Error('The active GM must view the moving unit\'s scene.');
  const token = canvas.tokens?.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The moving unit is no longer on the scene.');
  if (request.reset) await resolveMovementReset(token, request.turnKey, request.path[0]!, user);
  else await resolveAuthoritativeMovement(token, request.path, request.turnKey, user);
}

async function processRescue(userId: string, request: RescueRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId) throw new Error('The active GM must view the rescue scene.');
  const token = canvas.tokens?.placeables.find(entry => entry.id === request.attackerId);
  const target = request.targetId ? canvas.tokens?.placeables.find(entry => entry.id === request.targetId) : null;
  if (!token || (request.targetId && !target)) throw new Error('A rescue unit is no longer on the scene.');
  await resolveAuthoritativeRescue(token, target ?? null, request.action, user, request.position, request.turnKey);
}

async function processMovementSkill(userId: string, request: MovementSkillRequest & TokenRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId) throw new Error('The active GM must view the movement skill scene.');
  const token = canvas.tokens?.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The moving unit is no longer on the scene.');
  await resolveMovementSkill(token, request, user);
}

/** Queue requests on the active GM so concurrent exchanges do not use stale HP. */
export function registerCombatAuthority(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const request = readRequest(message.flags?.[SYSTEM_ID]?.['combatRequest']);
    const wait = readTokenRequest(message.flags?.[SYSTEM_ID]?.['waitRequest']);
    const transform = readTokenRequest(message.flags?.[SYSTEM_ID]?.['transformRequest']);
    const consumable = readConsumableRequest(message.flags?.[SYSTEM_ID]?.['consumableRequest']);
    const skill = readActionSkillRequest(message.flags?.[SYSTEM_ID]?.['actionSkillRequest']);
    const equipment = readEquipmentRequest(message.flags?.[SYSTEM_ID]?.['equipmentRequest']);
    const activate = readActivationRequest(message.flags?.[SYSTEM_ID]?.['activateRequest']);
    const staff = readStaffRequest(message.flags?.[SYSTEM_ID]?.['staffRequest']);
    const movement = readMovementRequest(message.flags?.[SYSTEM_ID]?.['movementRequest']);
    const rescue = readRescueRequest(message.flags?.[SYSTEM_ID]?.['rescueRequest']);
    const movementSkill = readMovementSkillRequest(message.flags?.[SYSTEM_ID]?.['movementSkillRequest']);
    if (!request && !wait && !transform && !consumable && !skill && !equipment && !activate && !staff && !movement && !rescue && !movementSkill) return;
    const label = request ? 'Combat' : wait ? 'Wait' : transform ? 'Transform' : consumable ? 'Consumable' : skill ? 'Action skill' : equipment ? 'Equipment' : staff ? 'Staff effect' : movement ? 'Movement' : rescue ? 'Rescue' : movementSkill ? 'Movement skill' : 'Activation';
    pendingRequests = pendingRequests.then(async () => {
      try {
        if (request) await processRequest(userId, request);
        else if (wait) await processTokenAction(userId, wait, 'Wait');
        else if (transform) await processTokenAction(userId, transform, 'Transform');
        else if (consumable) await processConsumable(userId, consumable);
        else if (skill) await processActionSkill(userId, skill);
        else if (equipment) await processEquipment(userId, equipment);
        else if (staff) await processStaffEffect(userId, staff);
        else if (movement) await processMovement(userId, movement);
        else if (rescue) await processRescue(userId, rescue);
        else if (movementSkill) await processMovementSkill(userId, movementSkill);
        else if (activate) {
          if (game.combat?.id !== activate.combatId) throw new Error('The active GM must view the requested encounter.');
          await processTokenAction(userId, activate, 'Activate');
        }
      } catch (error) {
        console.error(`HoL | ${label} request failed:`, error);
        const reason = error instanceof Error ? error.message : 'Unexpected error. See the GM console.';
        const text = document.createElement('span');
        text.textContent = reason;
        await message.update({
          content: `<p>${label} request failed: ${text.innerHTML} Check the unit before retrying; results may have been partially applied.</p>`
        });
        ui.notifications?.error(`Heroes of Lite: ${label.toLowerCase()} request failed: ${reason}`);
        return;
      }
      await message.delete();
    }).catch(error => {
      console.error('HoL | Could not update combat request:', error);
      ui.notifications?.error('Heroes of Lite: could not update a combat request. Check the combatants before retrying.');
    });
  });
}

export async function requestMovement(token: Token, path: MovementWaypoint[], turnKey: string): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve movement during combat.');
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  if (gm.isSelf) return resolveAuthoritativeMovement(token, path, turnKey, game.user);
  const scene = token.document.parent;
  if (!scene) throw new Error('The moving unit must be on a scene.');
  await ChatMessage.create({
    content: '<p>Movement requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { movementRequest: { sceneId: scene.id, attackerId: token.id, path, turnKey } } }
  });
}

export async function requestMovementReset(token: Token): Promise<void> {
  if (!game.user.isGM) throw new Error('Only a GM may reset movement.');
  const gm = game.users.activeGM, scene = token.document.parent;
  if (!gm || !scene) throw new Error('An active GM viewing this scene is required to reset movement.');
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  const state = movementState(token), from = { x: token.document.x, y: token.document.y };
  if (gm.isSelf) return resolveMovementReset(token, state.turnKey, from, game.user);
  await ChatMessage.create({
    content: '<p>Movement reset requested; awaiting the active GM. Actions and other effects are not undone.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { movementRequest: {
      sceneId: scene.id, attackerId: token.id, path: [from, from], turnKey: state.turnKey, reset: true
    } } }
  });
}

export async function requestRescue(token: Token, target: Token | null, action: RescueAction, position?: Point): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve Rescue, Drop and Take.');
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  if (gm.isSelf) return resolveAuthoritativeRescue(token, target, action, game.user, position);
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  await ChatMessage.create({
    content: `<p>${action === 'take' ? 'Take' : action === 'drop' ? 'Drop' : 'Rescue'} requested; awaiting the active GM.</p>`,
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { rescueRequest: { sceneId: scene.id, attackerId: token.id,
      action, turnKey: rescueTurnKey(token.document), targetId: target?.id ?? null, ...(position ? { position } : {}) } } }
  });
}

export async function requestMovementSkill(token: Token, request: MovementSkillRequest): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve movement skills.');
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  if (gm.isSelf) return resolveMovementSkill(token, request, game.user);
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  await ChatMessage.create({
    content: '<p>Movement skill requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { movementSkillRequest: { ...request, sceneId: scene.id, attackerId: token.id } } }
  });
}

async function requestTokenAction(token: Token, action: 'Wait' | 'Transform' | 'Activate'): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve actions.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  if (action === 'Activate' && !game.combat) throw new Error('Select the encounter before activating a unit.');
  const request = {
    sceneId: scene.id, attackerId: token.id,
    ...(action === 'Activate' ? { combatId: game.combat!.id } : {})
  };
  await ChatMessage.create({
    content: `<p>${action} requested; awaiting the active GM.</p>`,
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { [`${action.toLowerCase()}Request`]: request } }
  });
}

export async function requestWait(token: Token): Promise<void> {
  return requestTokenAction(token, 'Wait');
}

export async function requestActivation(token: Token): Promise<void> {
  return requestTokenAction(token, 'Activate');
}

export async function requestEquipment(token: Token, itemId: string): Promise<void> {
  assertRescueAvailable(token.document);
  const actor = token.actor;
  if (!actor?.isOwner) throw new Error('You do not control that unit.');
  const weapon = itemId ? actor.items.get(itemId) : null;
  if (itemId && (!weapon || !canEquipWeapon(actor, weapon))) {
    throw new Error('That weapon is not carried or the unit lacks its proficiency.');
  }
  if ((actor.system.inventory?.equipped ?? '') === itemId) return;
  if ((phaseState(game.combat)?.index ?? -1) < 0) {
    await actor.update({ 'system.inventory.equipped': itemId });
    await syncRefineEffects(actor, weapon ?? null, weapon ? weaponRefines(weapon) : []);
    return;
  }
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to equip a weapon during a phase.');
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  await ChatMessage.create({
    content: '<p>Equipment change requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { equipmentRequest: { sceneId: scene.id, attackerId: token.id, itemId } } }
  });
}

export async function requestTransform(token: Token): Promise<void> {
  return requestTokenAction(token, 'Transform');
}

export async function confirmTransform(token: Token): Promise<void> {
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  validateTransform(token);
  const transformed = buildUnitProfile(token.actor, { weaponTags }).isTransformed;
  const action = transformed ? 'Untransform' : 'Transform';
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: { title: action },
    content: `<p>Would you like to ${action.toLowerCase()}?</p>`,
    yes: { label: 'Confirm' }, no: { label: 'Cancel' }
  });
  if (!confirmed) return;
  if ((phaseState(game.combat)?.index ?? -1) >= 0) await requestTransform(token);
  else await toggleTransform(token);
}

export async function requestConsumable(token: Token, itemId: string): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve actions.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  if (!itemId) throw new Error('Select a consumable.');
  await ChatMessage.create({
    content: '<p>Consumable requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { consumableRequest: { sceneId: scene.id, attackerId: token.id, itemId } } }
  });
}

export async function requestActionSkill(token: Token, target: Token | null, skillIds: string[]): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve actions.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene || (target && target.document.parent?.id !== scene.id)) throw new Error('The units must be on the same scene.');
  if (!skillIds.length) throw new Error('Select an action skill.');
  await ChatMessage.create({
    content: '<p>Action skill requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: {
      actionSkillRequest: { sceneId: scene.id, attackerId: token.id, targetId: target?.id ?? null, skillIds }
    } }
  });
}

export async function requestStaffEffect(
  token: Token, target: Token, effect: string, technique?: string, strategy?: string, destination?: Point
): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve staff effects.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene || target.document.parent?.id !== scene.id) throw new Error('The units must be on the same scene.');
  if (!effect) throw new Error('Select a staff effect.');
  await ChatMessage.create({
    content: '<p>Staff effect requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { staffRequest: { sceneId: scene.id, attackerId: token.id, targetId: target.id, effect, technique, strategy, destination } } }
  });
}

/** Ask the active GM to resolve a combat using a server-created, authenticated chat request. */
export async function requestCombat(attacker: Token, defender: Token, strategies: string[] = [], techniques: StrikeTechniqueSelection[] = [],
  strategyParameters: StrategyParameters = {}, options: { targetCell?: string; siegeId?: string } = {}): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve combat.');
  if (!attacker.actor?.isOwner) throw new Error('You do not control the attacking unit.');
  const scene = attacker.document.parent;
  if (!scene || scene.id !== defender.document.parent?.id) {
    throw new Error('Both combatants must be on the same scene.');
  }
  await ChatMessage.create({
    content: '<p>Combat requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: {
      [SYSTEM_ID]: {
        combatRequest: { sceneId: scene.id, attackerId: attacker.id, defenderId: defender.id, strategies, techniques, strategyParameters, ...options }
      }
    }
  });
}
