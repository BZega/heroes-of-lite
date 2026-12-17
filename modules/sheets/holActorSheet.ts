import { sheetTemplate, WEAPON_GROUP_LABELS } from '../constants.ts';
import { activateSheetTabs, getDragEventData } from '../helpers.ts';
import { buildUnitProfile, terrainChoices, STAT_FLOOR, STAT_LABELS } from '../rules.ts';
import {
    actorSkillContext, canEquipWeapon, checkSkillEligibility, nextSkillLevel, personalSkillSlot, proficiencyAllowance, skillCapForLevel, skillSlotError, slugForSkill, weaponProficiencies,
    type SkillCandidate, type SkillContext
} from '../skills.ts';
import { weaponTags, weaponRefines } from '../refineIndex.ts';
import { STATUS_DEFS, STATUS_KEYS, statusEffects, statusFlags, applyStatus, removeStatus } from '../effects/statuses.ts';
import { syncRefineEffects, supportBonusFrom } from '../effects/buffs.ts';
import { confirmTransform, requestEquipment } from '../combat/authority.ts';
import { hasTransformationWeapon, validateTransform } from '../combat/actions.ts';
import { phaseState } from '../combat/phaseState.ts';
import { rescueState } from '../combat/rescueState.ts';
import type { StatBlock, StatKey, StatusKey, SupportRank } from '../../types/hol.ts';
import HolActionMenu from '../combat/actionMenu.ts';
import { SYSTEM_ID, appTemplate } from '../constants.ts';
import { combatPointBudget, creationPermissions } from '../creation.ts';
import SkillPicker from './skillPicker.ts';
import { manageDivineDice } from '../optionalRules.ts';
import { openStartingShop } from './startingShop.ts';
import CommerceApp from './commerceApp.ts';
import RefineRewardApp from './refineRewardApp.ts';
import { pendingRefineRewards } from '../commerce.ts';
import { promptNonCombatCheck, promptUnitCheck } from '../checks.ts';
import { configureBoss } from '../combat/bosses.ts';
import { openSell } from '../inventoryTransactions.ts';
import { supportLocked } from '../automation/supports.ts';
import { addMutualSupport } from '../supportTransactions.ts';
import { supportedActionSkills } from '../combat/actionSkills.ts';

/** A sheet button that runs a unit action panel command. */
interface SheetUse {
    action: string;
    label: string;
    skillId?: string;
    skillKey?: string;
    method?: string;
    disabled: boolean;
    title: string;
}

export default class HolActorSheet extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.sheets.ActorSheetV2) {
    private _inventoryCleaned = false;
    private _battleModeActive = false;
    private _transformHooks: { name: string; id: number }[] = [];
    private _sheetActions?: HolActionMenu;
    _activeTabId?: string;

    static override DEFAULT_OPTIONS: Record<string, any> = {
        classes: ["heroes-of-lite", "hol-sheet", "actor-sheet", "character-sheet"],
        window: {
            icon: "fas fa-user",
            resizable: true,
            contentClasses: ["standard-form"]
        },
        position: {
            width: 1100,
            height: 920
        },
        form: {
            submitOnChange: true,
            closeOnSubmit: false
        },
        actions: {
            attackTarget: this._onAttackTarget,
            adjustField: this._onAdjustField,
            editPortrait: this._onEditPortrait,
            transform: this._onTransform,
            equipWeapon: this._onEquipWeapon,
            removeItem: this._onRemoveItem,
            toggleBattleMode: this._onToggleBattleMode,
            openEmbeddedItem: this._onOpenEmbeddedItem,
            toggleStatus: this._onToggleStatus,
            setActiveSupport: this._onSetActiveSupport,
            learnSkills: this._onLearnSkills,
            personalSkill: this._onPersonalSkill,
            startingShop: this._onStartingShop,
            shop: this._onShop,
            blacksmith: this._onBlacksmith,
            refineReward: this._onRefineReward,
            divineDice: this._onDivineDice,
            rollCheck: this._onRollCheck,
            bossConfig: this._onBossConfig,
            sellGems: this._onSellGems
        }
    };

    static async _onRollCheck(this: HolActorSheet, _event: Event, element: HTMLElement): Promise<void> {
        try {
            const stat = element.dataset['stat'];
            if (stat) await promptNonCombatCheck(this.document, stat);
            else await promptUnitCheck(this.document);
        } catch (error) {
            console.error('HoL | Check failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Check failed.');
        }
    }

    static async _onBossConfig(this: HolActorSheet): Promise<void> {
        try { await configureBoss(this.document); }
        catch (error) {
            console.error('HoL | Boss configuration failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Boss configuration failed.');
        }
    }

    static async _onSellGems(this: HolActorSheet): Promise<void> {
        try { await openSell(this.document); }
        catch (error) {
            console.error('HoL | Gem redemption failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Gem redemption failed.');
        }
    }

    static override PARTS = {
        form: {
            template: sheetTemplate("character-sheet.html")
        }
    };

