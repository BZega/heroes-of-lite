import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { queueTokenTerrain } from '../automation/terrain.ts';
import { tokenDocumentDistance } from './apply.ts';
import { alliedTypes, onBeforeAction } from './skillLifecycle.ts';
import { phaseState, unitPhase } from './phaseState.ts';
import { rescueState, isCarried } from './rescueState.ts';
import { rescueTurnKey } from './rescue.ts';
import { movementState } from './movement.ts';
import { withTurnLock } from './turnLock.ts';
import { adjacentPoints, landingError, PlacementError, validatePlacements } from './placement.ts';
import type { SkillPlacement } from './placement.ts';
import { isLivingProfile } from '../personalSkills.ts';

export const ACTION_MOVEMENTS = ['shove', 'smite', 'reposition', 'draw-back', 'pivot', 'swap'] as const;
export const POST_MOVEMENTS = ['hit-and-run', 'lunge', 'knock-back', 'drag-back'] as const;
export const TELEPORT_MOVEMENTS = ['escape-route', 'wings-of-mercy', 'guidance'] as const;
export type PostMovement = typeof POST_MOVEMENTS[number];

export function isPostMovement(key: string): key is PostMovement {
  return POST_MOVEMENTS.some(value => value === key);
}

function passive(token: TokenDocument, key: string): boolean {
  return buildUnitProfile(token.actor!, { weaponTags }).skillList.some(skill => skill.type === 'passive' && skill.key === key);
}

export function movementAllies(a: TokenDocument, b: TokenDocument): boolean {
  const first = unitPhase(game.combat, a);
  const second = unitPhase(game.combat, b);
  return first && second ? alliedTypes(first.slice(6), second.slice(6)) : a.disposition === b.disposition;
}

const approved = new WeakMap<TokenDocument, Point>();
export function isSkillPlacement(token: TokenDocument, destination: Point): boolean {
  const point = approved.get(token);
  return !!game.users.activeGM?.isSelf && !!point && point.x === destination.x && point.y === destination.y;
}

export interface SkillMovementPlan {
  placements: SkillPlacement[];
  transitThrough: string[];
  teleport?: boolean;
}

function assertPlan(source: TokenDocument, plan: SkillMovementPlan): void {
  for (const { token } of plan.placements) {
    const profile = buildUnitProfile(token.actor!, { weaponTags });
    if (token.id === source.id && profile.status.blocksMove) throw new PlacementError('A Shocked unit cannot move itself.');
    if (token.id !== source.id && !movementAllies(source, token)
      && profile.skillList.some(skill => skill.type === 'passive' && (skill.tags.includes('immune:forcedMovement')
        || ['gm.stalwart-guard', 'stalwart-guard'].includes(skill.key)))) {
      throw new PlacementError(`${token.name} cannot be moved by an opponent's skill (Stalwart Guard).`);
    }
  }
  validatePlacements(plan.placements, plan.transitThrough, plan.teleport);
}

export async function applySkillMovement(source: TokenDocument, plan: SkillMovementPlan, budget?: Record<string, unknown>): Promise<void> {
  if (!game.users.activeGM?.isSelf) throw new Error('Only the active GM can resolve skill movement.');
  assertPlan(source, plan);
  const scene = source.parent;
  if (!scene) throw new Error('The unit must be on a scene.');
  const updates = plan.placements.map(({ token, path }) => {
    const point = path.at(-1)!;
    const object = canvas?.tokens?.placeables.find(entry => entry.document.uuid === token.uuid);
    const state = object ? movementState(object) : null;
    const previous = state?.budget;
    const next = token.id === source.id && budget ? budget : previous;
    let movement: Record<string, unknown> | undefined;
    if (previous && next && (previous.origin || budget)) {
      const start = { x: token.x, y: token.y, elevation: token.elevation };
      const history = previous.path ?? (!previous.origin && !previous.used && !previous.canterUsed ? [start] : undefined);
      const last = history?.at(-1);
      const recorded = last && last.x === start.x && last.y === start.y
        ? [...history!, ...path.slice(1).map(step => ({ ...step, elevation: token.elevation }))] : undefined;
      if (recorded && recorded.length > 20000) throw new Error('Movement history is too long to record.');
      movement = { ...next, displaced: true, ...(recorded ? { path: recorded } : {}) };
      if (!recorded) delete movement.path;
    }
    return { _id: token.id, x: point.x, y: point.y,
      ...(movement || token.id === source.id && budget ? { [`flags.${SYSTEM_ID}.movement`]: movement ?? budget } : {}) };
  });
  try {
    for (const { token, path } of plan.placements) approved.set(token, path.at(-1)!);
    const changed = await scene.updateEmbeddedDocuments('Token', updates, { movement: false });
    if (changed.length !== updates.length) throw new Error('Skill movement was interrupted. The GM must check positions and spent actions before retrying.');
  } finally { for (const { token } of plan.placements) approved.delete(token); }
  for (const { token } of plan.placements) await queueTokenTerrain(token);
}

