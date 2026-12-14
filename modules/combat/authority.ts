import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { applyCombatResult, diceNeeded, rollDicePool, tokenDistance } from './apply.ts';
import { buildForecast, resolveCombat } from './engine.ts';
import { availableWholeAction, spendWholeAction } from './actionState.ts';
import { waitAction } from './actions.ts';
import { withTurnLock } from './turnLock.ts';

interface CombatRequest {
  sceneId: string;
  attackerId: string;
  defenderId: string;
}

interface WaitRequest {
  sceneId: string;
  attackerId: string;
}

let pendingRequests = Promise.resolve();

function readRequest(value: unknown): CombatRequest | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.sceneId !== 'string' || !data.sceneId
    || typeof data.attackerId !== 'string' || !data.attackerId
    || typeof data.defenderId !== 'string' || !data.defenderId) return null;
  return { sceneId: data.sceneId, attackerId: data.attackerId, defenderId: data.defenderId };
}

/** Rebuild the exchange from the GM's current documents, never from client-supplied results. */
export async function resolveAuthoritativeCombat(
  attackerToken: Token, defenderToken: Token, requester: GameUser
): Promise<void> {
  return withTurnLock(() => resolveCombatLocked(attackerToken, defenderToken, requester));
}

async function resolveCombatLocked(attackerToken: Token, defenderToken: Token, requester: GameUser): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve combat.');
  const attackerActor = attackerToken.actor;
  const defenderActor = defenderToken.actor;
  if (!attackerActor || attackerActor.type !== 'unit' || !defenderActor || defenderActor.type !== 'unit') {
    throw new Error('Both combatants must be units.');
  }
  if (attackerToken.id === defenderToken.id) throw new Error('A unit cannot attack itself.');
  if (!attackerActor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control the attacking unit.');
  if (!requester.isGM && !Array.from(requester.targets).some(token => token.id === defenderToken.id)) {
    throw new Error('Target the defending unit before attacking.');
  }
  availableWholeAction(attackerToken);

  const attacker = buildUnitProfile(attackerActor, { weaponTags });
  const defender = buildUnitProfile(defenderActor, { weaponTags });
  const forecast = buildForecast({ attacker, defender, distance: tokenDistance(attackerToken, defenderToken) });
  if (!forecast.attacker.canAct) throw new Error('The attacker cannot attack with its current weapon at that range.');

  await spendWholeAction(attackerToken);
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
    if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve actions.');
    if (!token.actor || token.actor.type !== 'unit') throw new Error('The acting token must be a unit.');
    if (!token.actor.testUserPermission(requester, 'OWNER')) throw new Error('You do not control this unit.');
    if (buildUnitProfile(token.actor, { weaponTags }).currentHP <= 0) throw new Error('A defeated unit cannot act.');
    await spendWholeAction(token, true);
    await waitAction(token);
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
  await resolveAuthoritativeCombat(attacker, defender, user);
}

async function processWait(userId: string, request: WaitRequest): Promise<void> {
  const user = game.users.get(userId);
  if (!user) throw new Error('The requesting user was not found.');
  if (!canvas?.scene || canvas.scene.id !== request.sceneId || !canvas.tokens) {
    throw new Error('The active GM must view the scene containing the unit.');
  }
  const token = canvas.tokens.placeables.find(entry => entry.id === request.attackerId);
  if (!token) throw new Error('The unit is no longer on the scene.');
  await resolveAuthoritativeWait(token, user);
}

/** Queue requests on the active GM so concurrent exchanges do not use stale HP. */
export function registerCombatAuthority(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    if (!game.users.activeGM?.isSelf) return;
    const request = readRequest(message.flags?.[SYSTEM_ID]?.['combatRequest']);
    const rawWait = message.flags?.[SYSTEM_ID]?.['waitRequest'];
    const wait = rawWait && typeof rawWait === 'object'
      && typeof (rawWait as Record<string, unknown>).sceneId === 'string'
      && typeof (rawWait as Record<string, unknown>).attackerId === 'string'
      ? rawWait as WaitRequest : null;
    if (!request && !wait) return;
    pendingRequests = pendingRequests.then(async () => {
      try {
        if (request) await processRequest(userId, request);
        else if (wait) await processWait(userId, wait);
      } catch (error) {
        const label = request ? 'Combat' : 'Wait';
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
      await message.update({ content: request ? '<p>Combat resolved by the active GM.</p>' : '<p>Wait resolved by the active GM.</p>' });
    }).catch(error => {
      console.error('HoL | Could not update combat request:', error);
      ui.notifications?.error('Heroes of Lite: could not update a combat request. Check the combatants before retrying.');
    });
  });
}

export async function requestWait(token: Token): Promise<void> {
  const gm = game.users.activeGM;
  if (!gm) throw new Error('An active GM is required to resolve actions.');
  if (!token.actor?.isOwner) throw new Error('You do not control that unit.');
  const scene = token.document.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  await ChatMessage.create({
    content: '<p>Wait requested; awaiting the active GM.</p>',
    whisper: [gm.id, game.user.id],
    flags: { [SYSTEM_ID]: { waitRequest: { sceneId: scene.id, attackerId: token.id } } }
  });
}

/** Ask the active GM to resolve a combat using a server-created, authenticated chat request. */
export async function requestCombat(attacker: Token, defender: Token): Promise<void> {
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
        combatRequest: { sceneId: scene.id, attackerId: attacker.id, defenderId: defender.id }
      }
    }
  });
}
