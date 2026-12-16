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
import { availableCombatStrategies, strategyCost, validateCombatStrategies } from './strategies.ts';
import { phaseRound, phaseState } from './phaseState.ts';
import { rescueCombatContext } from './rescue.ts';
import { isCarried } from './rescueState.ts';
import type { CombatStrategy } from './strategies.ts';
import type { CombatForecast, ForecastSide, UnitProfile } from '../../types/hol.ts';
import { promptStaffEffect } from './staff.ts';
import { availableCombatTechniques, techniqueCost, techniqueReservations, validateTechniqueSelections } from './techniques.ts';
import { onIncomingDamage } from './skillLifecycle.ts';
import type { CombatSide, CombatTechnique, StrategyParameters, StrikeTechniqueSelection } from '../../types/hol.ts';
import { performanceContext } from './performance.ts';
import { validateStrategyEffects } from './strategyEffects.ts';
import { boardCombatContext } from './boardSkills.ts';
import { attackerTargetCell, bossCombatContext, chooseTargetCell, targetedDistance, targetCell } from './bosses.ts';
import { loadSiege, siegeEmplacementId, siegeProfile, type SiegeUse } from './siege.ts';
import { profileAtTargetCell } from '../automation/terrain.ts';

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
  private _boardHooks: [string, number][] = [];
  private _strategies: CombatStrategy[] = [];
  private _techniques: StrikeTechniqueSelection[] = [];
  private _strategyParameters: StrategyParameters = {};
  private _targetCell?: string;
  private _siege?: SiegeUse;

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

  constructor(attackerToken: Token, defenderToken: Token, options: Record<string, unknown> = {},
    combatOptions: { targetCell?: string; siege?: SiegeUse } = {}) {
    super(options);
    this.attackerToken = attackerToken;
    this.defenderToken = defenderToken;
    this._targetCell = combatOptions.targetCell;
    this._siege = combatOptions.siege;
    const { attacker, defender, distance, forecast } = this.computeForecast();
    const boost = Math.ceil(distance - forecast.attacker.range.max);
    const parameters = { curvedShot: { boost, attacks: 1 } };
    if (boost < 1 || boost > 5
      || !availableCombatStrategies(attacker, defender).some(skill => skill.key === 'curved-shot')
      || strategyCost(attacker, 'curved-shot', parameters) > attacker.derived.charge) return;
    this._strategies = ['curved-shot'];
    this._strategyParameters = parameters;
    const extended = this.computeForecast();
    if (extended.selectionError || !extended.forecast.attacker.canAct) {
      this._strategies = [];
      this._strategyParameters = {};
    }
  }

  /** Open a forecast for the given tokens, validating the pairing first. */
  static async open(attackerToken?: Token | null, defenderToken?: Token | null,
    options: { siegeId?: string } = {}): Promise<HolCombatForecast | null> {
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
    if (attackerToken.actor.type !== 'unit' || !defenderToken.actor
      || (defenderToken.actor.type !== 'unit' && defenderToken.actor.type !== 'mapObject')) {
      ui.notifications?.warn('Select a unit and target an enemy or cracked wall.');
      return null;
    }
    const targetProfile = buildUnitProfile(defenderToken.actor, { weaponTags });
    if (targetProfile.mapObject && (targetProfile.mapObject !== 'wall' || targetProfile.currentHP <= 0)) {
      ui.notifications?.warn('Only intact cracked walls can be attacked. Use Steal or a Chest Key to open a chest.');
      return null;
    }
    const profile = buildUnitProfile(attackerToken.actor, { weaponTags });
    const cell = await chooseTargetCell(defenderToken.document);
    if (cell === null) return null;
    const siege = options.siegeId ? await loadSiege(attackerToken.document, options.siegeId) : undefined;
    if (!siege && profile.equipped?.group === 'staff' && !targetProfile.mapObject) {
      const combat = await promptStaffEffect(attackerToken, defenderToken, profile.skills.has('wrathful-staff'));
      if (!combat) return null;
    }
    const app = new this(attackerToken, defenderToken, {}, { targetCell: cell, ...(siege ? { siege } : {}) });
    return app.render({ force: true }) as Promise<HolCombatForecast>;
  }

  /** Recompute the forecast from the live documents. */
  computeForecast(): ForecastSnapshot & { distance: number } {
    const origin = attackerTargetCell(this.attackerToken.document, this.defenderToken.document, this._targetCell);
    const attacker = this._siege ? siegeProfile(this.attackerToken.actor!, this._siege, this.attackerToken.document, origin)
      : profileAtTargetCell(this.attackerToken.actor!, this.attackerToken.document, origin);
    const defender = profileAtTargetCell(this.defenderToken.actor!, this.defenderToken.document,
      targetCell(this.defenderToken.document, this._targetCell));
    const distance = targetedDistance(this.attackerToken.document, this.defenderToken.document, this._targetCell);
    const args = { attacker, defender, distance, turn: phaseRound(game.combat) || 1,
      context: { ...rescueCombatContext(this.attackerToken.document, this.defenderToken.document),
        ...boardCombatContext(this.attackerToken.document, this.defenderToken.document),
        ...bossCombatContext(this.attackerToken.document, this.defenderToken.document, this._targetCell),
        ...performanceContext(this.attackerToken.actor!, this.defenderToken.actor!),
        attackerStrategies: this._strategies, strategyParameters: this._strategyParameters ?? {} } };
    const cost = this._strategies.reduce((sum, key) => sum + strategyCost(attacker, key, this._strategyParameters), 0);
    const selections = this._techniques ?? [];
    const reserved = techniqueReservations(attacker, defender, selections, cost);
    let selectionError = '';
    let forecast: CombatForecast;
    try {
      validateCombatStrategies(attacker, this._strategies, defender, this._strategyParameters);
      validateStrategyEffects(this.attackerToken.document, this.defenderToken.document, this._strategies);
      forecast = buildForecast({ ...args, context: { ...args.context, techniques: selections } });
    } catch (error) {
      selectionError = error instanceof Error ? error.message : 'Combat Art selections could not be validated.';
      forecast = buildForecast({ ...args, context: { ...args.context, attackerStrategies: [], strategyParameters: {} } });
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
    const sideContext = (token: Token, profile: UnitProfile, side: ForecastSide, foe: UnitProfile, foeSide: ForecastSide) => ({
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
      markers: profile.markers ?? 0,
      barrier: side.barrier,
      terrain: profile.terrain.label,
      damage: onIncomingDamage(side, foeSide, foe.currentHP, false, profile.currentHP, profile.totals.hp),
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
      potential: onIncomingDamage(side, foeSide, foe.currentHP, false, profile.currentHP, profile.totals.hp) * side.attackCount
    });

    const weapons = (this._siege ? [] : (this.attackerToken.actor?.system.inventory?.weapons ?? []) as string[])
      .map(id => this.attackerToken.actor?.items.get(id))
      .filter((item): item is Item => !!item && !!this.attackerToken.actor && canEquipWeapon(this.attackerToken.actor, item))
      .map(item => ({
        id: item.id,
        name: item.name,
        equipped: item.id === this.attackerToken.actor?.system.inventory?.equipped
      }));
    const invalidWeapon = [this.attackerToken.actor, this.defenderToken.actor].some(actor => {
      if (this._siege && actor === this.attackerToken.actor) return false;
      const id = actor?.system.inventory?.equipped;
      if (!actor || !id) return false;
      const item = actor.items.get(id);
      return !item || !canEquipWeapon(actor, item);
    });

    return {
      targetedSquare: this._targetCell ?? '0,0',
      siegeName: this._siege?.weapon.name,
      siegeAmmo: this._siege ? this._siege.ammo === null ? 'unlimited' : this._siege.ammo : '',
      distance,
      spdDiff: forecast.spdDiff,
      vantage: forecast.vantage,
      desperation: forecast.desperation,
      attacker: sideContext(this.attackerToken, attacker, forecast.attacker, defender, forecast.defender),
      defender: sideContext(this.defenderToken, defender, forecast.defender, attacker, forecast.attacker),
      order: forecast.order,
      weapons,
      phaseConfigured: (phaseState(game.combat)?.index ?? -1) >= 0,
      invalidWeapon,
      hasSelectedWeapon: !!this._siege || weapons.some(weapon => weapon.equipped),
      strategies: availableCombatStrategies(attacker, defender).map(skill => {
        const parameters = this._strategyParameters ?? {};
        const selected = this._strategies.includes(skill.key);
        const cost = strategyCost(attacker, skill.key, parameters);
        const budget = remaining.attacker + (selected ? cost : 0);
        const variable = skill.key === 'bane' || skill.key === 'curved-shot';
        const value = skill.key === 'bane' ? parameters.bane ?? 1 : parameters.curvedShot?.boost ?? 1;
        const attacks = parameters.curvedShot?.attacks ?? 1;
        let reason = '';
        try { validateStrategyEffects(this.attackerToken.document, this.defenderToken.document, [skill.key]); }
        catch (error) { reason = error instanceof Error ? error.message : 'Strategy unavailable.'; }
        return {
          ...skill, cost, selected, variable, curved: skill.key === 'curved-shot',
          reason, disabled: !selected && (!!reason || cost > remaining.attacker),
          values: variable ? Array.from({ length: 5 }, (_, index) => {
            const x = index + 1;
            return { value: x, selected: x === value, disabled: (1 + x) * (skill.key === 'curved-shot' ? attacks : 1) > budget };
          }) : [],
          attacks: skill.key === 'curved-shot'
            ? Array.from({ length: forecast.attacker.strikesPerAttack * (forecast.attackerFollowUp ? 2 : 1) }, (_, index) => ({
              value: index + 1, selected: index + 1 === attacks, disabled: (1 + value) * (index + 1) > budget
            })) : []
        };
      }),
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
      rangeHint: defender.mapObject === 'wall' && defender.currentHP <= 0
        ? 'This wall is destroyed and is now passable.'
        : invalidWeapon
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
            const { cost } = validateCombatStrategies(attacker, selected, defender, this._strategyParameters);
            validateTechniqueSelections(attacker, defender, forecast, this._techniques ?? [], cost);
          }
          this._strategies = selected;
          if (!input.checked) {
            this._strategyParameters ??= {};
            if (skill.key === 'bane') delete this._strategyParameters.bane;
            if (skill.key === 'curved-shot') delete this._strategyParameters.curvedShot;
          }
        } catch (error) {
          ui.notifications?.warn(error instanceof Error ? error.message : 'Invalid Strategy selection.');
        }
        void this.render();
      });
    }
    for (const select of this.element.querySelectorAll<HTMLSelectElement>('select[data-strategy-value]')) {
      select.addEventListener('change', () => {
        const previous = this._strategyParameters;
        try {
          const parameters = { ...previous };
          const key = select.dataset['strategyValue'];
          if (key === 'bane') parameters.bane = Number(select.value);
          else parameters.curvedShot = {
            boost: key === 'curved-shot' ? Number(select.value) : parameters.curvedShot?.boost ?? 1,
            attacks: key === 'curved-attacks' ? Number(select.value) : parameters.curvedShot?.attacks ?? 1
          };
          this._strategyParameters = parameters;
          const snapshot = this.computeForecast();
          if (snapshot.selectionError) throw new Error(snapshot.selectionError);
        } catch (error) {
          this._strategyParameters = previous;
          ui.notifications?.warn(error instanceof Error ? error.message : 'Invalid Strategy options.');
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
            const { cost } = validateCombatStrategies(attacker, this._strategies, defender, this._strategyParameters);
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
        if (actor.uuid === this.attackerToken.actor?.uuid || actor.uuid === this.defenderToken.actor?.uuid
          || this.attackerToken.document.parent?.tokens?.some(token => token.actor?.uuid === actor.uuid)) void this.render();
      });
      for (const event of ['updateToken', 'createToken', 'deleteToken', 'updateCombat', 'updateScene', 'createItem', 'updateItem', 'deleteItem',
        'createActiveEffect', 'updateActiveEffect', 'deleteActiveEffect']) {
        this._boardHooks.push([event, Hooks.on(event, () => { void this.render(); })]);
      }
    }
  }

  override _onClose(options: Record<string, unknown>): void {
    if (this._actorHook !== null) Hooks.off('updateActor', this._actorHook);
    this._actorHook = null;
    for (const [event, id] of this._boardHooks) Hooks.off(event, id);
    this._boardHooks = [];
    super._onClose(options);
  }

  static async _onCancel(this: HolCombatForecast): Promise<void> {
    await this.close();
  }

  static _onResetArts(this: HolCombatForecast): void {
    this._techniques = [];
    this._strategies = [];
    this._strategyParameters = {};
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
      const { cost } = validateCombatStrategies(attacker, this._strategies, defender, this._strategyParameters);
      validateTechniqueSelections(attacker, defender, forecast, this._techniques ?? [], cost);
      await requestCombat(this.attackerToken, this.defenderToken, this._strategies, this._techniques ?? [], this._strategyParameters ?? {}, {
        ...(this._targetCell !== undefined ? { targetCell: this._targetCell } : {}),
        ...(this._siege ? { siegeId: siegeEmplacementId(this._siege.emplacement) } : {})
      });
      await this.close();
    } catch (error) {
      console.error('HoL | Could not request combat:', error);
      ui.notifications?.error(error instanceof Error ? error.message : 'Could not request combat. See the console.');
    } finally {
      this._submittingCombat = false;
    }
  }
}