function directions(source: TokenDocument, target: TokenDocument): Point[] {
  const size = source.parent!.grid.size;
  const dx = Math.sign(target.x + target.width * size / 2 - source.x - source.width * size / 2);
  const dy = Math.sign(target.y + target.height * size / 2 - source.y - source.height * size / 2);
  return [...(dx ? [{ x: dx, y: 0 }] : []), ...(dy ? [{ x: 0, y: dy }] : [])];
}

function placement(token: TokenDocument, dx: number, dy: number, spaces = 1): SkillPlacement {
  const size = token.parent!.grid.size;
  return { token, path: Array.from({ length: spaces + 1 }, (_, step) =>
    ({ x: token.x + dx * size * step, y: token.y + dy * size * step })) };
}

function requirePair(source: TokenDocument, target: TokenDocument): void {
  if (source.actor?.type !== 'unit' || target.actor?.type !== 'unit'
    || !source.parent || source.parent.id !== target.parent?.id || source.actor.uuid === target.actor.uuid) {
    throw new Error('Choose a different unit on the same scene.');
  }
  if (isCarried(source) || isCarried(target)) throw new Error('Carried units are not on the battlefield.');
}

export function planActionMovement(source: TokenDocument, target: TokenDocument, key: string): SkillMovementPlan {
  requirePair(source, target);
  if (!ACTION_MOVEMENTS.some(value => value === key)) throw new Error('That movement action is not supported.');
  if (!movementAllies(source, target) || tokenDocumentDistance(source, target) !== 1) throw new Error('Target an adjacent ally.');
  const size = source.parent!.grid.size;
  const direction = target.x >= source.x + source.width * size ? { x: 1, y: 0 }
    : source.x >= target.x + target.width * size ? { x: -1, y: 0 }
    : target.y >= source.y + source.height * size ? { x: 0, y: 1 } : { x: 0, y: -1 };
  const { x, y } = direction;
  let placements: SkillPlacement[];
  if (key === 'shove' || key === 'smite') placements = [placement(target, x, y, key === 'smite' ? 2 : 1)];
  else if (key === 'draw-back') placements = [placement(source, -x, -y), placement(target, -x, -y)];
  else if (key === 'swap') placements = [
    { token: source, path: [{ x: source.x, y: source.y }, { x: target.x, y: target.y }] },
    { token: target, path: [{ x: target.x, y: target.y }, { x: source.x, y: source.y }] }
  ];
  else {
    const mover = key === 'pivot' ? source : target;
    const anchor = key === 'pivot' ? target : source;
    const sign = key === 'pivot' ? 1 : -1;
    const end = { x: x ? (sign * x > 0 ? anchor.x + anchor.width * size : anchor.x - mover.width * size) : mover.x,
      y: y ? (sign * y > 0 ? anchor.y + anchor.height * size : anchor.y - mover.height * size) : mover.y };
    const steps = Math.round((Math.abs(end.x - mover.x) + Math.abs(end.y - mover.y)) / size);
    placements = [placement(mover, Math.sign(end.x - mover.x), Math.sign(end.y - mover.y), steps)];
  }
  const plan = { placements, transitThrough: [source.id, target.id] };
  try { assertPlan(source, plan); }
  catch (error) {
    if (key !== 'smite' || !(error instanceof PlacementError)) throw error;
    plan.placements = [placement(target, x, y)];
    assertPlan(source, plan);
  }
  return plan;
}