    override async _prepareContext(options: Record<string, unknown>): Promise<Record<string, any>> {
        const context = await super._prepareContext(options);
        const actor = this.document as Actor;

        context['name'] = actor.name;
        context['img'] = actor.img;
        context['canEditPortrait'] = actor.isOwner;
        context['refineRewards'] = pendingRefineRewards(actor).length;
        context['type'] = actor.type;
        context['isGM'] = game.user.isGM;
        context['creationComplete'] = !!actor.flags?.[SYSTEM_ID]?.['creationComplete'];
        context['canLearnSkills'] = actor.isOwner && !!actor.system.weaponProficiency && !!actor.system.movementType && !!actor.system.size;
        const assignedSkills = (actor.system.skills ?? []).map((id: string | null) => id ? actor.items.get(id) : null);
        const personalSlot = personalSkillSlot(assignedSkills);
        context['canPersonalSkill'] = actor.isOwner && (game.user.isGM || creationPermissions(actor).personal)
            && !assignedSkills[personalSlot]
            && !skillSlotError({ system: { typeGroup: 'personal' } }, personalSlot, assignedSkills, actor.system.level);
        context['canStartingShop'] = actor.isOwner && (creationPermissions(actor).purchases || creationPermissions(actor).weapons);
        context['divineDiceEnabled'] = !!game.settings.get(SYSTEM_ID, 'divineDice');
        const actionToken = actor.isOwner ? this._transformationToken() : null;
        let actions: Record<string, any> | null = null;
        if (actionToken) {
            if (this._sheetActions?.token !== actionToken) {
                this._sheetActions = new HolActionMenu(actionToken);
                this._sheetActions.embeddedRefresh = () => this.render();
            }
            actions = await this._sheetActions._prepareContext();
            context['sheetActions'] = await foundry.applications.handlebars.renderTemplate(
                appTemplate('action-menu.html'), { ...actions, embedded: true,
                    showMovement: true, showSkills: true, showAttack: true, showItems: true,
                    skills: actions['skills'].filter((skill: { action: unknown; unlock: boolean; teleport: unknown; postCombat: unknown }) =>
                        skill.action || skill.unlock || skill.teleport || skill.postCombat) });
        }

        // Work against a copy so writes in this method do NOT mutate the live actor.
        const sourceSystem = context['system'] || actor.system;
        const system = foundry.utils.deepClone(sourceSystem);
        context['system'] = system;

        // Derivation already happened in the DataModel; the sheet only presents it.
        const unitToken = this._transformationToken()?.document ?? actor.token;
        const profile = buildUnitProfile(actor, { weaponTags, rescuing: unitToken ? !!rescueState(unitToken).carrying : false });
        const combatStats: Partial<StatBlock> = system.stats || {};
        const bonusStats: Partial<StatBlock>  = system.bonuses  || {};
        const tempStats: Partial<StatBlock>   = system.temp   || {};
        const manual = actor.toObject().system;

        context['profile']                 = profile;
        context['currentHP']               = profile.currentHP;
        context['derived']                 = profile.derived;
        context['nonCombat']               = profile.nonCombatStats;
        context['combatStatTotals']        = profile.totals;
        context['traits']                  = profile.traits;
        context['isTransformed']           = profile.isTransformed;
        context['showGauge']               = hasTransformationWeapon(actor) || profile.isTransformed;
        let transformReason = '';
        if (context['showGauge']) {
            const token = this._transformationToken();
            if (!actor.isOwner) transformReason = 'You do not control this unit.';
            else if (!token) transformReason = 'Select exactly one token for this unit.';
            else {
                try {
                    validateTransform(token);
                } catch (error) {
                    transformReason = error instanceof Error ? error.message : 'Transformation availability could not be determined.';
                }
            }
        }
        context['canTransform'] = !transformReason;
        context['transformReason'] = transformReason;
        context['statusList']              = this._statusRows(actor);
        context['statusSummary']           = profile.status.label;
        context['terrainName']             = profile.terrainKey;
        context['terrainHpStart']          = profile.terrainHpStart;
        context['unallocatedPoints']       = profile.unallocatedPoints;
        context['unallocatedCombatPoints'] = profile.unallocatedCombatPoints;
        context['overspentPoints'] = profile.overspentPoints;
        context['overspentCombatPoints'] = profile.overspentCombatPoints;
        context['statCaps']                = profile.caps;
        context['terrainOptions']          = terrainChoices();
        const ground = profile.terrain;
        const effects = [
            ground.avoid ? `${ground.avoid > 0 ? '+' : ''}${ground.avoid} Avoid` : '',
            ground.def ? `${ground.def > 0 ? '+' : ''}${ground.def} Def` : '',
            ground.hpStart ? `${ground.hpStart > 0 ? '+' : ''}${ground.hpStart} HP each phase` : '',
            ground.cureStatus ? 'Cures statuses' : '',
            ground.inflicts ? `Inflicts ${STATUS_DEFS[ground.inflicts as StatusKey]?.label ?? ground.inflicts}` : ''
        ].filter(Boolean);
        context['terrain'] = {
            label: ground.label,
            effects: effects.join(' · ') || 'No bonuses',
            note: profile.skills.has('shadow-gambit') ? 'Shadow Gambit ignores terrain'
                : profile.ignoresTerrain ? 'Fliers ignore Avoid/Def; HP effects still apply'
                : profile.skills.has('coral-cover') ? 'Doubled by Coral Cover' : ''
        };

        const statKeys = Object.keys(STAT_FLOOR) as StatKey[];
        const overCapStats = statKeys.filter(key =>
            (Number(combatStats[key]) || 0) > (key === 'hp' ? profile.caps.hp : profile.caps.stat));
        context['overCapStats'] = overCapStats;

        // Steppers disable at floors, caps and an empty budget instead of letting an update be rejected.
        const unspentCombat = Math.max(0, profile.unallocatedCombatPoints);
        const signed = (value: number, label: string): string => value ? `${value > 0 ? '+' : ''}${value} ${label}` : '';
        context['combatStatRows'] = (Object.entries(STAT_LABELS) as [StatKey, string][]).map(([key, label]) => {
            const base = Number(combatStats[key] ?? STAT_FLOOR[key]) || 0;
            const max = key === 'hp' ? profile.caps.hp : profile.caps.stat;
            const ceiling = Math.max(base, Math.min(max, base + unspentCombat));
            const temp = Number(tempStats[key] ?? 0) || 0;
            const bonus = Number(bonusStats[key] ?? 0) || 0;
            return {
                key, label, base, temp, bonus, max, ceiling,
                total: profile.totals[key],
                manualTemp: Number(manual.temp?.[key] ?? 0) || 0,
                manualBonus: Number(manual.bonuses?.[key] ?? 0) || 0,
                min: STAT_FLOOR[key],
                overCap: overCapStats.includes(key),
                canDecrease: base > STAT_FLOOR[key],
                canIncrease: base < ceiling,
                modifiers: [signed(temp, 'temp'), signed(bonus, 'bonus')].filter(Boolean).join(' · ')
            };
        });
        const combatBudget = combatPointBudget(Number(system.level) || 1);
        context['combatBudget'] = profile.unallocatedCombatPoints < 0 || profile.overspentCombatPoints > 0
            ? { state: 'invalid', text: `${Math.max(-profile.unallocatedCombatPoints, profile.overspentCombatPoints)} over budget / ${combatBudget}` }
            : { state: unspentCombat ? 'remaining' : 'complete', text: `${unspentCombat} unspent / ${combatBudget}` };

        const unspentNonCombat = Math.max(0, profile.unallocatedPoints);
        context['nonCombatRows'] = (['strength', 'intellect', 'perception', 'charisma'] as const).map(key => {
            const value = Number(system.nonCombat?.[key] ?? 0) || 0;
            const ceiling = Math.max(value, Math.min(3, value + unspentNonCombat));
            return { key, label: key.charAt(0).toUpperCase() + key.slice(1), value, ceiling,
                canDecrease: value > 0, canIncrease: value < ceiling };
        });
        context['derivedNonCombatRows'] = ([['fate', 'Luck'], ['finesse', 'Dex'], ['acrobatics', 'Spd']] as const).map(([key, stat]) => ({
            key, label: key.charAt(0).toUpperCase() + key.slice(1), value: profile.nonCombatStats[key],
            formula: `${stat} ÷ 5, max 3`
        }));
        context['nonCombatBudget'] = profile.overspentPoints > 0
            ? { state: 'invalid', text: `${profile.overspentPoints} over budget / 6` }
            : { state: unspentNonCombat ? 'remaining' : 'complete', text: `${unspentNonCombat} unspent / 6` };
        context['canLevelDown'] = (Number(system.level) || 1) > 1;
        context['canTakeDamage'] = profile.currentHP > 0;
        context['canHeal'] = profile.currentHP < profile.totals.hp;

        // Get inventory items
        const inventory = system.inventory || { weapons: [], items: [], equipped: null };
        const weaponIds = Array.from(new Set<string>(inventory.weapons || []));
        const itemIds   = Array.from(new Set<string>(inventory.items   || []));
        const weaponSlots: { item: Item | null; equipped: boolean }[] = [];
        const itemSlots: { item: Item | null; use?: { disabled: boolean; title: string } }[] = [];
        context['weaponSlots'] = weaponSlots;
        context['itemSlots'] = itemSlots;

        // Get equipped weapon first
        if (inventory.equipped) {
            const equippedWeapon = actor.items.get(inventory.equipped);
            if (equippedWeapon) {
                weaponSlots.push({ item: equippedWeapon, equipped: true });
            }
        }

        // Add remaining weapons (skip equipped, skip duplicates)
        const seenWeapons = new Set<string>(inventory.equipped ? [inventory.equipped] : []);
        for (const weaponId of weaponIds) {
            if (seenWeapons.has(weaponId)) continue;
            seenWeapons.add(weaponId);
            const weapon = actor.items.get(weaponId);
            if (weapon && weapon.type === 'weapon') {
                weaponSlots.push({ item: weapon, equipped: false });
            }
        }

        // Fill remaining weapon slots
        while (weaponSlots.length < 5) {
            weaponSlots.push({ item: null, equipped: false });
        }

        // Add items (dedupe by id)
        const seenItems = new Set<string>();
        for (const itemId of itemIds) {
            if (seenItems.has(itemId)) continue;
            seenItems.add(itemId);
            const item = actor.items.get(itemId);
            if (item && (item.type === 'consumable' || item.type === 'item')) {
                itemSlots.push({ item });
            }
        }

        // Fill remaining item slots
        while (itemSlots.length < 4) {
            itemSlots.push({ item: null });
        }

        // Get skills
        const skills: (string | null)[] = system.skills || [];
        const skillCap = skillCapForLevel(Number(system.level) || 1);
        const skillSlots: { item: Item | null; overCap: boolean; unlockLevel: number; issue: string; uses?: SheetUse[] }[] = [];

        // Only render the slots the level has unlocked, plus any stragglers above the
        // cap so leftover skills stay visible and removable.
        const lastOccupied = skills.reduce((last, id, index) => (id ? index : last), -1);
        const slotCount = Math.min(8, Math.max(skillCap, lastOccupied + 1));

        for (let i = 0; i < slotCount; i++) {
            const id = skills[i];
            const skill = id ? actor.items.get(id) ?? null : null;
            // A skill can stop qualifying after a level, movement or proficiency change.
            const verdict = skill
                ? checkSkillEligibility(skill as SkillCandidate, this._skillContext({ ignoreSkillId: id }))
                : { ok: true as const };
            skillSlots.push({
                item: skill,
                overCap: i >= skillCap,
                // Slot i needs level 5*(i-1), the inverse of the cap formula.
                unlockLevel: Math.max(1, (i - 1) * 5),
                issue: !verdict.ok ? `No longer qualifies: it ${verdict.reason}.`
                    : skill && slugForSkill(skill) === 'perform' && actor.flags?.[SYSTEM_ID]?.performStats == null
                        ? 'Configure Perform stat drawbacks using Perform in Skills, or remove and reassign it.' : ''
            });
        }
        context['skillSlots'] = skillSlots;
        this._attachSheetUses(actor, actions, itemSlots, skillSlots);
        context['skillCap'] = skillCap;
        context['skillCount'] = skills.filter(Boolean).length;
        context['skillsOverCap'] = skillSlots.some(slot => slot.overCap);
        context['skillIssues'] = skillSlots.some(slot => slot.issue);
        context['nextSkillLevel'] = nextSkillLevel(Number(system.level) || 1);

        // One dropdown per proficiency a skill has granted beyond the starting one.
        const knownSkills = skillSlots.map(slot => slot.item).filter((item): item is Item => !!item);
        const extraAllowed = proficiencyAllowance(knownSkills) - 1;
        const storedExtras = (system.extraProficiencies || []) as string[];
        context['weaponGroupOptions'] = WEAPON_GROUP_LABELS;
        context['extraProficiencySlots'] = Array.from({ length: extraAllowed }, (_unused, index) => ({
            index,
            value: storedExtras[index] ?? ''
        }));

        // Get supports
        const supports: Record<string, SupportRank> = system.supports || {};
        context['supports'] = supports;
        context['isInfantry'] = system.movementType === 'infantry';

        const activeSupportId: string = system.activeSupport || '';
        context['supportsLocked'] = supportLocked(actor);
        context['supportList'] = Object.entries(supports).map(([actorId, level]) => {
            const partner = game.actors?.get(actorId) ?? null;
            const bonus = partner ? supportBonusFrom(partner, level) : null;
            return {
                id: actorId,
                level,
                name: partner?.name ?? actorId,
                isActive: actorId === activeSupportId,
                mutual: partner?.system?.activeSupport === actor.id,
                rankConflict: !!partner && partner.system?.supports?.[actor.id] !== level,
                bonusText: bonus
                    ? Object.entries(bonus).map(([key, value]) => `${key.toUpperCase()} +${value}`).join(', ')
                    : 'No bonus line set'
            };
        });

        // Calculate HP percentage for battle mode HP bar
        const maxHP = profile.totals.hp;
        context['hpPercent'] = maxHP > 0 ? Math.round((profile.currentHP / maxHP) * 100) : 0;

        return context;
    }

