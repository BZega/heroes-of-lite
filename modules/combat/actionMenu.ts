/**
 * The per-unit action picker. One window, one click per decision: pick an action,
 * the system works out whether it is legal and rolls whatever it needs.
 */

import { SYSTEM_ID, appTemplate } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { canEquipWeapon } from '../skills.ts';
import HolCombatForecast from './forecast.ts';
import { tokenDistance } from './apply.ts';
import { hasTransformationWeapon, useConsumable, validateTransform } from './actions.ts';
import { promptStaffEffect } from './staff.ts';
import { confirmTransform, requestCombat, requestActionSkill, requestConsumable, requestEquipment, requestWait, requestRescue, requestMovementSkill, requestMovementReset } from './authority.ts';
import { berserkTargets } from './berserk.ts';
import { skillKey, supportedActionSkills } from './actionSkills.ts';
import { phaseState } from './phaseState.ts';
import { availableWholeAction } from './actionState.ts';
import { gmMovementOverride, movementResetReason, movementState, toggleMovementOverride } from './movement.ts';
import { carriedUnit } from './rescueState.ts';
import { rescueDropSpaces, rescueTurnKey, validateRescueAction } from './rescue.ts';
import { guidanceAvailable, pendingMovement, TELEPORT_MOVEMENTS, teleportDestinations } from './skillMovement.ts';
import { boardCombatContext } from './boardSkills.ts';
import type { CombatContext } from '../../types/hol.ts';
import { promptPostCombatMovement } from './movementPrompt.ts';
import type { MovementSkillRequest } from './skillMovement.ts';
import { requestStabilize } from '../optionalRules.ts';
import { choosePerformStats } from '../perform.ts';
import { buildForecast } from './engine.ts';
import { availableCombatStrategies } from './strategies.ts';
import { keyKind, promptObjectInteraction } from '../mapObjects/interactions.ts';
import { openSteal, openTrade } from '../inventoryTransactions.ts';
import { isUtilityItem, promptUtilityItem } from '../mapObjects/utilityItems.ts';
import { promptBossAction, configureBoss, readBossState } from './bosses.ts';
import { adjacentSiege, chooseSiege } from './siege.ts';
import { promptUnitCheck } from '../checks.ts';
import { isLivingProfile } from '../personalSkills.ts';

interface MenuPosition {
  left: number;
  top: number;
}

