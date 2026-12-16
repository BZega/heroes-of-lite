import { requestSupportTransaction, registerSupportTransactionHandler, type CommerceTransactionRequest } from './commerce.ts';
import { supportLocked } from './automation/supports.ts';
import { withTurnLock } from './combat/turnLock.ts';
import type { SupportRank } from '../types/hol.ts';

function isRank(value: unknown): value is SupportRank {
  return value === 'C' || value === 'B' || value === 'A' || value === 'S';
}

export async function resolveSupportTransaction(request: CommerceTransactionRequest, requester: GameUser): Promise<void> {
  await withTurnLock(async () => {
    if (!request || request.kind !== 'support' || typeof request.id !== 'string' || !request.id || request.id.length > 64
      || typeof request.actorUuid !== 'string' || typeof request.partnerUuid !== 'string') {
      throw new Error('Invalid support request.');
    }
    const actor = await fromUuid(request.actorUuid);
    const partner = await fromUuid(request.partnerUuid);
    if (!(actor instanceof Actor) || actor.type !== 'unit' || !actor.testUserPermission(requester, 'OWNER')
      || game.actors.get(actor.id)?.uuid !== actor.uuid) {
      throw new Error('Choose a world character you control.');
    }
    if (!(partner instanceof Actor) || partner.type !== 'unit' || game.actors.get(partner.id)?.uuid !== partner.uuid
      || !partner.testUserPermission(requester, 'LIMITED')) {
      throw new Error('Choose an accessible world character as a support partner.');
    }
    if (!game.user.isGM && !partner.isOwner) throw new Error('An active GM is required to add a support to another player’s character.');
    if (actor.id === partner.id) throw new Error('A character cannot support itself.');
    const ownRank: unknown = actor.system.supports?.[partner.id];
    const partnerRank: unknown = partner.system.supports?.[actor.id];
    if (ownRank !== undefined && !isRank(ownRank) || partnerRank !== undefined && !isRank(partnerRank)) {
      throw new Error('A support rank is invalid. Ask the GM to correct it.');
    }
    if (ownRank && partnerRank && ownRank !== partnerRank) {
      throw new Error('These characters already have different support ranks. Match their ranks on both sheets.');
    }
    if (ownRank && partnerRank) return;
    if (supportLocked(actor) || supportLocked(partner)) {
      throw new Error('Support partners and ranks are locked for this encounter. Choose them before the next map begins.');
    }
    const rank = ownRank ?? partnerRank ?? 'C';
    const updates = [];
    if (!ownRank) updates.push({ _id: actor.id, [`system.supports.${partner.id}`]: rank });
    if (!partnerRank) updates.push({ _id: partner.id, [`system.supports.${actor.id}`]: rank });
    try {
      await Actor.updateDocuments(updates);
    } catch (error) {
      throw new Error(`The support may have been partially saved. Check both character sheets and retry the drop. ${error instanceof Error ? error.message : String(error)}`);
    }
    if (actor.system.supports?.[partner.id] !== rank || partner.system.supports?.[actor.id] !== rank) {
      throw new Error('The support was only partially saved. Check both character sheets and retry the drop.');
    }
  });
}

export function registerSupportTransactions(): void {
  registerSupportTransactionHandler(resolveSupportTransaction);
}

export async function addMutualSupport(actor: Actor, partner: Actor): Promise<void> {
  if (!actor.isOwner) throw new Error('You do not control this character.');
  if (!game.users.activeGM && partner.isOwner) {
    await resolveSupportTransaction({ id: foundry.utils.randomID(), kind: 'support',
      actorUuid: actor.uuid, partnerUuid: partner.uuid }, game.user);
  } else {
    await requestSupportTransaction(actor, partner.uuid);
  }
}