export function teleportDestinations(source: TokenDocument, target: TokenDocument, key: string): Point[] {
  requirePair(source, target);
  if (!movementAllies(source, target)) throw new Error('Target an allied unit.');
  const profile = buildUnitProfile(source.actor!, { weaponTags });
  const ally = buildUnitProfile(target.actor!, { weaponTags, rescuing: !!rescueState(target).carrying });
  if (!isLivingProfile(profile) || !isLivingProfile(ally)) throw new Error('Both units must be alive.');
  const sourceObject = canvas?.tokens?.placeables.find(token => token.document.uuid === source.uuid);
  if (!sourceObject) throw new Error('View the moving unit on the active scene.');
  const movement = movementState(sourceObject);
  if (!movement.tracked || movement.reason || movement.remaining <= 0 || movement.canter) {
    throw new Error(movement.reason || 'Use this skill before spending all movement or using actions.');
  }
  if (key === 'guidance') {
    if (!['infantry', 'armor'].includes(profile.movementType) || !passive(target, 'guidance')
      || tokenDocumentDistance(source, target) > ally.derived.move) throw new Error('Guidance requires an Infantry/Armor ally within the provider\'s Movement range.');
  } else {
    if (!TELEPORT_MOVEMENTS.some(value => value === key) || !passive(source, key)) throw new Error('That movement passive is not equipped.');
    if (key === 'escape-route' && profile.currentHP > profile.totals.hp / 2) throw new Error('Escape Route requires the user to have half HP or less.');
    if (key === 'wings-of-mercy' && ally.currentHP > ally.totals.hp / 2) throw new Error('Wings of Mercy requires the ally to have half HP or less.');
  }
  return adjacentPoints(target, source).filter(point => !landingError(source, point));
}

export function guidanceAvailable(source: TokenDocument): boolean {
  const profile = buildUnitProfile(source.actor!, { weaponTags });
  return ['infantry', 'armor'].includes(profile.movementType) && Array.from(source.parent?.tokens ?? []).some(target =>
    target.id !== source.id && target.actor?.type === 'unit' && !isCarried(target) && passive(target, 'guidance')
    && isLivingProfile(buildUnitProfile(target.actor!, { weaponTags })) && movementAllies(source, target)
    && tokenDocumentDistance(source, target) <= buildUnitProfile(target.actor!, { weaponTags, rescuing: !!rescueState(target).carrying }).derived.move);
}

interface PendingMovement {
  id: string;
  turnKey: string;
  foeId: string;
  skills: PostMovement[];
  userId?: string;
}

export function pendingMovement(source: TokenDocument): PendingMovement | null {
  const value = source.flags?.[SYSTEM_ID]?.postCombatMovement;
  if (value == null) return null;
  if (typeof value !== 'object') throw new Error('Invalid post-combat movement state; the GM must correct the flag.');
  const data = value as Record<string, unknown>;
  if (typeof data.id !== 'string' || typeof data.turnKey !== 'string' || typeof data.foeId !== 'string'
    || !Array.isArray(data.skills) || !data.skills.every(key => typeof key === 'string' && isPostMovement(key))
    || new Set(data.skills).size !== data.skills.length
    || (data.userId !== undefined && typeof data.userId !== 'string')) throw new Error('Invalid post-combat movement state; the GM must correct the flag.');
  if (data.turnKey !== rescueTurnKey(source) || !data.skills.length) return null;
  return { id: data.id, turnKey: data.turnKey, foeId: data.foeId, skills: data.skills, userId: data.userId };
}

export async function offerPostCombatMovement(source: TokenDocument, foe: TokenDocument, choices: string[], userId = game.user.id): Promise<void> {
  const skills = choices.filter(isPostMovement);
  if (!skills.length && source.flags?.[SYSTEM_ID]?.postCombatMovement == null) return;
  const alive = isLivingProfile(buildUnitProfile(source.actor!, { weaponTags }));
  await source.setFlag(SYSTEM_ID, 'postCombatMovement', skills.length && alive
    ? { id: crypto.randomUUID(), turnKey: rescueTurnKey(source), foeId: foe.id, skills, userId } : null);
}