export default class HolActionMenu extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  declare token: Token;
  private _targetHook: number | null = null;
  private _actorHook: number | null = null;
  private _combatantHook: number | null = null;
  private _combatHook: number | null = null;
  private _itemHook: number | null = null;
  private _tokenHook: number | null = null;
  private _folder = '';
  private _positionListeners: AbortController | null = null;
  private _refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private _refreshQueue = Promise.resolve();
  private _closed = false;
  embeddedRefresh?: () => Promise<unknown>;

  refresh(): void {
    void (this.embeddedRefresh ? this.embeddedRefresh() : this.render()).catch(error => {
      console.error('HoL | Could not refresh unit actions:', error);
      ui.notifications.error('Could not refresh unit actions. See the console.');
    });
  }

  async dispatch(action: string, event: Event, element: HTMLElement): Promise<void> {
    if (!this.token.actor?.isOwner) throw new Error('You do not control this unit.');
    const handler: ((this: HolActionMenu, event: Event, element: HTMLElement) => void | Promise<void>) | undefined =
      HolActionMenu.DEFAULT_OPTIONS.actions[action as keyof typeof HolActionMenu.DEFAULT_OPTIONS.actions];
    if (!handler) throw new Error('Unknown unit action.');
    await handler.call(this, event, element);
  }
  private static _active: HolActionMenu | null = null;
  private static _savedPosition: { userId: string; position: MenuPosition } | null = null;
  private static _positionWrite = Promise.resolve();

  static override DEFAULT_OPTIONS = {
    id: 'hol-action-menu',
    classes: ['heroes-of-lite', 'hol-sheet', 'action-menu'],
    tag: 'div',
    window: { title: 'Unit Actions', icon: 'fas fa-user', resizable: true },
    position: { width: 320, height: 'auto' },
    actions: {
      attack: HolActionMenu._onAttack,
      interact: HolActionMenu._onInteract,
      useItem: HolActionMenu._onUseItem,
      actionSkill: HolActionMenu._onActionSkill,
      movementSkill: HolActionMenu._onMovementSkill,
      staffEffect: HolActionMenu._onStaffEffect,
      transform: HolActionMenu._onTransform,
      rescue: HolActionMenu._onRescue,
      drop: HolActionMenu._onDrop,
      take: HolActionMenu._onTake,
      stabilize: HolActionMenu._onStabilize,
      wait: HolActionMenu._onWait,
      openSheet: HolActionMenu._onOpenSheet,
      folder: HolActionMenu._onFolder,
      resetMovement: HolActionMenu._onResetMovement,
      toggleMovementOverride: HolActionMenu._onMovementOverride,
      terrain: HolActionMenu._onTerrain,
      equip: HolActionMenu._onEquip,
      trade: HolActionMenu._onExtraAction,
      steal: HolActionMenu._onExtraAction,
      divide: HolActionMenu._onExtraAction,
      repairBarriers: HolActionMenu._onExtraAction,
      siege: HolActionMenu._onExtraAction,
      checks: HolActionMenu._onExtraAction,
      bossConfig: HolActionMenu._onExtraAction
    }
  };

  static override PARTS = {
    body: { template: appTemplate('action-menu.html') }
  };

  constructor(token: Token, options: Record<string, unknown> = {}) {
    super(options);
    this.token = token;
  }

  private static _initialPosition(): MenuPosition {
    const stored: unknown = this._savedPosition?.userId === game.user.id
      ? this._savedPosition.position : game.settings.get(SYSTEM_ID, 'actionMenuPosition');
    let position: MenuPosition;
    if (stored && typeof stored === 'object'
      && typeof (stored as MenuPosition).left === 'number' && Number.isFinite((stored as MenuPosition).left)
      && typeof (stored as MenuPosition).top === 'number' && Number.isFinite((stored as MenuPosition).top)) {
      position = { left: (stored as MenuPosition).left, top: (stored as MenuPosition).top };
    } else {
      const controls = ui.controls?.element?.getBoundingClientRect();
      const navigation = ui.nav?.element?.getBoundingClientRect();
      position = {
        left: controls && controls.width > 0 ? controls.right + 8 : 100,
        top: navigation && navigation.height > 0 ? navigation.bottom + 8 : 80
      };
    }
    return {
      left: Math.max(0, Math.min(position.left, window.innerWidth - 320)),
      top: Math.max(0, Math.min(position.top, window.innerHeight - 40))
    };
  }

  private _trackPosition(): void {
    if (this._positionListeners) return;
    const controller = new AbortController();
    this._positionListeners = controller;
    let drag: { pointerId: number; start: MenuPosition } | null = null;
    this.element.addEventListener('pointerdown', event => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.window-header')
        || target.closest('button, a, input, select, textarea')) return;
      drag = { pointerId: event.pointerId, start: { left: this.position.left, top: this.position.top } };
    }, { capture: true, signal: controller.signal });
    document.addEventListener('pointerup', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const start = drag.start;
      drag = null;
      const position = { left: this.position.left, top: this.position.top };
      if (position.left === start.left && position.top === start.top) return;
      HolActionMenu._savedPosition = { userId: game.user.id, position };
      HolActionMenu._positionWrite = HolActionMenu._positionWrite.then(async () => {
        await game.settings.set(SYSTEM_ID, 'actionMenuPosition', position);
      }).catch(error => {
        console.error('HoL | Could not save action menu position:', error);
        ui.notifications?.error('Could not save the action menu position. See the console.');
      });
    }, { capture: true, signal: controller.signal });
    document.addEventListener('pointercancel', event => {
      if (drag?.pointerId === event.pointerId) drag = null;
    }, { capture: true, signal: controller.signal });
  }

  /** Open for the controlled token, or the user's own character. */
  static async open(token: Token | null = null): Promise<HolActionMenu | null> {
    const resolved = token
      ?? canvas?.tokens?.controlled?.[0]
      ?? game.user.character?.getActiveTokens()?.[0];

    if (!resolved) {
      ui.notifications?.warn('Select one of your tokens first.');
      return null;
    }
    if (!resolved.actor?.isOwner) {
      ui.notifications?.warn('You do not control that unit.');
      return null;
    }
    await this.select(resolved);
    return this._active;
  }

  static async select(token: Token | null): Promise<void> {
    if (this._active?.token === token) {
      this._active._scheduleRefresh();
      return;
    }
    if (this._active) await this._active.close();
    if (!token || token.actor?.type !== 'unit' || !token.actor.isOwner) return;
    const app = new this(token, { position: this._initialPosition() });
    this._active = app;
    try {
      await app.render({ force: true });
    } catch (error) {
      if (this._active === app) this._active = null;
      throw error;
    }
  }

  private _scheduleRefresh(): void {
    if (this._closed || this._refreshTimer !== null) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this._refreshQueue = this._refreshQueue.then(async () => {
        if (!this._closed) await this.render({ force: true });
      }).catch(error => {
        console.error('HoL | Could not refresh unit actions:', error);
        ui.notifications?.error('Could not refresh unit actions. See the console.');
      });
    }, 0);
  }

  /** The single targeted token, if exactly one is targeted. */
  get target(): Token | null {
    const targets = Array.from(game.user.targets);
    return targets.length === 1 ? targets[0]! : null;
  }

  override async _prepareContext(): Promise<Record<string, any>> {
    const actor = this.token.actor!;
    const passenger = carriedUnit(this.token.document);
    const profile = buildUnitProfile(actor, { weaponTags, rescuing: !!passenger });
    const movement = movementState(this.token);
    const target = this.target;
    const distance = target ? tokenDistance(this.token, target) : null;
    const state = phaseState(game.combat);
    const configured = !!state && state.index >= 0;
    let actionReason = '';
    try {
      availableWholeAction(this.token, configured);
    } catch (error) {
      actionReason = error instanceof Error ? error.message : 'Action availability could not be determined.';
    }
    const canAct = !actionReason && isLivingProfile(profile);
    let canWait = false;
    let waitReason = '';
    if (configured && isLivingProfile(profile)) {
      try {
        availableWholeAction(this.token, true, true, true);
        canWait = true;
      } catch (error) {
        waitReason = error instanceof Error ? error.message : 'Wait availability could not be determined.';
      }
    }
    let transformReason = '';
    try {
      validateTransform(this.token);
    } catch (error) {
      transformReason = error instanceof Error ? error.message : 'Transformation availability could not be determined.';
    }

    const weapon = profile.equipped;
    const foe = target?.actor && buildUnitProfile(target.actor, { weaponTags });
    const board: CombatContext = target ? boardCombatContext(this.token.document, target.document) : {};
    const forecast = foe && buildForecast({ attacker: profile, defender: foe, distance: distance ?? 1, context: board });
    const range = forecast?.attacker.range ?? weapon?.range;
    const inRange = !!range && distance !== null && distance >= range.min && distance <= range.max;
    const curved = foe && profile.derived.charge >= 2 && availableCombatStrategies(profile, foe).some(option => option.key === 'curved-shot')
      ? buildForecast({ attacker: profile, defender: foe, distance: distance ?? 1,
        context: { ...board, attackerStrategies: ['curved-shot'],
          strategyParameters: { curvedShot: { boost: Math.min(5, profile.derived.charge - 1), attacks: 1 } } } }) : null;

    const consumables = ((actor.system.inventory?.items ?? []) as string[])
      .map(id => actor.items.get(id))
      .filter((item): item is Item => !!item)
      .map(item => ({
        id: item.id,
        name: item.name,
        uses: item.system?.uses ?? 0,
        spent: item.type === 'consumable' && (item.system?.uses ?? 0) <= 0,
        consumable: item.type === 'consumable'
      }));

    const isStaffUser = weapon?.group === 'staff';
    const footing = terrainMoveCost(profile.terrainKey, profile);
    const rescueAvailability = (action: 'rescue' | 'take'): string => {
      try { validateRescueAction(this.token, target, action); return ''; }
      catch (error) { return error instanceof Error ? error.message : 'Rescue availability could not be determined.'; }
    };
    const rescueReason = rescueAvailability('rescue');
    const takeReason = rescueAvailability('take');
    const actionSkills = supportedActionSkills(actor);
    const pending = pendingMovement(this.token.document);
    const skills = ((actor.system.skills ?? []) as (string | null)[])
      .map(id => id ? actor.items.get(id) : null)
      .filter((item): item is Item => !!item && item.type === 'skill')
      .map(item => ({ id: item.id, name: item.name, type: item.system?.type ?? '',
        action: actionSkills.find(skill => skill.id === item.id) ?? null,
        unlock: item.system?.type === 'action' && skillKey(item) === 'steal',
        teleport: item.system?.type === 'passive' && skillKey(item) !== 'guidance'
          && TELEPORT_MOVEMENTS.some(key => key === skillKey(item)) ? skillKey(item) : null,
        postCombat: pending?.skills.find(key => key === skillKey(item)) ?? null }));
    if (guidanceAvailable(this.token.document)) skills.push({ id: 'guidance', name: 'Guidance', type: 'nearby ally',
      action: null, unlock: false, teleport: 'guidance', postCombat: null });

    return {
      isGM: game.user.isGM,
      canSteal: profile.skills.has('steal'),
      canDivide: profile.skills.has('divide') || profile.skills.has('gm.divide'),
      pendingDivide: !!actor.flags?.[SYSTEM_ID]?.divisionPending && game.user.isGM,
      canRepairBarriers: !!readBossState(actor)?.barriers,
      hasSiege: adjacentSiege(this.token.document).some(tile => !tile.hidden || game.user.isGM),
      name: this.token.name,
      img: this.token.document?.texture?.src ?? actor.img,
      hp: profile.currentHP,
      maxHp: profile.totals.hp,
      hpPercent: profile.totals.hp > 0 ? Math.round((profile.currentHP / profile.totals.hp) * 100) : 0,
      status: profile.status.label,
      terrain: profile.terrain.label,
      terrainCost: footing.cost,
      terrainRule: footing.rule,
      terrainNote: footing.note,
      charge: profile.derived.charge,
      move: profile.derived.move,
      movementUsed: movement.used,
      movementTotal: movement.total,
      movementRemaining: movement.remaining,
      movementTracked: movement.tracked,
      canResetMovement: !movementResetReason(this.token),
      resetMovementReason: movementResetReason(this.token),
      movementOverride: gmMovementOverride(),
      movementReason: movement.reason,
      movementExhausted: movement.tracked && movement.remaining === 0,
      canterMovement: movement.canter,
      folder: this._folder,
      showMovement: this._folder === 'movement',
      showSkills: this._folder === 'skills',
      showAttack: this._folder === 'attack',
      showItems: this._folder === 'items',
      configured,
      canAct,
      canInteract: canAct && (profile.skills.has('steal') || consumables.some(item => {
        const document = actor.items.get(item.id);
        return document && keyKind(document) && !item.spent;
      })),
      canWait,
      waitReason,
      actionReason: actionReason || (!isLivingProfile(profile) ? 'A defeated unit cannot act.' : ''),
      phaseName: configured ? state.types[state.index] : null,
      weapons: ((actor.system.inventory?.weapons ?? []) as string[])
        .map(id => actor.items.get(id))
        .filter((item): item is Item => !!item && canEquipWeapon(actor, item))
        .map(item => ({ id: item.id, name: item.name, equipped: item.id === weapon?.id })),
      hasSelectedWeapon: !!weapon && !!actor.items.get(weapon.id) && canEquipWeapon(actor, actor.items.get(weapon.id)!),
      weaponName: weapon?.name ?? 'None',
      traits: profile.traits,
      targetName: target?.name ?? null,
      distance,
      consumables,
      skills,
      hasPostMovement: !!pending,
      canResolvePostMovement: !!pending && (canWait || (!state && canAct
        && (!game.combat || game.combat.combatant?.token?.uuid === this.token.document.uuid))),
      canTeleport: canAct && movement.tracked && !movement.reason && movement.remaining > 0 && !movement.canter,
      isShifter: hasTransformationWeapon(actor) || profile.isTransformed,
      isTransformed: profile.isTransformed,
      canTransform: !transformReason,
      transformReason,
      isStaffUser,
      canAttack: canAct && !!weapon && !!actor.items.get(weapon.id) && canEquipWeapon(actor, actor.items.get(weapon.id)!)
        && (profile.status.indiscriminate ? berserkTargets(this.token, profile).length > 0
          : !!target && !!(forecast?.attacker.canAct || curved?.attacker.canAct)),
      berserk: profile.status.indiscriminate,
      carryingName: passenger?.name ?? null,
      canRescue: canAct && !rescueReason,
      rescueReason,
      canDrop: canAct && !!passenger,
      canTake: canAct && !takeReason,
      canStabilize: canAct && target?.actor?.type === 'unit' && target.actor.system.resources.hp.value === 0 && distance === 1,
      takeReason,
      attackHint: !weapon ? 'No weapon equipped'
        : !actor.items.get(weapon.id) || !canEquipWeapon(actor, actor.items.get(weapon.id)!) ? 'Equip a proficient weapon'
        : profile.status.indiscriminate ? 'Berserk: the GM chooses an in-range target, friend or foe'
        : !target ? 'Target an enemy to attack'
        : board.attackerBoard?.magicSealed ? 'Magic Seal disables this weapon'
        : !inRange && curved?.attacker.canAct ? 'Curved Shot will be selected automatically to reach this target'
        : !inRange ? `Out of range (${distance} away, weapon reaches ${range!.min}-${range!.max})`
        : weapon.group === 'staff' && !profile.skills.has('wrathful-staff') ? 'Staves cannot initiate combat'
        : `${distance} tile${distance === 1 ? '' : 's'} away`
    };
  }

  static async _onAttack(this: HolActionMenu): Promise<void> {
    if (buildUnitProfile(this.token.actor!, { weaponTags }).status.indiscriminate) {
      await requestCombat(this.token, this.target ?? this.token);
      return;
    }
    const target = this.target;
    if (!target) {
      ui.notifications?.warn('Target an enemy first (click the target icon on their token).');
      return;
    }

    await HolCombatForecast.open(this.token, target);
  }

  static async _onExtraAction(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    const action = element.dataset['action'];
    if (action === 'trade') await openTrade(this.token);
    else if (action === 'steal') await openSteal(this.token);
    else if (action === 'checks') await promptUnitCheck(this.token.actor!);
    else if (action === 'bossConfig') await configureBoss(this.token.actor!);
    else if (action === 'divide') await promptBossAction(this.token, 'divide');
    else if (action === 'repairBarriers') await promptBossAction(this.token, 'repair');
    else if (action === 'siege') {
      const berserk = buildUnitProfile(this.token.actor!, { weaponTags }).status.indiscriminate;
      if (!this.target && !berserk) throw new Error('Target a unit or cracked wall first.');
      const siegeId = await chooseSiege(this.token);
      if (siegeId && berserk) await requestCombat(this.token, this.target ?? this.token, [], [], {}, { siegeId });
      else if (siegeId) await HolCombatForecast.open(this.token, this.target, { siegeId });
    } else throw new Error('Unknown unit action.');
    this.refresh();
  }

  static async _onUseItem(this: HolActionMenu, event: Event, element: HTMLElement): Promise<void> {
    const itemId = element.dataset['itemId'] ?? '';
    try {
      const item = this.token.actor?.items.get(itemId);
      if (!item || !(this.token.actor?.system.inventory?.items ?? []).includes(itemId)) {
        throw new Error('That item is no longer in the inventory.');
      }
      if (keyKind(item)) {
        await promptObjectInteraction(this.token, itemId);
        this.refresh();
        return;
      }
      if (isUtilityItem(item)) {
        await promptUtilityItem(this.token, itemId);
        this.refresh();
        return;
      }
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Use Item' },
        content: '<p>Would you like to use this item?</p>',
        yes: { label: 'Confirm' }, no: { label: 'Cancel' }
      });
      if (!confirmed) return;
      if (item.type !== 'consumable') throw new Error('This item cannot be used automatically.');
      if ((phaseState(game.combat)?.index ?? -1) >= 0) await requestConsumable(this.token, itemId);
      else await useConsumable(this.token, itemId, this.target ?? this.token);
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not use consumable:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not use consumable. See the console.');
    }
  }

  static async _onInteract(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    try {
      const actor = this.token.actor!;
      let itemId = '';
      if (element.dataset['method'] !== 'steal' && !buildUnitProfile(actor).skills.has('steal')) {
        const keys = actor.items.filter(item => keyKind(item) && item.system.uses > 0
          && actor.system.inventory?.items?.includes(item.id));
        if (!keys.length) throw new Error('Equip Steal or carry a Door Key or Chest Key.');
        const index = await foundry.applications.api.DialogV2.prompt({
          window: { title: 'Choose Key' },
          content: `<select name="key">${keys.map((item, index) => {
            const label = document.createElement('span');
            label.textContent = item.name;
            return `<option value="${index}">${label.innerHTML}</option>`;
          }).join('')}</select>`,
          ok: { label: 'Choose', callback: (_event: Event, button: HTMLButtonElement) =>
            Number((button.form?.elements.namedItem('key') as HTMLSelectElement).value) }
        });
        if (index == null) return;
        if (typeof index !== 'number' || !Number.isInteger(index) || !keys[index]) throw new Error('Choose a valid key.');
        itemId = keys[index]!.id;
      }
      await promptObjectInteraction(this.token, itemId);
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not open object:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Could not open object.');
    }
  }

  static async _onActionSkill(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    try {
      const actor = this.token.actor;
      if (!actor) throw new Error('The acting token has no unit.');
      const available = supportedActionSkills(actor);
      const selected = available.find(skill => skill.id === element.dataset['skillId']);
      if (!selected) throw new Error('That action skill is no longer available.');
      if (skillKey(actor.items.get(selected.id)!) === 'perform' && actor.flags?.[SYSTEM_ID]?.performStats == null) {
        const stats = await choosePerformStats();
        if (!stats) return;
        await actor.setFlag(SYSTEM_ID, 'performStats', stats);
      }
      if (Number(actor.system.charge) < selected.cost) {
        ui.notifications?.error('Not enough charge');
        return;
      }
      const target = selected.target ? this.target : null;
      if (selected.target && !target) throw new Error('Target an adjacent ally first.');
      const ids = [selected.id];
      const others = available.filter(skill => skill.rally && skill.id !== selected.id);
      if (selected.rally && others.length) {
        const options = others.map((skill, index) => {
          const label = document.createElement('span');
          label.textContent = skill.name;
          return `<label><input type="checkbox" name="rally" value="${index}"> ${label.innerHTML}</label><br>`;
        }).join('');
        const choice = await foundry.applications.api.DialogV2.prompt({
          window: { title: 'Additional Rally Skills' },
          content: `<p>Choose additional Rally skills to use on the same ally.</p>${options}`,
          ok: { label: 'Use Skills', callback: (_event: Event, button: HTMLButtonElement) =>
            Array.from(button.form?.querySelectorAll<HTMLInputElement>('input[name="rally"]:checked') ?? [])
              .map(input => Number(input.value)) }
        });
        if (!Array.isArray(choice)) return;
        for (const index of choice) {
          const other = others[index];
          if (!other) throw new Error('Invalid Rally selection.');
          ids.push(other.id);
        }
      }
      await requestActionSkill(this.token, target, ids);
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not request action skill:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request action skill. See the console.');
    }
  }

  static async _onStaffEffect(this: HolActionMenu): Promise<void> {
    try {
      if (!this.target) throw new Error('Target a unit first.');
      await promptStaffEffect(this.token, this.target);
    } catch (error) {
      console.error('HoL | Could not request staff effect:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request staff effect. See the console.');
    }
  }

  static async _onMovementSkill(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    try {
      const key = element.dataset['skillKey'] ?? '';
      const source = this.token.document;
      const pending = pendingMovement(source);
      if (key === 'skip' || pending?.skills.some(value => value === key)) {
        if (!pending) throw new Error('The post-combat movement window has ended.');
        if (key === 'skip') await requestMovementSkill(this.token, {
          kind: 'postCombat', key, targetId: null, pendingId: pending.id, turnKey: pending.turnKey
        });
        else await promptPostCombatMovement(this.token, key);
        return;
      }
      if (!this.target) throw new Error('Target the ally you want to move next to.');
      const points = teleportDestinations(source, this.target.document, key);
      if (!points.length) throw new Error('There is no free, passable adjacent destination.');
      const labels = points.map(point => `(${point.x / source.parent!.grid.size}, ${point.y / source.parent!.grid.size})`);
      const chosen = await HolActionMenu._chooseMovement(labels);
      if (chosen === null) return;
      const request: MovementSkillRequest = { kind: 'teleport', key, targetId: this.target.id,
        destination: points[chosen]!, turnKey: rescueTurnKey(source) };
      await requestMovementSkill(this.token, request);
    } catch (error) {
      console.error('HoL | Movement skill failed:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Movement skill failed. See the console.');
    }
  }

  static async _chooseMovement(labels: string[]): Promise<number | null> {
    const options = labels.map((text, index) => {
      const label = document.createElement('span');
      label.textContent = text;
      return `<option value="${index}">${label.innerHTML}</option>`;
    }).join('');
    const index = await foundry.applications.api.DialogV2.prompt({
      window: { title: 'Choose Movement Destination' },
      content: `<p>Choose the destination (grid column, row).</p><select name="destination">${options}</select>`,
      ok: { label: 'Move', callback: (_event: Event, button: HTMLButtonElement) =>
        Number((button.form?.elements.namedItem('destination') as HTMLSelectElement).value) }
    });
    if (index === null || index === undefined) return null;
    if (typeof index !== 'number' || !Number.isInteger(index) || !labels[index]) throw new Error('Choose a valid movement destination.');
    return index;
  }

  static async _onTransform(this: HolActionMenu): Promise<void> {
    try {
      await confirmTransform(this.token);
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not transform:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not transform. See the console.');
    }
  }

  static async _onRescue(this: HolActionMenu): Promise<void> {
    try { await requestRescue(this.token, this.target, 'rescue'); }
    catch (error) { HolActionMenu._rescueError(error); }
  }

  static _rescueError(error: unknown): void {
    console.error('HoL | Rescue action failed:', error);
    ui.notifications?.error(error instanceof Error ? error.message : 'Rescue action failed. See the console.');
  }

  static async _onTake(this: HolActionMenu): Promise<void> {
    try { await requestRescue(this.token, this.target, 'take'); }
    catch (error) { HolActionMenu._rescueError(error); }
  }

  static async _onStabilize(this: HolActionMenu): Promise<void> {
    try { await requestStabilize(this.token, this.target); }
    catch (error) {
      console.error('HoL | Stabilization failed:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Stabilization failed.');
    }
  }

  static async _onDrop(this: HolActionMenu): Promise<void> {
    try {
      const spaces = rescueDropSpaces(this.token.document);
      if (!spaces.length) throw new Error('There is no free, passable adjacent square to drop the unit.');
      const size = this.token.document.parent!.grid.size;
      const options = spaces.map((point, index) => {
        const dx = (point.x - this.token.document.x) / size;
        const dy = (point.y - this.token.document.y) / size;
        return `<option value="${index}">${dy < 0 ? 'North' : dy > 0 ? 'South' : dx < 0 ? 'West' : 'East'} (${dx}, ${dy})</option>`;
      }).join('');
      const index = await foundry.applications.api.DialogV2.prompt({
        window: { title: 'Drop Rescued Unit' },
        content: `<p>Choose an adjacent space. The dropped unit cannot act until the next turn.</p><select name="space">${options}</select>`,
        ok: { label: 'Drop', callback: (_event: Event, button: HTMLButtonElement) =>
          Number((button.form?.elements.namedItem('space') as HTMLSelectElement).value) }
      });
      if (index === null || index === undefined) return;
      if (typeof index !== 'number' || !spaces[index]) throw new Error('Choose a valid drop space.');
      await requestRescue(this.token, null, 'drop', spaces[index]);
    } catch (error) { HolActionMenu._rescueError(error); }
    this.refresh();
  }

  static async _onWait(this: HolActionMenu): Promise<void> {
    try {
      await requestWait(this.token);
    } catch (error) {
      console.error('HoL | Could not request Wait:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request Wait. See the console.');
    }
  }

  static _onOpenSheet(this: HolActionMenu): void {
    this.token.actor?.sheet?.render(true);
  }

  static async _onResetMovement(this: HolActionMenu): Promise<void> {
    try {
      const reason = movementResetReason(this.token);
      if (reason) throw new Error(reason);
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Force Reset Movement' },
        content: '<p>Return to the recorded starting position and restore movement? Actions, HP, items and revealed information are not undone.</p>'
      });
      if (confirmed) await requestMovementReset(this.token);
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not reset movement:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Could not reset movement. See the console.');
    }
  }

  static _onMovementOverride(this: HolActionMenu): void {
    toggleMovementOverride();
    this.refresh();
  }

  static _onFolder(this: HolActionMenu, _event: Event, element: HTMLElement): void {
    const folder = element.dataset['folder'] ?? '';
    this._folder = this._folder === folder ? '' : folder;
    this.refresh();
  }

  private _sceneUsesActor(actor: Actor | null | undefined): boolean {
    return !!actor && (actor.uuid === this.token.actor?.uuid
      || Array.from(this.token.document.parent?.tokens ?? []).some(token => token.actor?.uuid === actor.uuid));
  }

  static async _onEquip(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    try {
      await requestEquipment(this.token, element.dataset['equipped'] === 'true' ? '' : element.dataset['itemId'] ?? '');
      this.refresh();
    } catch (error) {
      console.error('HoL | Could not change equipment:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not change equipment. See the console.');
    }
  }

  static async _onTerrain(this: HolActionMenu): Promise<void> {
    try {
      this._folder = '';
      this.refresh();
      const actor = this.token.actor;
      if (!actor?.isOwner) throw new Error('You do not control this unit.');
      const profile = buildUnitProfile(actor, { weaponTags });
      await foundry.applications.api.DialogV2.prompt({
        window: { title: 'Current Terrain' },
        content: `<p>Terrain is detected automatically from tagged Tiles and Regions.
          Uncovered ground is Plain / Floor.</p><p>Current terrain: <strong>${profile.terrain.label}</strong>.</p>
          <p>The GM can create and tag terrain on the Tiles layer.</p>`,
        ok: { label: 'Close' }
      });
    } catch (error) {
      console.error('HoL | Could not change terrain:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not change terrain. See the console.');
    }
  }

  /** Keep the menu in step with the user's current target selection. */
  override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this._trackPosition();
    if (this._targetHook !== null) return;
    this._targetHook = Hooks.on('targetToken', () => this._scheduleRefresh());
    this._actorHook = Hooks.on('updateActor', (actor: Actor) => {
      if (this._sceneUsesActor(actor)) this._scheduleRefresh();
    });
    this._combatantHook = Hooks.on('updateCombatant', () => this._scheduleRefresh());
    this._combatHook = Hooks.on('updateCombat', () => this._scheduleRefresh());
    this._itemHook = Hooks.on('updateItem', (item: Item) => {
      if (this._sceneUsesActor(item.actor)) this._scheduleRefresh();
    });
    this._tokenHook = Hooks.on('updateToken', (token: TokenDocument) => {
      if (token.uuid === this.token.document.uuid || token.uuid === this.target?.document.uuid
        || (token.parent && token.parent.id === this.token.document.parent?.id)) this._scheduleRefresh();
    });
  }

  override _onClose(options: Record<string, unknown>): void {
    this._closed = true;
    if (this._refreshTimer !== null) clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    if (HolActionMenu._active === this) HolActionMenu._active = null;
    this._positionListeners?.abort();
    this._positionListeners = null;
    if (this._targetHook !== null) Hooks.off('targetToken', this._targetHook);
    if (this._actorHook !== null) Hooks.off('updateActor', this._actorHook);
    if (this._combatantHook !== null) Hooks.off('updateCombatant', this._combatantHook);
    if (this._combatHook !== null) Hooks.off('updateCombat', this._combatHook);
    if (this._itemHook !== null) Hooks.off('updateItem', this._itemHook);
    if (this._tokenHook !== null) Hooks.off('updateToken', this._tokenHook);
    this._targetHook = null;
    this._actorHook = null;
    this._combatantHook = null;
    this._combatHook = null;
    this._itemHook = null;
    this._tokenHook = null;
    super._onClose(options);
  }
}