    override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
        super._onRender(context, options);
        if (!this._transformHooks.length) {
            const refresh = (): void => {
                void this.render();
            };
            this._transformHooks = [
                { name: 'controlToken', id: Hooks.on('controlToken', (token: Token) => {
                    if (token.actor?.uuid === this.document.uuid
                      || (!this.document.token && token.document.actorId === this.document.id)) void this.render();
                }) },
                { name: 'updateToken', id: Hooks.on('updateToken', (token: TokenDocument, changes: Record<string, unknown>) => {
                    refresh();
                }) },
                { name: 'targetToken', id: Hooks.on('targetToken', refresh) },
                { name: 'holOptionalRulesChanged', id: Hooks.on('holOptionalRulesChanged', refresh) },
                { name: 'createCombatant', id: Hooks.on('createCombatant', refresh) },
                { name: 'deleteCombatant', id: Hooks.on('deleteCombatant', refresh) },
                { name: 'updateItem', id: Hooks.on('updateItem', refresh) },
                { name: 'updateActor', id: Hooks.on('updateActor', refresh) },
                { name: 'updateCombat', id: Hooks.on('updateCombat', refresh) },
                { name: 'deleteCombat', id: Hooks.on('deleteCombat', refresh) },
                { name: 'updateCombatant', id: Hooks.on('updateCombatant', (combatant: Combatant) => {
                    if (combatant.actor?.uuid === this.document.uuid) refresh();
                }) }
            ];
        }
        this.element.querySelectorAll<HTMLElement>('.sheet-unit-actions').forEach(section => section.addEventListener('click', event => {
            const button = (event.target as Element).closest<HTMLElement>('[data-action]');
            if (!button || button.hasAttribute('disabled')) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            const token = this._transformationToken();
            if (!token || token !== this._sheetActions?.token) {
                ui.notifications.warn('Select exactly one token for this character before using unit actions.');
                return;
            }
            void this._sheetActions.dispatch(button.dataset['action'] ?? '', event, button).catch(error => {
                console.error('HoL | Sheet action failed:', error);
                ui.notifications.error(error instanceof Error ? error.message : 'Sheet action failed.');
            });
        }, { capture: true }));
        // Typed values snap into the stepper's allowed range before the form submits them.
        this.element.querySelectorAll<HTMLInputElement>('.hol-step input[type="number"]').forEach(input => {
            input.addEventListener('change', () => {
                const value = Math.trunc(input.valueAsNumber);
                const min = input.min === '' ? Number.NEGATIVE_INFINITY : Number(input.min);
                const max = input.max === '' ? Number.POSITIVE_INFINITY : Number(input.max);
                input.value = String(Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : input.defaultValue);
            });
        });
        activateSheetTabs(this);
        this._activateDragDrop();
        this._updateBattleHPBar();
        this._restoreBattleMode();
        this._cleanupDuplicateInventory().catch(error => console.error('HoL | Inventory cleanup failed:', error));
    }

    override _onClose(options: Record<string, unknown>): void {
        for (const hook of this._transformHooks) Hooks.off(hook.name, hook.id);
        this._transformHooks = [];
        super._onClose(options);
    }

    /**
     * Report a rejected edit instead of letting it surface as an unhandled promise
     * rejection, which left the sheet looking broken with no explanation.
     */
    override _prepareSubmitData(
        event: Event | null,
        form: HTMLFormElement,
        formData: unknown,
        updateData?: Record<string, unknown>
    ): Record<string, any> {
        try {
            return super._prepareSubmitData(event, form, formData, updateData);
        } catch (error) {
            console.error('HoL | Rejected sheet update:', error);
            ui.notifications?.error(`Heroes of Lite: ${error instanceof Error ? error.message : String(error)}`);
            return {};
        }
    }

    /**
     * One-shot heal for actors whose inventory arrays accumulated duplicate IDs
     * from the previous (buggy) drop handler. Quietly rewrites the arrays so the
     * underlying data matches what we already render.
     */
    async _cleanupDuplicateInventory(): Promise<void> {
        if (this._inventoryCleaned) return;
        this._inventoryCleaned = true;
        const actor = this.document as Actor;
        if (!actor?.isOwner) return;
        const inv = actor.system?.inventory;
        if (!inv) return;
        const weapons = Array.from(inv.weapons || []) as string[];
        const items   = Array.from(inv.items   || []) as string[];
        const dedupWeapons = Array.from(new Set(weapons));
        const dedupItems   = Array.from(new Set(items));
        const update: Record<string, unknown> = {};
        if (dedupWeapons.length !== weapons.length) update['system.inventory.weapons'] = dedupWeapons;
        if (dedupItems.length   !== items.length)   update['system.inventory.items']   = dedupItems;
        if (Object.keys(update).length) {
            await actor.update(update, { diff: false });
        }
    }

    /** Update the battle mode HP bar colour and width based on current HP percentage. */
    _updateBattleHPBar(): void {
        const html = this.element;
        const hpFill = html.querySelector<HTMLElement>('.battle-hp-fill');
        if (!hpFill) return;
        const percent = parseFloat(hpFill.dataset['hpPercent'] ?? '') || 0;
        hpFill.style.width = Math.min(100, Math.max(0, percent)) + '%';
        if (percent > 50) {
            hpFill.style.backgroundColor = '#27ae60';
        } else if (percent > 25) {
            hpFill.style.backgroundColor = '#f39c12';
        } else {
            hpFill.style.backgroundColor = '#e74c3c';
        }
    }

    /** Restore battle mode state after re-render. */
    _restoreBattleMode(): void {
        if (this._battleModeActive) {
            this.element.classList.add('battle-active');
        }
    }

    _activateDragDrop(): void {
        const html = this.element;

        // Make slots droppable
        const dropZones = html.querySelectorAll<HTMLElement>('.weapon-slot, .item-slot, .skill-slot, .support-drop-zone');
        dropZones.forEach(zone => {
            zone.addEventListener('dragover', (event: Event) => {
                event.preventDefault();
                zone.classList.add('drag-over');
            });

            zone.addEventListener('dragleave', () => {
                zone.classList.remove('drag-over');
            });

            zone.addEventListener('drop', (event: Event) => {
                event.preventDefault();
                event.stopPropagation();
                zone.classList.remove('drag-over');
                void this._onDrop(event as DragEvent).catch(error => {
                    console.error('HoL | Inventory drop failed:', error);
                    ui.notifications.error(error instanceof Error ? error.message : 'Could not add this item.');
                });
            });
        });
    }

    override async _onDrop(event: DragEvent): Promise<void> {
        // `currentTarget` is nulled out as soon as this handler awaits, so read the
        // slot metadata synchronously before resolving the dropped document.
        const target = event.currentTarget as HTMLElement | null;
        const slotType = target?.dataset['slotType'];
        const slotIndex = Number.parseInt(target?.dataset['slotIndex'] ?? '', 10);

        const data = getDragEventData(event);

        if (data['type'] === 'Item') {
            const item = await fromUuid(data['uuid']) as Item | null;
            if (!item) return;

            if (slotType === 'weapon' && item.type === 'weapon') {
                await this._addWeaponToInventory(item, slotIndex);
            } else if (slotType === 'item' && (item.type === 'consumable' || item.type === 'item')) {
                await this._addItemToInventory(item, slotIndex);
            } else if (slotType === 'skill' && item.type === 'skill') {
                await this._addSkillToActor(item, slotIndex);
            }
        } else if (data['type'] === 'Actor' && target?.classList.contains('support-drop-zone')) {
            const supportActor = await fromUuid(data['uuid']) as Actor | null;
            if (!supportActor || supportActor.type !== 'unit') throw new Error('Drop a character as a support partner.');
            await this._addSupport(supportActor);
        }
    }

    async _addWeaponToInventory(item: Item, slotIndex: number): Promise<void> {
        const actor = this.document as Actor;
        const inv   = actor.system.inventory || { weapons: [], items: [], equipped: '' };
        const currentWeapons = Array.from(inv.weapons || []) as string[];

        // If an embedded copy already exists, just make sure it's tracked once.
        const existingItem = actor.items.get(item.id);
        if (existingItem === item) {
            if (!currentWeapons.includes(existingItem.id)) {
                const next = Array.from(new Set([...currentWeapons, existingItem.id]));
                await actor.update({ 'system.inventory.weapons': next });
            }
            return;
        }

        const data = item.toObject();
        delete data._id;
        const [created] = await actor.createEmbeddedDocuments('Item', [data]);
        if (!created) throw new Error('The weapon could not be added to the inventory.');

        // Re-read inventory in case anything raced; dedupe by id.
        const after = Array.from(new Set([
            ...Array.from(actor.system.inventory?.weapons || []) as string[],
            created.id
        ]));
        await actor.update({ 'system.inventory.weapons': after });
    }

    async _addItemToInventory(item: Item, slotIndex: number): Promise<void> {
        const actor = this.document as Actor;
        const inv   = actor.system.inventory || { weapons: [], items: [], equipped: '' };
        const currentItems = Array.from(inv.items || []) as string[];

        const existingItem = actor.items.get(item.id);
        if (existingItem === item) {
            if (!currentItems.includes(existingItem.id)) {
                const next = Array.from(new Set([...currentItems, existingItem.id]));
                await actor.update({ 'system.inventory.items': next });
            }
            return;
        }

        const data = item.toObject();
        delete data._id;
        const [created] = await actor.createEmbeddedDocuments('Item', [data]);
        if (!created) throw new Error('The item could not be added to the inventory.');

        const after = Array.from(new Set([
            ...Array.from(actor.system.inventory?.items || []) as string[],
            created.id
        ]));
        await actor.update({ 'system.inventory.items': after });
    }

    async _addSkillToActor(item: Item, slotIndex: number): Promise<void> {
        const actor = this.document as Actor;
        const skills = ((actor.system.skills || []) as (string | null)[]).slice();
        if (!Number.isInteger(slotIndex) || slotIndex < 0) return;

        const level = Number(actor.system.level) || 1;
        const cap = skillCapForLevel(level);
        const replacingSkillId = skills[slotIndex] || null;

        // 1) Slots unlock with level: 2 at L1, one more every 5 levels (rules p.15, p.17).
        if (slotIndex >= cap) {
            const next = nextSkillLevel(level);
            ui.notifications.warn(
                `Slot ${slotIndex + 1} is locked. This unit has ${cap} skill slot(s) at level ${level}`
                + (next ? `; the next unlocks at level ${next}.` : '.')
            );
            return;
        }

        const currentCount = skills.filter(Boolean).length;
        if (!replacingSkillId && currentCount >= cap) {
            ui.notifications.warn(`This unit can only have ${cap} skill(s) at level ${level}.`);
            return;
        }

        // 2) Duplicate check — each skill can only be taken once (rules p.15)
        const dup = actor.items.find(i =>
            i.type === 'skill' &&
            (i.name === item.name || slugForSkill(i) === slugForSkill(item)) &&
            skills.includes(i.id) &&
            i.id !== replacingSkillId
        );
        if (dup) {
            ui.notifications.warn(`${item.name} is already known by this unit. A skill can only be taken once.`);
            return;
        }

        const slotError = skillSlotError(item, slotIndex, skills.map(id => id ? actor.items.get(id) : null), level);
        if (slotError) {
            ui.notifications.warn(slotError);
            return;
        }

        // 3) Group restriction and prerequisites.
        const context = this._skillContext({ ignoreSkillId: replacingSkillId });
        const verdict = checkSkillEligibility(item as SkillCandidate, context);
        if (!verdict.ok) {
            ui.notifications.warn(`Cannot learn ${item.name}: it ${verdict.reason}.`);
            return;
        }

        // ---- All checks passed: embed and assign ----
        let skillId: string;
        const existingItem = actor.items.find(i => i.type === 'skill'
            && (i.name === item.name || slugForSkill(i) === slugForSkill(item)));
        if (existingItem) {
            skillId = existingItem.id;
        } else {
            const created = await actor.createEmbeddedDocuments('Item', [item.toObject()]);
            const first = created[0];
            if (!first) return;
            skillId = first.id;
        }

        skills[slotIndex] = skillId;
        await actor.update({ 'system.skills': skills });
        if (actor.system.skills[slotIndex] !== skillId) return;
        ui.notifications.info(`Learned skill: ${item.name}.`);
    }

    /** The unit facts skill eligibility depends on, optionally ignoring one slot. */
    _skillContext({ ignoreSkillId = null }: { ignoreSkillId?: string | null } = {}): SkillContext {
        const actor = this.document as Actor;
        return actorSkillContext(actor, {
            ignoreSkillId, isGM: game.user.isGM,
            allowPersonal: creationPermissions(actor).personal === true
        });
    }

    /**
     * Inventory and skill "Use" buttons route through the unit action panel, so they share its
     * selected-token, phase, Charge and target validation. Without a selected token they stay disabled.
     */
    _attachSheetUses(
        actor: Actor, actions: Record<string, any> | null,
        itemSlots: { item: Item | null; use?: { disabled: boolean; title: string } }[],
        skillSlots: { item: Item | null; uses?: SheetUse[] }[]
    ): void {
        const noToken = actor.isOwner ? 'Select exactly one of this character\'s tokens on the scene to use this.'
            : 'You do not control this character.';
        const blocked = actions ? String(actions['actionReason'] || '') : noToken;
        const canAct = !!actions?.['canAct'];
        const panelItems = new Map<string, { spent: boolean }>((actions?.['consumables'] ?? [])
            .map((entry: { id: string; spent: boolean }) => [entry.id, entry]));
        for (const slot of itemSlots) {
            if (slot.item?.type !== 'consumable') continue;
            const spent = actions ? !!panelItems.get(slot.item.id)?.spent : Number(slot.item.system?.uses ?? 0) <= 0;
            slot.use = { disabled: !canAct || spent, title: spent ? 'No uses left.' : blocked || 'Use this item.' };
        }

        const actionSkills = new Map(supportedActionSkills(actor).map(skill => [skill.id, skill]));
        const panelSkills = new Map<string, { action?: { cost: number; target: boolean } | null; teleport?: string | null;
            postCombat?: string | null; unlock?: boolean }>((actions?.['skills'] ?? []).map((entry: { id: string }) => [entry.id, entry]));
        for (const slot of skillSlots) {
            if (!slot.item) continue;
            const panel = panelSkills.get(slot.item.id);
            const action = panel?.action ?? actionSkills.get(slot.item.id);
            const uses: SheetUse[] = [];
            if (action) {
                const ready = !!actions?.['configured'] && canAct;
                uses.push({ action: 'actionSkill', label: action.cost ? `Use (${action.cost})` : 'Use', skillId: slot.item.id,
                    disabled: !ready,
                    title: !actions ? noToken : !actions['configured'] ? 'Action skills are used during configured encounter phases.'
                        : blocked || (action.target ? 'Use this skill on your targeted adjacent ally.' : 'Use this skill.') });
            }
            if (panel?.teleport) {
                uses.push({ action: 'movementSkill', label: 'Move', skillKey: panel.teleport, disabled: !actions?.['canTeleport'],
                    title: blocked || 'Use this movement skill.' });
            }
            if (panel?.postCombat) {
                uses.push({ action: 'movementSkill', label: 'Resolve', skillKey: panel.postCombat,
                    disabled: !actions?.['canResolvePostMovement'], title: 'Resolve this declared post-combat movement.' });
            }
            if (panel?.unlock) {
                uses.push({ action: 'interact', label: 'Unlock', method: 'steal', disabled: !canAct,
                    title: blocked || 'Open a targeted adjacent chest or nearby locked door.' });
            }
            if (uses.length) slot.uses = uses;
        }
    }

    static async _onShop(this: HolActorSheet): Promise<void> {
        try { await CommerceApp.open('shop', this.document as Actor); }
        catch (error) {
            console.error('HoL | Could not open shop:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Could not open shop.');
        }
    }

    static async _onBlacksmith(this: HolActorSheet): Promise<void> {
        try { await CommerceApp.open('blacksmith', this.document as Actor); }
        catch (error) {
            console.error('HoL | Could not open blacksmith:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Could not open blacksmith.');
        }
    }

    static async _onRefineReward(this: HolActorSheet): Promise<void> {
        try { await RefineRewardApp.open(this.document as Actor); }
        catch (error) {
            console.error('HoL | Could not claim refinement:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Could not claim refinement.');
        }
    }

    static async _onLearnSkills(this: HolActorSheet): Promise<void> {
        try { await SkillPicker.open(this); }
        catch (error) {
            console.error('HoL | Could not open skill picker:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Could not open skill picker.');
        }
    }

    static async _onPersonalSkill(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        if (!actor.isOwner || (!game.user.isGM && !creationPermissions(actor).personal)) {
            ui.notifications.error('The GM must enable personal skills first.');
            return;
        }
        const skills = (actor.system.skills ?? []) as (string | null)[];
        const assigned = skills.map(id => id ? actor.items.get(id) : null);
        const slot = personalSkillSlot(assigned);
        const error = skillSlotError({ system: { typeGroup: 'personal' } }, slot, assigned, actor.system.level);
        if (error || skills[slot]) {
            ui.notifications.warn(error ?? 'The personal skill slot must be empty. Remove its current skill first.');
            return;
        }
        const result = await foundry.applications.api.DialogV2.prompt({
            window: { title: 'GM-Approved Personal Skill' },
            content: '<p>A personal replaces the Level 1 free-choice skill (or Level 5 for Perform). The GM must approve the design. Written effects require manual adjudication unless they use supported system tags.</p><label>Name<input name="name" required></label><label>Background and effect<textarea name="effect" required></textarea></label>',
            ok: { label: 'Add Personal', callback: (_event: Event, button: HTMLButtonElement) =>
                Object.fromEntries(new FormData(button.form!).entries()) }
        });
        if (!result || typeof result !== 'object') return;
        const values = result as Record<string, unknown>;
        if (!String(values.name).trim() || !String(values.effect).trim()) { ui.notifications.warn('Enter a name and effect.'); return; }
        const [item] = await actor.createEmbeddedDocuments('Item', [{
            name: String(values.name).trim(), type: 'skill', img: 'icons/svg/book.svg',
            system: { type: 'passive', typeGroup: 'personal', prerequisite: ['gmApproval:personal'], effect: String(values.effect) },
            flags: { [SYSTEM_ID]: { personal: true } }
        }]);
        if (item) await this._addSkillToActor(item, slot);
    }

    static async _onStartingShop(this: HolActorSheet): Promise<void> {
        try { await openStartingShop(this.document as Actor); }
        catch (error) {
            console.error('HoL | Starting purchase failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Starting purchase failed.');
        }
    }

    static async _onDivineDice(this: HolActorSheet): Promise<void> {
        try { await manageDivineDice(); }
        catch (error) {
            console.error('HoL | Divine Dice failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Divine Dice failed.');
        }
    }

    /**
     * Every proficiency in effect. Extras beyond what the unit's skills grant are
     * ignored, so losing Dual Wield immediately revokes the proficiency it gave.
     */
    _proficiencies(knownSkills: Item[]): Set<string> {
        const actor = this.document as Actor;
        return weaponProficiencies(actor.system, knownSkills);
    }

    async _addSupport(supportActor: Actor): Promise<void> {
        await addMutualSupport(this.document as Actor, supportActor);
    }

    /** One row per status, showing who inflicted it and how long it has left. */
    _statusRows(actor: Actor): Record<string, unknown>[] {
        const active = new Map<string, ReturnType<typeof statusFlags>>();
        for (const effect of statusEffects(actor)) {
            const status = statusFlags(effect);
            if (status && !effect.disabled) active.set(status.key, status);
        }

        return STATUS_KEYS.map(key => {
            const status = active.get(key);
            return {
                key,
                label: STATUS_DEFS[key].label,
                img: STATUS_DEFS[key].img,
                description: STATUS_DEFS[key].description,
                active: !!status,
                remaining: status?.remaining ?? 0,
                sourceName: status?.sourceName ?? ''
            };
        });
    }

    static async _onToggleStatus(this: HolActorSheet, event: Event, target: HTMLElement): Promise<void> {
        const actor = this.document as Actor;
        const key = target.dataset['status'];
        if (!key) return;

        if (target.dataset['active'] === 'true') await removeStatus(actor, key as StatusKey);
        else await applyStatus(actor, key, { profile: buildUnitProfile(actor, { weaponTags }) });
    }

    static async _onSetActiveSupport(this: HolActorSheet, event: Event, target: HTMLElement): Promise<void> {
        const actor = this.document as Actor;
        const partnerId = target.dataset['supportId'];
        if (!partnerId) return;

        // Only one support may be active per map, so this replaces any previous choice.
        const next = target.dataset['active'] === 'true' ? '' : partnerId;
        await actor.update({ 'system.activeSupport': next });

        const partner = game.actors?.get(partnerId);
        if (next && partner && partner.system?.activeSupport !== actor.id) {
            ui.notifications.info(`${partner.name} must also set ${actor.name} as their active support for the bonus to apply.`);
        }
    }

    /**
     * Step any numeric field up or down. The button carries the document path plus
     * the bounds to clamp to, so one handler serves every stepper on the sheet.
     */
    static async _onAdjustField(this: HolActorSheet, _event: Event, target: HTMLElement): Promise<void> {
        const field = target.dataset['field'];
        if (!field) return;

        const actor = this.document as Actor;
        const delta = Number(target.dataset['delta']) || 0;
        const min = target.dataset['min'] === undefined ? Number.NEGATIVE_INFINITY : Number(target.dataset['min']);
        const max = target.dataset['max'] === undefined ? Number.POSITIVE_INFINITY : Number(target.dataset['max']);

        const current = Number(foundry.utils.getProperty(actor, field)) || 0;
        const next = Math.min(max, Math.max(min, current + delta));
        if (next === current) return;

        await actor.update({ [field]: next });
    }

    _transformationToken(): Token | null {
        const actor = this.document as Actor;
        const matchesActor = (token: Token): boolean =>
            token.actor?.uuid === actor.uuid || (!actor.token && token.document.actorId === actor.id);
        const controlled = (typeof canvas === 'undefined' ? [] : canvas?.tokens?.controlled ?? []).filter(matchesActor);
        const active = controlled.length ? controlled : (actor.getActiveTokens?.() ?? []).filter(matchesActor);
        return active.length === 1 ? active[0]! : null;
    }

    static async _onTransform(this: HolActorSheet): Promise<void> {
        try {
            const token = this._transformationToken();
            if (!token) throw new Error('Select exactly one token for this unit.');
            await confirmTransform(token);
        } catch (error) {
            console.error('HoL | Could not transform:', error);
            ui.notifications?.error(error instanceof Error ? error.message : 'Could not transform. See the console.');
        }
    }

    static async _onEditPortrait(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        if (!actor.isOwner) return;
        try {
            const picker = new foundry.applications.apps.FilePicker.implementation({
                type: 'image',
                current: actor.img,
                callback: (path: string) => {
                    void actor.update({ img: path }).catch(error => {
                        console.error('HoL | Could not update portrait:', error);
                        ui.notifications?.error('Could not update the portrait. See the console for details.');
                    });
                }
            });
            await picker.browse();
        } catch (error) {
            console.error('HoL | Could not open portrait picker:', error);
            ui.notifications?.error('Could not open the portrait picker. See the console for details.');
        }
    }

    static async _onEquipWeapon(this: HolActorSheet, event: Event, target: HTMLElement): Promise<void> {
        const actor = this.document as Actor;
        const weaponId = target.dataset['weaponId'] ?? '';
        const weapon = actor.items.get(weaponId) ?? null;
        const nextId = actor.system.inventory?.equipped === weaponId ? '' : weaponId;
        if (!actor.isOwner || !weapon || !(actor.system.inventory?.weapons ?? []).includes(weaponId)
          || (nextId && !canEquipWeapon(actor, weapon))) {
            ui.notifications?.warn('That weapon is not carried or the unit lacks its proficiency.');
            return;
        }
        const token = this._transformationToken();
        if (token) {
            try {
                await requestEquipment(token, nextId);
            } catch (error) {
                console.error('HoL | Could not request equipment change:', error);
                ui.notifications?.error(error instanceof Error ? error.message : 'Could not change equipment. See the console.');
            }
            return;
        }
        if (game.combat?.combatants.some(entry => entry.actor?.id === actor.id)) {
            ui.notifications.warn('Select exactly one token for this unit to change equipment during an encounter.');
            return;
        }
        await actor.update({ 'system.inventory.equipped': nextId });

        // Refines that buff the wielder only apply while the weapon is held.
        await syncRefineEffects(actor, nextId ? weapon : null, nextId ? weaponRefines(weapon) : []);
    }

    static async _onAttackTarget(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        const token = this._transformationToken();
        if (!actor.isOwner || !token?.actor?.isOwner) {
            ui.notifications.warn('Select exactly one owned token for this character before attacking.');
            return;
        }
        try {
            await HolActionMenu._onAttack.call(new HolActionMenu(token));
        } catch (error) {
            console.error('HoL | Failed to open combat forecast:', error);
            ui.notifications?.error('Could not open the combat forecast. See the console for details.');
        }
    }

    /** Open the sheet for an embedded item (weapon, consumable, skill) on this actor. */
    static _onOpenEmbeddedItem(this: HolActorSheet, event: Event, target: HTMLElement): void {
        event.preventDefault();
        event.stopPropagation();
        const itemId = target.dataset['itemId'];
        if (!itemId) return;
        const item = (this.document as Actor).items.get(itemId);
        item?.sheet?.render(true);
    }

    static async _onRemoveItem(this: HolActorSheet, event: Event, target: HTMLElement): Promise<void> {
        const actor = this.document as Actor;
        const itemId = target.dataset['itemId'];
        const itemType = target.dataset['itemType'];
        if (!itemId) return;

        const inventory = actor.system.inventory || {};

        if (itemType === 'weapon') {
            const weapons = ((inventory.weapons || []) as string[]).filter(id => id !== itemId);
            const update: Record<string, unknown> = { 'system.inventory.weapons': weapons };
            if (inventory.equipped === itemId) update['system.inventory.equipped'] = '';
            await actor.update(update);
        } else if (itemType === 'item') {
            const items = ((inventory.items || []) as string[]).filter(id => id !== itemId);
            await actor.update({ 'system.inventory.items': items });
        } else if (itemType === 'skill') {
            const skills = ((actor.system.skills || []) as (string | null)[]).map(id => id === itemId ? null : id);
            await actor.update({ 'system.skills': skills });
        } else {
            return;
        }

        if (actor.items.get(itemId)) await actor.deleteEmbeddedDocuments('Item', [itemId]);
    }

    /** Toggle between normal mode and battle mode. */
    static _onToggleBattleMode(this: HolActorSheet): void {
        const form = this.element;
        const isActive = form.classList.toggle('battle-active');
        this._battleModeActive = isActive;
        const btn = form.querySelector('.battle-toggle');
        if (btn) {
            btn.innerHTML = isActive
                ? '<i class="fas fa-scroll"></i> Normal Mode'
                : '<i class="fas fa-khanda"></i> Battle Mode';
        }
    }
}
