import { SYSTEM_ID } from '../constants.ts';
import { buildUnitProfile, STAT_FLOOR } from '../rules.ts';
import type { DerivedStats, EquippedWeapon, StatBlock } from '../../types/hol.ts';
import { isStabilizing, knockoutState, knockoutUpdate } from '../optionalRules.ts';
import { choosePerformStats, readPerformStats } from '../perform.ts';
import { slugForSkill } from '../skills.ts';
import { combatArtCost } from '../combat/techniques.ts';
import { isMapObjectKind, readMapObject } from '../mapObjects/state.ts';
import { mapObjectImage } from '../mapObjects/objects.ts';
import { readDeferredKOState, reviewForACause } from '../personalSkills.ts';
import { divisionHealingBlocked } from '../combat/bosses.ts';
import { supportUpdateError } from '../automation/supports.ts';

export function pointUpdate(
  system: Record<string, any>, changes: Record<string, any>
): { error: string | null; levelDeficit: boolean | null } {
  const value = (path: string): unknown => {
    if (Object.hasOwn(changes, path)) return changes[path];
    return path.split('.').reduce<unknown>((current, key) =>
      current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, changes);
  };
  const currentLevel = Number(system.level) || 1;
  const nextLevel = Number(value('system.level') ?? currentLevel);
  const combatKeys = Object.keys(STAT_FLOOR) as (keyof StatBlock)[];
  const combatSpent = (next: boolean): number => combatKeys.reduce((total, key) => {
    const old = Number(system.stats?.[key] ?? STAT_FLOOR[key]);
    return total + Number((next ? value(`system.stats.${key}`) : undefined) ?? old) - STAT_FLOOR[key];
  }, 0);
  const nonCombatKeys = ['strength', 'intellect', 'perception', 'charisma'];
  const nonCombatSpent = (next: boolean): number => nonCombatKeys.reduce((total, key) => {
    const old = Number(system.nonCombat?.[key] ?? 0);
    return total + Number((next ? value(`system.nonCombat.${key}`) : undefined) ?? old);
  }, 0);
  const oldCombat = combatSpent(false);
  const nextCombat = combatSpent(true);
  const nextNonCombat = nonCombatSpent(true);
  if (nextCombat > oldCombat && nextCombat > 12 + (nextLevel - 1) * 3) {
    return { error: 'Not enough unspent combat points.', levelDeficit: null };
  }
  if (nextNonCombat > nonCombatSpent(false) && nextNonCombat > 6) {
    return { error: 'Not enough unallocated non-combat points.', levelDeficit: null };
  }
  const remaining = 12 + (nextLevel - 1) * 3 - nextCombat;
  return { error: null, levelDeficit: remaining >= 0 ? false : nextLevel < currentLevel ? true : null };
}

/**
 * Actor subclass for Heroes of Lite.
 *
 * Derivation lives in the DataModel's `prepareDerivedData`, so these helpers are
 * read-only conveniences that spare callers from reaching into `system` directly.
 */
export default class HeroesOfLiteActor extends Actor {
  override async _preCreate(data: Record<string, any>, options: Record<string, unknown>, user: GameUser): Promise<boolean | void> {
    const result = await super._preCreate(data, options, user);
    if (result === false || data.type !== 'mapObject') return result;
    if (!user.isGM) {
      ui.notifications.error('Only the GM may create map objects.');
      return false;
    }
    const kind = data.system?.kind ?? 'wall';
    if (!isMapObjectKind(kind)) throw new Error('Choose a valid map object type.');
    const image = mapObjectImage(kind, data.system?.terrainKey);
    const generic = (src: unknown): boolean => !src || src === 'icons/svg/mystery-man.svg';
    const updates: Record<string, unknown> = {
      'prototypeToken.actorLink': false, 'prototypeToken.disposition': 0, 'prototypeToken.sight.enabled': false,
      'prototypeToken.displayBars': kind === 'wall' ? 30 : 0,
      'prototypeToken.bar1.attribute': kind === 'wall' ? 'resources.hp' : null
    };
    if (generic(data.img)) updates.img = image;
    if (generic(data.prototypeToken?.texture?.src)) updates['prototypeToken.texture.src'] = generic(data.img) ? image : data.img;
    this.updateSource(updates);
  }

