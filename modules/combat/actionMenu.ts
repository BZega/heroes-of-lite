/**
 * The per-unit action picker. One window, one click per decision: pick an action,
 * the system works out whether it is legal and rolls whatever it needs.
 */

import { appTemplate } from '../constants.ts';
import { buildUnitProfile, terrainMoveCost } from '../rules.ts';
import { weaponTags, weaponRefines } from '../refineIndex.ts';
import { syncRefineEffects } from '../effects/buffs.ts';
import { canEquipWeapon } from '../skills.ts';
import HolCombatForecast from './forecast.ts';
import { tokenDistance } from './apply.ts';
import { useConsumable, useStaffEffect, toggleTransform, rescueTarget } from './actions.ts';
import { requestActionSkill, requestConsumable, requestTransform, requestWait } from './authority.ts';
import { supportedActionSkills } from './actionSkills.ts';
import { phaseState } from './phaseState.ts';
import { availableWholeAction } from './actionState.ts';

export default class HolActionMenu extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  declare token: Token;
  private _targetHook: number | null = null;
  private _actorHook: number | null = null;
  private _combatantHook: number | null = null;
  private _combatHook: number | null = null;

  static override DEFAULT_OPTIONS = {
    id: 'hol-action-menu',
    classes: ['heroes-of-lite', 'hol-sheet', 'action-menu'],
    tag: 'div',
    window: { title: 'Unit Actions', icon: 'fas fa-bolt', resizable: true },
    position: { width: 500, height: 'auto' },
    actions: {
      attack: HolActionMenu._onAttack,
      useItem: HolActionMenu._onUseItem,
      actionSkill: HolActionMenu._onActionSkill,
      staffEffect: HolActionMenu._onStaffEffect,
      transform: HolActionMenu._onTransform,
      rescue: HolActionMenu._onRescue,
      wait: HolActionMenu._onWait,
      openSheet: HolActionMenu._onOpenSheet
    }
  };

  static override PARTS = {
    body: { template: appTemplate('action-menu.html') }
  };

  constructor(token: Token, options: Record<string, unknown> = {}) {
    super(options);
    this.token = token;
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
    return new this(resolved).render({ force: true }) as Promise<HolActionMenu>;
  }

  /** The single targeted token, if exactly one is targeted. */
  get target(): Token | null {
    const targets = Array.from(game.user.targets);
    return targets.length === 1 ? targets[0]! : null;
  }

  override async _prepareContext(): Promise<Record<string, any>> {
    const actor = this.token.actor!;
    const profile = buildUnitProfile(actor, { weaponTags });
    const target = this.target;
    const distance = target ? tokenDistance(this.token, target) : null;
    const state = phaseState(game.combat);
    const configured = !!state && state.index >= 0;
    let actionReason = '';
    if (configured) {
      try {
        availableWholeAction(this.token, true);
      } catch (error) {
        actionReason = error instanceof Error ? error.message : 'Action availability could not be determined.';
      }
    }
    const canAct = !actionReason && profile.currentHP > 0;

    const weapon = profile.equipped;
    const inRange = !!weapon && distance !== null
      && distance >= weapon.range.min && distance <= weapon.range.max;

    const consumables = ((actor.system.inventory?.items ?? []) as string[])
      .map(id => actor.items.get(id))
      .filter((item): item is Item => item?.type === 'consumable')
      .map(item => ({
        id: item.id,
        name: item.name,
        uses: item.system?.uses ?? 0,
        spent: (item.system?.uses ?? 0) <= 0
      }));

    const isStaffUser = weapon?.group === 'staff';
    const footing = terrainMoveCost(profile.terrainKey, profile);
    const targetCon = target?.actor ? buildUnitProfile(target.actor, { weaponTags }).derived.con : null;

    return {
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
      configured,
      canAct,
      actionReason: actionReason || (profile.currentHP <= 0 ? 'A defeated unit cannot act.' : ''),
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
      actionSkills: supportedActionSkills(actor),
      isShifter: profile.isShifter,
      isTransformed: profile.isTransformed,
      isStaffUser,
      canAttack: canAct && !!weapon && !!actor.items.get(weapon.id) && canEquipWeapon(actor, actor.items.get(weapon.id)!)
        && !!target && inRange && (weapon.group !== 'staff' || profile.skills.has('wrathful-staff')),
      canRescue: canAct && !configured && targetCon !== null && profile.derived.aid > targetCon,
      attackHint: !weapon ? 'No weapon equipped'
        : !actor.items.get(weapon.id) || !canEquipWeapon(actor, actor.items.get(weapon.id)!) ? 'Equip a proficient weapon'
        : !target ? 'Target an enemy to attack'
        : !inRange ? `Out of range (${distance} away, weapon reaches ${weapon.range.min}-${weapon.range.max})`
        : weapon.group === 'staff' && !profile.skills.has('wrathful-staff') ? 'Staves cannot initiate combat'
        : `${distance} tile${distance === 1 ? '' : 's'} away`
    };
  }

  static async _onAttack(this: HolActionMenu): Promise<void> {
    const target = this.target;
    if (!target) {
      ui.notifications?.warn('Target an enemy first (click the target icon on their token).');
      return;
    }
    await HolCombatForecast.open(this.token, target);
    await this.close();
  }

  static async _onUseItem(this: HolActionMenu, event: Event, element: HTMLElement): Promise<void> {
    const itemId = element.dataset['itemId'] ?? '';
    try {
      if ((phaseState(game.combat)?.index ?? -1) >= 0) await requestConsumable(this.token, itemId);
      else await useConsumable(this.token, itemId, this.target ?? this.token);
      void this.render();
    } catch (error) {
      console.error('HoL | Could not use consumable:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not use consumable. See the console.');
    }
  }

  static async _onActionSkill(this: HolActionMenu, _event: Event, element: HTMLElement): Promise<void> {
    try {
      const actor = this.token.actor;
      if (!actor) throw new Error('The acting token has no unit.');
      const available = supportedActionSkills(actor);
      const selected = available.find(skill => skill.id === element.dataset['skillId']);
      if (!selected) throw new Error('That action skill is no longer available.');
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
      void this.render();
    } catch (error) {
      console.error('HoL | Could not request action skill:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request action skill. See the console.');
    }
  }

  static async _onStaffEffect(this: HolActionMenu): Promise<void> {
    await useStaffEffect(this.token, this.target);
    void this.render();
  }

  static async _onTransform(this: HolActionMenu): Promise<void> {
    try {
      if ((phaseState(game.combat)?.index ?? -1) >= 0) await requestTransform(this.token);
      else await toggleTransform(this.token);
      void this.render();
    } catch (error) {
      console.error('HoL | Could not transform:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not transform. See the console.');
    }
  }

  static async _onRescue(this: HolActionMenu): Promise<void> {
    await rescueTarget(this.token, this.target);
    void this.render();
  }

  static async _onWait(this: HolActionMenu): Promise<void> {
    try {
      await requestWait(this.token);
      await this.close();
    } catch (error) {
      console.error('HoL | Could not request Wait:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request Wait. See the console.');
    }
  }

  static _onOpenSheet(this: HolActionMenu): void {
    this.token.actor?.sheet?.render(true);
  }

  /** Keep the menu in step with the user's current target selection. */
  override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this.element.querySelector('.action-weapon-select')?.addEventListener('change', async event => {
      const actor = this.token.actor;
      const id = (event.currentTarget as HTMLSelectElement).value;
      const weapon = actor?.items.get(id);
      if (!actor || !weapon || !canEquipWeapon(actor, weapon)) {
        ui.notifications?.warn('That weapon is not carried or the unit lacks its proficiency.');
        void this.render();
        return;
      }
      try {
        if ((phaseState(game.combat)?.index ?? -1) >= 0) availableWholeAction(this.token, true);
        if (actor.system.inventory?.equipped === id) return;
        await actor.update({ 'system.inventory.equipped': id });
        await syncRefineEffects(actor, weapon, weaponRefines(weapon));
        if ((phaseState(game.combat)?.index ?? -1) >= 0) {
          ui.notifications?.warn('Equipping is a half action; track half actions manually.');
        }
        void this.render();
      } catch (error) {
        console.error('HoL | Could not equip weapon:', error);
        ui.notifications?.error(error instanceof Error ? error.message : 'Could not equip weapon. See the console.');
        void this.render();
      }
    });
    if (this._targetHook) return;
    this._targetHook = Hooks.on('targetToken', () => this.render());
    this._actorHook = Hooks.on('updateActor', (actor: Actor) => {
      if (actor.uuid === this.token.actor?.uuid) void this.render();
    });
    this._combatantHook = Hooks.on('updateCombatant', () => this.render());
    this._combatHook = Hooks.on('updateCombat', () => this.render());
  }

  override _onClose(options: Record<string, unknown>): void {
    if (this._targetHook) Hooks.off('targetToken', this._targetHook);
    if (this._actorHook) Hooks.off('updateActor', this._actorHook);
    if (this._combatantHook) Hooks.off('updateCombatant', this._combatantHook);
    if (this._combatHook) Hooks.off('updateCombat', this._combatHook);
    this._targetHook = null;
    this._actorHook = null;
    this._combatantHook = null;
    this._combatHook = null;
    super._onClose(options);
  }
}
