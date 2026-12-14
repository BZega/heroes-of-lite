import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { applyCombatResult, diceNeeded, rollDicePool, tokenDistance } from './apply.ts';
import { buildForecast, resolveCombat } from './engine.ts';
import { spendWholeAction } from './actionState.ts';
import { toggleTransform, useConsumable, validateAutomatedConsumable, waitAction } from './actions.ts';
import { onBeforeAction } from './skillLifecycle.ts';
import { withTurnLock } from './turnLock.ts';
import { applyActionSkills, validateActionSkills } from './actionSkills.ts';
import { validateCombatStrategies } from './strategies.ts';
import { canEquipWeapon } from '../skills.ts';

interface CombatRequest {
  sceneId: string;
  attackerId: string;
  defenderId: string;
  strategies: string[];
}

interface TokenRequest {
  sceneId: string;
  attackerId: string;
}

interface ConsumableRequest extends TokenRequest {
  itemId: string;
}

interface ActionSkillRequest extends TokenRequest {
  targetId: string | null;
  skillIds: string[];
}

let pendingRequests = Promise.resolve();

function readRequest(value: unknown): CombatRequest | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.sceneId !== 'string' || !data.sceneId
    || typeof data.attackerId !== 'string' || !data.attackerId
    || typeof data.defenderId !== 'string' || !data.defenderId) return null;
  if (data.strategies !== undefined && (!Array.isArray(data.strategies) || data.strategies.length > 2
    || !data.strategies.every(key => typeof key === 'string' && !!key))) return null;
  return { sceneId: data.sceneId, attackerId: data.attackerId, defenderId: data.defenderId,
    strategies: data.strategies ?? [] };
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

function readActionSkillRequest(value: unknown): ActionSkillRequest | null {
  const token = readTokenRequest(value);
  if (!token || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (!(data.targetId === null || (typeof data.targetId === 'string' && data.targetId))
    || !Array.isArray(data.skillIds) || !data.skillIds.length || data.skillIds.length > 4
    || !data.skillIds.every(id => typeof id === 'string' && !!id)) return null;
  return { ...token, targetId: data.targetId, skillIds: data.skillIds };
}

/** Rebuild the exchange from the GM's current documents, never from client-supplied results. */
export async function resolveAuthoritativeCombat(
  attackerToken: Token, defenderToken: Token, requester: GameUser, choices: string[] = []
): Promise<void> {
  return withTurnLock(() => resolveCombatLocked(attackerToken, defenderToken, requester, choices));
}

async function resolveCombatLocked(
  attackerToken: Token, defenderToken: Token, requester: GameUser, choices: string[]
): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve combat.');
  const attackerActor = attackerToken.actor;
  const defenderActor = defenderToken.actor;
  if (!attackerActor || attackerActor.type !== 'unit' || !defenderActor || defenderActor.type !== 'unit') {
    throw new Error('Both combatants must be units.');
  }
  if (attackerToken.id === defenderToken.id) throw new Error('A unit cannot attack itself.');
  onBeforeAction(attackerToken, requester);
  if (!requester.isGM && !Array.from(requester.targets).some(token => token.id === defenderToken.id)) {
    throw new Error('Target the defending unit before attacking.');
  }
  for (const actor of [attackerActor, defenderActor]) {
    const id = actor.system.inventory?.equipped;
    if (!id) continue;
    const weapon = actor.items.get(id);
    if (!weapon || !canEquipWeapon(actor, weapon)) {
      throw new Error(`${actor.name} has an invalid or non-proficient equipped weapon. Equip a valid weapon before combat.`);
    }
  }
  const attacker = buildUnitProfile(attackerActor, { weaponTags });
  const defender = buildUnitProfile(defenderActor, { weaponTags });
  const { strategies, cost } = validateCombatStrategies(attacker, choices);
  const forecast = buildForecast({ attacker, defender, distance: tokenDistance(attackerToken, defenderToken),
    context: { attackerStrategies: strategies } });
  if (!forecast.attacker.canAct) throw new Error('The attacker cannot attack with its current weapon at that range.');

  await spendWholeAction(attackerToken);
  if (cost) await attackerActor.update({ 'system.charge': attacker.derived.charge - cost });
  const { next, roll } = await rollDicePool(diceNeeded(forecast));
  const result = resolveCombat(forecast, {
    attacker: { hp: attacker.currentHP, maxHp: attacker.totals.hp },
    defender: { hp: defender.currentHP, maxHp: defender.totals.hp }
  }, next);
  await applyCombatResult({
    attackerToken, defenderToken, forecast, profiles: { attacker, defender }, result, roll
  });
}

