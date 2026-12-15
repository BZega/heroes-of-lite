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
import { rescueCombatContext } from './rescue.ts';
import { isCarried } from './rescueState.ts';
import type { CombatStrategy } from './strategies.ts';
import type { CombatForecast, ForecastSide, UnitProfile } from '../../types/hol.ts';
import { promptStaffEffect } from './staff.ts';
import { availableCombatTechniques, techniqueCost, techniqueReservations, validateTechniqueSelections } from './techniques.ts';
import { onIncomingDamage } from './skillLifecycle.ts';
import type { CombatSide, CombatTechnique, StrikeTechniqueSelection } from '../../types/hol.ts';

const percent = (value: number): string => `${Math.round(value * 100)}%`;

interface ForecastSnapshot {
  attacker: UnitProfile;
  defender: UnitProfile;
  forecast: CombatForecast;
  reserved: Record<CombatSide, number>;
  selectionError: string;
}

export default class HolCombatForecast extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  declare attackerToken: Token;
  declare defenderToken: Token;
  private _submittingCombat = false;
  private _actorHook: number | null = null;
  private _strategies: CombatStrategy[] = [];
  private _techniques: StrikeTechniqueSelection[] = [];

  static override DEFAULT_OPTIONS = {
    id: 'hol-combat-forecast',
    classes: ['heroes-of-lite', 'hol-sheet', 'combat-forecast'],
    tag: 'div',
    window: { title: 'Combat Forecast', icon: 'fas fa-khanda', resizable: false },
    position: { width: 620, height: 'auto' },
    actions: {
      fight: HolCombatForecast._onFight,
      cancel: HolCombatForecast._onCancel,
      resetArts: HolCombatForecast._onResetArts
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
    if ((attackerToken && isCarried(attackerToken.document)) || (defenderToken && isCarried(defenderToken.document))) {
      ui.notifications?.warn('Carried units are not on the battlefield.');
      return null;
    }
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
    const args = { attacker, defender, distance, turn: phaseRound(game.combat) || 1,
      context: { ...rescueCombatContext(this.attackerToken.document, this.defenderToken.document), attackerStrategies: this._strategies } };
    let forecast = buildForecast(args);
    const strategyCost = availableCombatStrategies(attacker, defender).filter(option => this._strategies.includes(option.key))
      .reduce((sum, option) => sum + option.cost, 0);
    const selections = this._techniques ?? [];
    const reserved = techniqueReservations(attacker, defender, selections, strategyCost);
    let selectionError = '';
    try {
      validateCombatStrategies(attacker, this._strategies, defender);
      validateTechniqueSelections(attacker, defender, forecast, selections, strategyCost);
      forecast = buildForecast({ ...args, context: { ...args.context, techniques: selections } });
    } catch (error) {
      selectionError = error instanceof Error ? error.message : 'Combat Art selections could not be validated.';
    }
    return { attacker, defender, distance, forecast, reserved, selectionError };
  }

  override async _prepareContext(): Promise<Record<string, any>> {
    const { attacker, defender, distance, forecast, reserved, selectionError } = this.computeForecast();
    const remaining = { attacker: Math.max(0, attacker.derived.charge - reserved.attacker),
      defender: Math.max(0, defender.derived.charge - reserved.defender) };
    const indices = { attacker: 0, defender: 0 };
    const techniqueStrikes = forecast.order.map(entry => {
      const side = entry.side;
      const strike = indices[side]++;
      const self = side === 'attacker' ? attacker : defender, foe = side === 'attacker' ? defender : attacker;
      const token = side === 'attacker' ? this.attackerToken : this.defenderToken;
      const canEdit = !!game.user.isGM || !!token.actor?.isOwner;
      const options = availableCombatTechniques(self, foe);
      const selected = (this._techniques ?? []).find(choice => choice.side === side && choice.strike === strike)?.skills ?? [];
      const slots: { slot: number; key?: CombatTechnique }[] = selected.map((key, slot) => ({ slot, key }));
      if (canEdit && !selected.includes('cease-conflict')
        && options.some(option => !selected.includes(option.key) && option.cost <= remaining[side])) {
        slots.push({ slot: selected.length });
      }
      const profile = entry.profile ?? forecast[side];
      return {
        side, strike, name: token.name, label: entry.label, number: strike + 1, canEdit,
        hasOptions: selected.length > 0 || options.some(option => option.cost <= self.derived.charge),
        endsCombat: selected.includes('cease-conflict'),
        damage: onIncomingDamage(profile, forecast[side === 'attacker' ? 'defender' : 'attacker'], foe.currentHP, false, self.currentHP, self.totals.hp),
        hitChance: percent(profile.hitChance),
        slots: slots.map(({ slot, key }) => ({
          side, strike, slot,
          options: [
            { key: '', name: key ? 'None (remove)' : 'Add Technique...', cost: 0, selected: !key, disabled: false },
            ...options.filter(option => option.key === key || !selected.includes(option.key)).map(option => ({
              ...option, selected: key === option.key,
              disabled: option.cost > remaining[side] + (key ? techniqueCost(self, key) : 0)
            })),
            ...(key && !options.some(option => option.key === key)
              ? [{ key, name: `${key} (unavailable)`, cost: techniqueCost(self, key), selected: true, disabled: true }] : [])
          ]
        }))
      };
    });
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
      strategies: availableCombatStrategies(attacker, defender).map(skill => ({
        ...skill, selected: this._strategies.includes(skill.key),
        disabled: !this._strategies.includes(skill.key) && skill.cost > remaining.attacker
      })),
      charge: remaining.attacker,
      selectionError,
      techniqueStrikes,
      showTechniques: techniqueStrikes.some(strike => strike.hasOptions),
      chargePools: (['attacker', 'defender'] as const).map(side => ({
        side, name: side === 'attacker' ? this.attackerToken.name : this.defenderToken.name,
        current: side === 'attacker' ? attacker.derived.charge : defender.derived.charge,
        maximum: Math.max(1, side === 'attacker' ? attacker.derived.charge : defender.derived.charge),
        remaining: remaining[side], reserved: reserved[side]
      })),
      outOfRange: !forecast.attacker.canAct || invalidWeapon || !!selectionError,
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
        const options = availableCombatStrategies(buildUnitProfile(this.attackerToken.actor!, { weaponTags }),
          buildUnitProfile(this.defenderToken.actor!, { weaponTags }));
        const skill = options.find(item => item.key === key);
        if (!skill) {
          ui.notifications?.warn('That Strategy is no longer available.');
          void this.render();
          return;
        }
        const selected = this._strategies.filter(item => item !== skill.key);
        if (input.checked) selected.push(skill.key);
        try {
          if (input.checked) {
            const { attacker, defender, forecast } = this.computeForecast();
            const { cost } = validateCombatStrategies(attacker, selected, defender);
            validateTechniqueSelections(attacker, defender, forecast, this._techniques ?? [], cost);
          }
          this._strategies = selected;
        } catch (error) {
          ui.notifications?.warn(error instanceof Error ? error.message : 'Invalid Strategy selection.');
        }
        void this.render();
      });
    }
    for (const select of this.element.querySelectorAll<HTMLSelectElement>('select[data-technique-side]')) {
      select.addEventListener('change', () => {
        try {
          const side = select.dataset['techniqueSide'];
          if (side !== 'attacker' && side !== 'defender') throw new Error('Choose a valid combat side.');
          const token = side === 'attacker' ? this.attackerToken : this.defenderToken;
          if (!game.user.isGM && !token.actor?.isOwner) throw new Error('Only this unit\'s owner or the GM may select its Techniques.');
          const strike = Number(select.dataset['techniqueStrike']), slot = Number(select.dataset['techniqueSlot']);
          const { attacker, defender, forecast } = this.computeForecast();
          const self = side === 'attacker' ? attacker : defender, foe = side === 'attacker' ? defender : attacker;
          const option = availableCombatTechniques(self, foe).find(item => item.key === select.value);
          if (select.value && !option) throw new Error('That Technique is no longer available.');
          const choices = (this._techniques ?? []).map(choice => ({ ...choice, skills: [...choice.skills] }));
          const choice = choices.find(value => value.side === side && value.strike === strike) ?? { side, strike, skills: [] };
          if (!choices.includes(choice)) choices.push(choice);
          if (option) choice.skills.splice(slot, 1, option.key);
          else choice.skills.splice(slot, 1);
          const selected = choices.filter(value => value.skills.length);
          if (option) {
            const { cost } = validateCombatStrategies(attacker, this._strategies, defender);
            validateTechniqueSelections(attacker, defender, forecast, selected, cost);
          }
          this._techniques = selected;
        } catch (error) {
          ui.notifications?.warn(error instanceof Error ? error.message : 'Invalid Technique selection.');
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

  static _onResetArts(this: HolCombatForecast): void {
    this._techniques = [];
    this._strategies = [];
    void this.render();
  }

  static async _onFight(this: HolCombatForecast): Promise<void> {
    if (this._submittingCombat) return;
    const { forecast, attacker, defender, selectionError } = this.computeForecast();
    if (selectionError) { ui.notifications?.warn(selectionError); return; }
    if (!forecast.attacker.canAct) {
      ui.notifications?.warn('This unit cannot attack with its current weapon at that range.');
      return;
    }
    this._submittingCombat = true;
    try {
      const { cost } = validateCombatStrategies(attacker, this._strategies, defender);
      validateTechniqueSelections(attacker, defender, forecast, this._techniques ?? [], cost);
      await requestCombat(this.attackerToken, this.defenderToken, this._strategies, this._techniques ?? []);
      await this.close();
    } catch (error) {
      console.error('HoL | Could not request combat:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request combat. See the console.');
    } finally {
      this._submittingCombat = false;
    }
  }
}