export function postMovementPlans(source: TokenDocument, target: TokenDocument, key: PostMovement): SkillMovementPlan[] {
  requirePair(source, target);
  return directions(source, target).map(({ x, y }) => {
    let placements: SkillPlacement[];
    if (key === 'hit-and-run') placements = [placement(source, -x, -y)];
    else if (key === 'knock-back') placements = [placement(target, x, y)];
    else if (key === 'drag-back') placements = [placement(source, -x, -y), placement(target, -x, -y)];
    else {
      const step = placement(source, x, y);
      const end = step.path.at(-1)!;
      const size = source.parent!.grid.size;
      const overlaps = end.x < target.x + target.width * size && end.x + source.width * size > target.x
        && end.y < target.y + target.height * size && end.y + source.height * size > target.y;
      placements = overlaps ? [step, { token: target, path: [{ x: target.x, y: target.y }, { x: source.x, y: source.y }] }] : [step];
    }
    return { placements, transitThrough: [source.id, target.id] };
  });
}

export function postMovementOptions(source: TokenDocument, target: TokenDocument, key: PostMovement): {
  option: number; plan: SkillMovementPlan; reason: string;
}[] {
  return postMovementPlans(source, target, key).map((plan, option) => {
    try { assertPlan(source, plan); return { option, plan, reason: '' }; }
    catch (error) {
      if (!(error instanceof PlacementError)) throw error;
      return { option, plan, reason: error.message };
    }
  });
}

export interface MovementSkillRequest {
  kind: 'teleport' | 'postCombat';
  key: string;
  targetId: string | null;
  destination?: Point;
  option?: number;
  pendingId?: string;
  turnKey: string;
}

export async function resolveMovementSkill(token: Token, request: MovementSkillRequest, requester: GameUser): Promise<void> {
  return withTurnLock(async () => {
    if (request.turnKey !== rescueTurnKey(token.document)) throw new Error('The encounter turn changed. Retry the movement skill.');
    onBeforeAction(token, requester, request.kind === 'teleport', request.kind === 'postCombat');
    if (request.kind === 'postCombat' && game.combat && !phaseState(game.combat)
      && game.combat?.combatant?.token?.uuid !== token.document.uuid) throw new Error('Resolve post-combat movement during this unit\'s turn.');
    let plan: SkillMovementPlan;
    let budget: Record<string, unknown> | undefined;
    let pending: PendingMovement | null = null;
    if (request.kind === 'teleport') {
      const target = Array.from(token.document.parent!.tokens).find(other => other.id === request.targetId);
      if (!target || (!requester.isGM && !Array.from(requester.targets).some(other => other.id === target.id))) throw new Error('Target the ally before using a movement passive.');
      const choices = teleportDestinations(token.document, target, request.key);
      if (!request.destination || !choices.some(point => point.x === request.destination!.x && point.y === request.destination!.y)) throw new Error('Choose a free, passable adjacent destination.');
      plan = { placements: [{ token: token.document, path: [{ x: token.document.x, y: token.document.y }, request.destination] }],
        transitThrough: [], teleport: true };
      const state = movementState(token);
      budget = { ...state.budget!,
        origin: state.budget!.origin ?? { x: token.document.x, y: token.document.y, elevation: token.document.elevation },
        used: state.total };
    } else {
      pending = pendingMovement(token.document);
      if (!pending || request.pendingId !== pending.id) throw new Error('That post-combat movement window has ended.');
      if (request.key === 'skip') { await token.document.setFlag(SYSTEM_ID, 'postCombatMovement', null); return; }
      if (!isPostMovement(request.key) || !pending.skills.includes(request.key)) throw new Error('Declare this Strategy before initiating combat; each can be resolved once.');
      const foe = Array.from(token.document.parent!.tokens).find(other => other.id === pending!.foeId);
      if (!foe) throw new Error('The combat opponent is no longer on the scene.');
      if (passive(token.document, 'nihil') || passive(foe, 'nihil')) throw new Error('Nihil prevents Strategy skills.');
      plan = postMovementPlans(token.document, foe, request.key)[request.option ?? 0]!;
      if (!plan) throw new Error('Choose a valid movement direction.');
    }
    await applySkillMovement(token.document, plan, budget);
    if (pending) await token.document.setFlag(SYSTEM_ID, 'postCombatMovement', {
      ...pending, skills: pending.skills.filter(key => key !== request.key)
    });
    const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await ChatMessage.create({ content: `<p><strong>${escape(token.name)}</strong> used ${escape(request.key.replace(/-/g, ' '))}.</p>` });
  });
}