export async function resolveAuthoritativeWait(token: Token, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    await spendWholeAction(token, true);
    await waitAction(token);
  });
}

export async function resolveAuthoritativeTransform(token: Token, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    onBeforeAction(token, requester, true);
    await toggleTransform(token);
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

async function processRequest(userId: string, request: CombatRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing both combatants.');
  }
  const attacker = canvas.tokens.placeables.find(token => token.id === request.attackerId);
  const defender = canvas.tokens.placeables.find(token => token.id === request.defenderId);
  if (!attacker || !defender) throw new Error('One or both combatants are no longer on the scene.');
  await resolveAuthoritativeCombat(attacker, defender, user, request.strategies);
}

async function processTokenAction(userId: string, request: TokenRequest, action: 'Wait' | 'Transform'): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the unit.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The unit is no longer on the scene.');
  if (action === 'Wait') await resolveAuthoritativeWait(token, user);
  else await resolveAuthoritativeTransform(token, user);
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

/** Queue requests on the active GM so concurrent exchanges do not use stale HP. */
export function registerCombatAuthority(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const request = readRequest(message.flags?.[SYSTEM_ID]?.['combatRequest']);
    const wait = readTokenRequest(message.flags?.[SYSTEM_ID]?.['waitRequest']);
    const transform = readTokenRequest(message.flags?.[SYSTEM_ID]?.['transformRequest']);
    const consumable = readConsumableRequest(message.flags?.[SYSTEM_ID]?.['consumableRequest']);
    const skill = readActionSkillRequest(message.flags?.[SYSTEM_ID]?.['actionSkillRequest']);
    if (!request && !wait && !transform && !consumable && !skill) return;
    const label = request ? 'Combat' : wait ? 'Wait' : transform ? 'Transform' : consumable ? 'Consumable' : 'Action skill';
    pendingRequests = pendingRequests.then(async () => {
      try {
        if (request) await processRequest(userId, request);
        else if (wait) await processTokenAction(userId, wait, 'Wait');
        else if (transform) await processTokenAction(userId, transform, 'Transform');
        else if (consumable) await processConsumable(userId, consumable);
        else if (skill) await processActionSkill(userId, skill);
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
      await message.update({ content: `<p>${label} resolved by the active GM.</p>` });
    }).catch(error => {
      console.error('HoL | Could not update combat request:', error);
      ui.notifications?.error('Heroes of Lite: could not update a combat request. Check the combatants before retrying.');
    });
  });
}

async function requestTokenAction(token: Token, action: 'Wait' | 'Transform'): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve actions.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  await ChatMessage.create({
    content: `<p>${action} requested; awaiting the active GM.</p>`,
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { [`${action.toLowerCase()}Request`]: { sceneId: scene.id, attackerId: token.id } } }
  });
}

export async function requestWait(token: Token): Promise<void> {
  return requestTokenAction(token, 'Wait');
}

export async function requestTransform(token: Token): Promise<void> {
  return requestTokenAction(token, 'Transform');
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

/** Ask the active GM to resolve a combat using a server-created, authenticated chat request. */
export async function requestCombat(attacker: Token, defender: Token, strategies: string[] = []): Promise<void> {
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
        combatRequest: { sceneId: scene.id, attackerId: attacker.id, defenderId: defender.id, strategies }
      }
    }
  });
}
