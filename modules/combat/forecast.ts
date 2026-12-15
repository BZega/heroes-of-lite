/**
 * Fire Emblem style combat forecast. Shows both combatants side by side with the
 * numbers that matter, then rolls the whole exchange on confirmation.
 */

import { appTemplate } from '../constants.ts';
import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { canEquipWeapon } from '../skills.ts';
import { buildForecast } from './engine.ts';
import { tokenDistance } from './apply.ts';
import { requestCombat, requestEquipment } from './authority.ts';
import { availableCombatStrategies, validateCombatStrategies } from './strategies.ts';
import { phaseRound, phaseState } from './phaseState.ts';
import type { CombatStrategy } from './strategies.ts';
import type { CombatForecast, ForecastSide, UnitProfile } from '../../types/hol.ts';
import { promptStaffEffect } from './staff.ts';

const percent = (value: number): string => `${Math.round(value * 100)}%`;

interface ForecastSnapshot {
  attacker: UnitProfile;
  defender: UnitProfile;
  forecast: CombatForecast;
}

export default class HolCombatForecast extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  declare attackerToken: Token;
  declare defenderToken: Token;
  private _submittingCombat = false;
  private _actorHook: number | null = null;
  private _strategies: CombatStrategy[] = [];

  static override DEFAULT_OPTIONS = {
    id: 'hol-combat-forecast',
    classes: ['heroes-of-lite', 'hol-sheet', 'combat-forecast'],
    tag: 'div',
    window: { title: 'Combat Forecast', icon: 'fas fa-khanda', resizable: false },
    position: { width: 620, height: 'auto' },
    actions: {
      fight: HolCombatForecast._onFight,
      cancel: HolCombatForecast._onCancel
    }
  };

  static override PARTS = {
    body: { template: appTemplate('combat-forecast.html') }
  };

  constructor(attackerToken: Token, defenderToken: Token, options: Record<string, unknown> = {}) {
    super(options);
    this.attackerToken = attackerToken;
    this.defenderToken = defenderToken;
  }

  /** Open a forecast for the given tokens, validating the pairing first. */
  static async open(attackerToken?: Token | null, defenderToken?: Token | null): Promise<HolCombatForecast | null> {
    if (!attackerToken || !defenderToken) {
      ui.notifications?.warn('Select your unit and target an enemy first.');
      return null;
    }
    if (attackerToken.id === defenderToken.id) {
      ui.notifications?.warn('A unit cannot attack itself.');
      return null;
    }
    if (!attackerToken.actor?.isOwner) {
      ui.notifications?.warn('You do not control that unit.');
      return null;
    }
    const profile = buildUnitProfile(attackerToken.actor, { weaponTags });
    if (profile.equipped?.group === 'staff') {
      const combat = await promptStaffEffect(attackerToken, defenderToken, profile.skills.has('wrathful-staff'));
      if (!combat) return null;
    }
    const app = new this(attackerToken, defenderToken);
    return app.render({ force: true }) as Promise<HolCombatForecast>;
  }

  /** Recompute the forecast from the live documents. */
  computeForecast(): ForecastSnapshot & { distance: number } {
    const attacker = buildUnitProfile(this.attackerToken.actor!, { weaponTags });
    const defender = buildUnitProfile(this.defenderToken.actor!, { weaponTags });
    const distance = tokenDistance(this.attackerToken, this.defenderToken);
    return { attacker, defender, distance, forecast: buildForecast({
      attacker, defender, distance, turn: phaseRound(game.combat) || 1, context: { attackerStrategies: this._strategies }
    }) };
  }

  override async _prepareContext(): Promise<Record<string, any>> {
    const { attacker, defender, distance, forecast } = this.computeForecast();
    const sideContext = (token: Token, profile: UnitProfile, side: ForecastSide) => ({
      name: token.name,
      img: token.document?.texture?.src ?? token.actor?.img,
      hp: profile.currentHP,
      maxHp: profile.totals.hp,
      totals: side.totals,
      hit: side.hit,
      avoid: profile.derived.avoid,
      critAvoid: profile.derived.critAvoid,
      hpPercent: profile.totals.hp > 0 ? Math.round((profile.currentHP / profile.totals.hp) * 100) : 0,
      weapon: side.weaponName,
      canAct: side.canAct,
      damage: side.damage,
      attackCount: side.attackCount,
      hitChance: percent(side.hitChance),
      critChance: percent(side.critChance),
      mode: side.mode,
      triangle: side.triangle,
      effective: side.effective,
      effectiveNegated: side.effectiveNegated,
      staffCounter: side.staffCounter,
      skills: side.activeSkills ?? [],
      // The total swing this side can deal if every strike connects.
      potential: side.damage * side.attackCount
    });

    const weapons = ((this.attackerToken.actor?.system.inventory?.weapons ?? []) as string[])
      .map(id => this.attackerToken.actor?.items.get(id))
      .filter((item): item is Item => !!item && !!this.attackerToken.actor && canEquipWeapon(this.attackerToken.actor, item))
      .map(item => ({
        id: item.id,
        name: item.name,
        equipped: item.id === this.attackerToken.actor?.system.inventory?.equipped
      }));
    const invalidWeapon = [this.attackerToken.actor, this.defenderToken.actor].some(actor => {
      const id = actor?.system.inventory?.equipped;
      if (!actor || !id) return false;
      const item = actor.items.get(id);
      return !item || !canEquipWeapon(actor, item);
    });

    return {
      distance,
      spdDiff: forecast.spdDiff,
      vantage: forecast.vantage,
      desperation: forecast.desperation,
      attacker: sideContext(this.attackerToken, attacker, forecast.attacker),
      defender: sideContext(this.defenderToken, defender, forecast.defender),
      order: forecast.order,
      weapons,
      phaseConfigured: (phaseState(game.combat)?.index ?? -1) >= 0,
      invalidWeapon,
      hasSelectedWeapon: weapons.some(weapon => weapon.equipped),
      strategies: availableCombatStrategies(attacker).map(skill => ({
        ...skill, selected: this._strategies.includes(skill.key)
      })),
      charge: attacker.derived.charge,
      outOfRange: !forecast.attacker.canAct || invalidWeapon,
      rangeHint: invalidWeapon
        ? 'A combatant has a non-proficient or invalid equipped weapon. Equip a valid weapon before combat.'
        : forecast.attacker.armed
        ? `Range ${forecast.attacker.range.min}-${forecast.attacker.range.max}, target is ${distance} away`
        : 'No weapon equipped'
    };
  }

  /** Swapping weapons re-runs the whole forecast, so listen for `change` not `click`. */
  override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this.element.querySelector('.forecast-weapon-select')?.addEventListener('change', async event => {
      const select = event.currentTarget as HTMLSelectElement;
      const actor = this.attackerToken.actor;
      if (!actor?.isOwner) return;
      const weapon = actor.items.get(select.value);
      if (!weapon || !canEquipWeapon(actor, weapon)) {
        ui.notifications?.warn('That weapon is not carried or the unit lacks its proficiency.');
        void this.render();
        return;
      }
      try {
        await requestEquipment(this.attackerToken, select.value);
        void this.render();
      } catch (error) {
        console.error('HoL | Could not equip weapon:', error);
        ui.notifications?.error(error instanceof Error ? error.message : 'Could not equip weapon. See the console.');
        void this.render();
      }
    });
    for (const input of this.element.querySelectorAll<HTMLInputElement>('input[data-strategy]')) {
      input.addEventListener('change', () => {
        const key = input.dataset['strategy'];
        const options = availableCombatStrategies(buildUnitProfile(this.attackerToken.actor!, { weaponTags }));
        const skill = options.find(item => item.key === key);
        if (!skill) {
          ui.notifications?.warn('That Strategy is no longer available.');
          void this.render();
          return;
        }
        const selected = this._strategies.filter(item => item !== skill.key);
        if (input.checked) selected.push(skill.key);
        try {
          validateCombatStrategies(buildUnitProfile(this.attackerToken.actor!, { weaponTags }), selected);
          this._strategies = selected;
        } catch (error) {
          ui.notifications?.warn(error instanceof Error ? error.message : 'Invalid Strategy selection.');
        }
        void this.render();
      });
    }
    if (this._actorHook === null) {
      this._actorHook = Hooks.on('updateActor', (actor: Actor) => {
        if (actor.uuid === this.attackerToken.actor?.uuid || actor.uuid === this.defenderToken.actor?.uuid) void this.render();
      });
    }
  }

  override _onClose(options: Record<string, unknown>): void {
    if (this._actorHook !== null) Hooks.off('updateActor', this._actorHook);
    this._actorHook = null;
    super._onClose(options);
  }

  static async _onCancel(this: HolCombatForecast): Promise<void> {
    await this.close();
  }

  static async _onFight(this: HolCombatForecast): Promise<void> {
    if (this._submittingCombat) return;
    const { forecast, attacker } = this.computeForecast();
    if (!forecast.attacker.canAct) {
      ui.notifications?.warn('This unit cannot attack with its current weapon at that range.');
      return;
    }
    this._submittingCombat = true;
    try {
      validateCombatStrategies(attacker, this._strategies);
      await requestCombat(this.attackerToken, this.defenderToken, this._strategies);
      await this.close();
    } catch (error) {
      console.error('HoL | Could not request combat:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request combat. See the console.');
    } finally {
      this._submittingCombat = false;
    }
  }
}