  override async _preUpdate(changes: Record<string, any>, options: Record<string, unknown>, user: GameUser): Promise<boolean | void> {
    if (this.type === 'mapObject') {
      if (!user.isGM) {
        ui.notifications.error('Only the GM may configure map objects.');
        return false;
      }
      const current = readMapObject(this);
      const next = readMapObject({ type: this.type, system: foundry.utils.mergeObject(this.system.toObject(),
        foundry.utils.expandObject(changes).system ?? {}) });
      if (this.token && next.kind !== current.kind) throw new Error('Create a new map object to change its type after placement.');
      if (current.resources.hp.value === 0 && next.wallIds !== current.wallIds) throw new Error('Repair the object before changing its linked walls.');
      if (next.kind !== current.kind || next.terrainKey !== current.terrainKey) {
        const previousImage = mapObjectImage(current.kind, current.terrainKey);
        const image = mapObjectImage(next.kind, next.terrainKey);
        if (!Object.hasOwn(changes, 'img') && this.img === previousImage) changes.img = image;
        if (!this.token && this.prototypeToken?.texture.src === previousImage) changes['prototypeToken.texture.src'] = image;
        if (next.kind !== current.kind && !this.token) {
          changes['prototypeToken.displayBars'] = next.kind === 'wall' ? 30 : 0;
          changes['prototypeToken.bar1.attribute'] = next.kind === 'wall' ? 'resources.hp' : null;
        }
      }
    }
    if (this.type === 'unit') {
      const supportError = supportUpdateError(this, changes);
      if (supportError) {
        ui.notifications.error(supportError);
        return false;
      }
      const read = (path: string): unknown => Object.hasOwn(changes, path) ? changes[path]
        : path.split('.').reduce<unknown>((object, key) =>
          object && typeof object === 'object' ? (object as Record<string, unknown>)[key] : undefined, changes);
      if (!user.isGM && (read('system') === null || ['temp', 'bonuses'].some(key => read(`system.${key}`) !== undefined
        || read(`system.-=${key}`) !== undefined
        || Object.keys(changes).some(path => path.startsWith(`system.${key}.`))))) {
        ui.notifications.error('Only the GM may manually change temporary or bonus stats.');
        return false;
      }
      const permissions = read(`flags.${SYSTEM_ID}.creationPermissions`);
      const offlineCommerce = options.holOfflineCommerce === true && !user.isGM
        && user.id === game.user.id && !game.users.activeGM;
      if (!user.isGM && (read('flags') === null || read(`flags.${SYSTEM_ID}`) === null
        || read(`flags.-=${SYSTEM_ID}`) !== undefined || ['refineRewards', ...(!offlineCommerce ? ['commerceReceipts'] : []), 'boss', 'divisionCopy', 'divisionGroup', 'divisionPending', 'deferredKO', 'huntersGrasp'].some(key =>
          read(`flags.${SYSTEM_ID}.${key}`) !== undefined || read(`flags.${SYSTEM_ID}.-=${key}`) !== undefined
          || Object.keys(changes).some(path => path.startsWith(`flags.${SYSTEM_ID}.${key}.`))))) {
        ui.notifications.error('Only the GM may change protected system state.');
        return false;
      }
      const slots = read('system.skills') ?? (read(`flags.${SYSTEM_ID}.performStats`) !== undefined ? this.system.skills : undefined);
      if (Array.isArray(slots)) {
        const embedded = Array.isArray(changes.items) ? changes.items : [];
        const hasPerform = slots.some(id => {
          const item = this.items.get(id) ?? embedded.find((item: Record<string, unknown>) => item._id === id);
          return item && slugForSkill(item) === 'perform';
        });
        if (hasPerform) {
          let selected = read(`flags.${SYSTEM_ID}.performStats`) ?? this.flags?.[SYSTEM_ID]?.performStats;
          if (selected == null) {
            selected = await choosePerformStats();
            if (!selected) return false;
          }
          foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.performStats`, readPerformStats(selected));
          const proposed = this.clone(foundry.utils.expandObject(changes), { keepId: true });
          const maximum = buildUnitProfile(proposed).totals.hp;
          if (Number(proposed.system.resources.hp.value) > maximum) {
            foundry.utils.setProperty(changes, 'system.resources.hp.value', maximum);
          }
        } else if (this.flags?.[SYSTEM_ID]?.performStats != null) {
          foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.performStats`, null);
        }
      }
      if (!user.isGM && (permissions !== undefined
        || Object.keys(changes).some(key => key.startsWith(`flags.${SYSTEM_ID}.creationPermissions.`))
        || read(`flags.${SYSTEM_ID}.-=creationPermissions`) !== undefined
        || read(`flags.${SYSTEM_ID}.knockout`) !== undefined
        || read(`flags.${SYSTEM_ID}.-=knockout`) !== undefined
        || Object.keys(changes).some(key => key.startsWith(`flags.${SYSTEM_ID}.knockout.`)))) {
        ui.notifications.error('Only the GM may change optional-rule permissions.');
        return false;
      }
      if (!user.isGM
        && (read(`flags.${SYSTEM_ID}.creationComplete`) !== undefined
          || read(`flags.${SYSTEM_ID}.-=creationComplete`) !== undefined)) {
        ui.notifications.error('Only the GM may record or reset starting grant receipts.');
        return false;
      }
      if (this.flags?.[SYSTEM_ID]?.['creationComplete'] && read(`flags.${SYSTEM_ID}.creationComplete`) === true && changes.items) {
        ui.notifications.error('Starting grants cannot be claimed again.');
        return false;
      }
      const hp = read('system.resources.hp.value');
      if (typeof hp === 'number') {
        const boss = this.flags?.[SYSTEM_ID]?.boss as Record<string, unknown> | undefined;
        const oldMarkers = boss?.markers;
        const bossChanges = read(`flags.${SYSTEM_ID}.boss`) as { markers?: unknown } | undefined;
        const nextMarkers = read(`flags.${SYSTEM_ID}.boss.markers`) ?? bossChanges?.markers;
        const markerResetCandidate = options.holMarkerReset === true && user.isGM && game.user?.isGM
          && Number.isInteger(oldMarkers) && Number(oldMarkers) > 0
          && Number.isInteger(nextMarkers) && nextMarkers === Number(oldMarkers) - 1;
        const markerReset = !!markerResetCandidate && hp === buildUnitProfile(this.clone({
          flags: { [SYSTEM_ID]: { boss: { ...boss, markers: nextMarkers } } }
        }, { keepId: true })).totals.hp;
        if (!markerReset && hp > Number(this.system.resources.hp.value) && divisionHealingBlocked(this)) {
          throw new Error('Divide prevents healing while a copy remains on the battlefield.');
        }
        const state = knockoutState(this);
        if (!markerReset && hp > 0 && state && !this.flags?.[SYSTEM_ID]?.deferredKO && !isStabilizing(this)) {
          ui.notifications.warn(state.removed ? 'This unit has been removed from the party.' : 'Stabilize the unit before restoring HP.');
          return false;
        }
        const reviewed = user.isGM && options.holForACauseReviewed === true;
        const proposed = read(`flags.${SYSTEM_ID}.deferredKO`);
        if (reviewed && proposed != null && !readDeferredKOState(proposed)) {
          throw new Error('Invalid deferred KO state.');
        }
        let deferred = reviewed && !!readDeferredKOState(proposed);
        if (!reviewed && hp <= 0 && Number(this.system.resources.hp.value) > 0) {
          const clock = await reviewForACause(this);
          if (clock) {
            deferred = true;
            foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.deferredKO`, clock);
          }
        }
        if (hp > 0 && (this.flags?.[SYSTEM_ID]?.deferredKO || deferred) && !(reviewed && deferred)) {
          foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.deferredKO`, null);
          deferred = false;
        }
        const next = deferred ? null : knockoutUpdate(this, hp);
        if (next) foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.knockout`, next);
      }
      const result = pointUpdate(this.system, changes);
      if (result.error) {
        ui.notifications?.warn(result.error);
        return false;
      }
      if (result.levelDeficit !== null
        && Boolean(this.flags?.[SYSTEM_ID]?.['levelPointDeficit']) !== result.levelDeficit) {
        foundry.utils.setProperty(changes, `flags.${SYSTEM_ID}.levelPointDeficit`, result.levelDeficit);
      }
    }
    return super._preUpdate(changes, options, user);
  }

  /** Combat stat totals including bonuses, temporary gains and terrain. */
  get totals(): StatBlock {
    return this.system.totals ?? {};
  }

  /** Calculated combat figures. Never edit these. */
  get derived(): DerivedStats {
    return this.system.derived ?? {};
  }

  /** Traits from movement type, equipped weapon and free text. */
  get traits(): string[] {
    return this.system.traits ?? [];
  }

  /** The weapon this unit fights with. */
  get equippedWeapon(): Item | null {
    const id = this.system.inventory?.equipped;
    const item = id ? this.items.get(id) : null;
    return item?.type === 'weapon' ? item : null;
  }

  /** Skills in slot order, with empty slots removed. */
  get skills(): Item[] {
    return ((this.system.skills ?? []) as (string | null)[])
      .map(id => (id ? this.items.get(id) : null))
      .filter((item): item is Item => item?.type === 'skill');
  }

  /** Combat Arts this unit could pay for right now. */
  get affordableCombatArts(): Item[] {
    const profile = buildUnitProfile(this);
    return this.skills.filter(skill => skill.system.isCombatArt
      && combatArtCost(profile, Number(skill.system.requiredCharge))
        + (skill.system.tags?.includes('variable:X') ? 1 : 0) <= profile.derived.charge);
  }

  /** Hit points remaining. */
  get hp(): number {
    return this.system.resources.hp.value;
  }

  /** Apply damage or healing, clamped to the unit's maximum. */
  async applyDamage(amount: number): Promise<this> {
    const max = this.totals.hp ?? this.system.stats.hp;
    const value = Math.clamp(this.hp - amount, 0, max);
    return this.update({ 'system.resources.hp.value': value });
  }

  /** Spend Charge, refusing if the unit cannot afford it. */
  async spendCharge(cost: number): Promise<boolean> {
    if (cost > this.system.charge) return false;
    await this.update({ 'system.charge': this.system.charge - cost });
    return true;
  }

  /** Seeded documents carry the authored id so references survive re-imports. */
  get sourceId(): string | null {
    return (this.getFlag(SYSTEM_ID, 'sourceId') as string | undefined) ?? null;
  }
}

export type { EquippedWeapon };
