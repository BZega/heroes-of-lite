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
import { creationPermissions, escapeHTML, openCreation } from '../creation.ts';
import SkillPicker from './skillPicker.ts';
import { manageDivineDice } from '../optionalRules.ts';
import { openStartingShop } from './startingShop.ts';
import CommerceApp from './commerceApp.ts';
import { pendingRefineRewards } from '../commerce.ts';
import { promptNonCombatCheck, promptUnitCheck } from '../checks.ts';
import { configureBoss } from '../combat/bosses.ts';
import { openSell } from '../inventoryTransactions.ts';
import { supportLocked } from '../automation/supports.ts';

export default class HolActorSheet extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.sheets.ActorSheetV2) {
    private _inventoryCleaned = false;
    private _battleModeActive = false;
    private _attackListeners?: AbortController;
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
            adjustField: this._onAdjustField,
            editPortrait: this._onEditPortrait,
            incrementCharge: this._onIncrementCharge,
            decrementCharge: this._onDecrementCharge,
            transform: this._onTransform,
            equipWeapon: this._onEquipWeapon,
            removeItem: this._onRemoveItem,
            toggleBattleMode: this._onToggleBattleMode,
            openEmbeddedItem: this._onOpenEmbeddedItem,
            toggleStatus: this._onToggleStatus,
            setActiveSupport: this._onSetActiveSupport,
            createCharacter: this._onCreateCharacter,
            learnSkills: this._onLearnSkills,
            optionalRules: this._onOptionalRules,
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
        context['canPersonalSkill'] = actor.isOwner && (game.user.isGM || creationPermissions(actor).personal);
        context['canStartingShop'] = actor.isOwner && (creationPermissions(actor).purchases || creationPermissions(actor).weapons);
        context['divineDiceEnabled'] = !!game.settings.get(SYSTEM_ID, 'divineDice');
        const actionToken = actor.isOwner ? this._transformationToken() : null;
        if (actionToken) {
            if (this._sheetActions?.token !== actionToken) {
                this._sheetActions = new HolActionMenu(actionToken);
                this._sheetActions.embeddedRefresh = () => this.render();
            }
            context['sheetActions'] = await foundry.applications.handlebars.renderTemplate(
                appTemplate('action-menu.html'), { ...await this._sheetActions._prepareContext(), embedded: true });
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

        const statKeys = Object.keys(STAT_FLOOR) as StatKey[];
        const overCapStats = statKeys.filter(key =>
            (Number(combatStats[key]) || 0) > (key === 'hp' ? profile.caps.hp : profile.caps.stat));
        context['overCapStats'] = overCapStats;

        context['combatStatRows'] = (Object.entries(STAT_LABELS) as [StatKey, string][]).map(([key, label]) => ({
            key,
            label,
            total:   profile.totals[key],
            base:    Number(combatStats[key] ?? STAT_FLOOR[key]) || 0,
            temp:    Number(tempStats[key] ?? 0) || 0,
            bonus:   Number(bonusStats[key] ?? 0) || 0,
            min:     STAT_FLOOR[key],
            max:     key === 'hp' ? profile.caps.hp : profile.caps.stat,
            overCap: overCapStats.includes(key)
        }));

        // Get inventory items
        const inventory = system.inventory || { weapons: [], items: [], equipped: null };
        const weaponIds = Array.from(new Set<string>(inventory.weapons || []));
        const itemIds   = Array.from(new Set<string>(inventory.items   || []));
        const weaponSlots: { item: Item | null; equipped: boolean }[] = [];
        const itemSlots: { item: Item | null }[] = [];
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
        const skillSlots: { item: Item | null; overCap: boolean; unlockLevel: number; issue: string }[] = [];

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
                    if (token.actor?.uuid === this.document.uuid) void this.render();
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
        this._activateAttackButtons();
        this.element.querySelector<HTMLElement>('.sheet-unit-actions')?.addEventListener('click', event => {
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
        }, { capture: true });
        activateSheetTabs(this);
        this._activateDragDrop();
        this._updateBattleHPBar();
        this._restoreBattleMode();
        this._cleanupDuplicateInventory().catch(error => console.error('HoL | Inventory cleanup failed:', error));
    }

    override _onClose(options: Record<string, unknown>): void {
        for (const hook of this._transformHooks) Hooks.off(hook.name, hook.id);
        this._transformHooks = [];
        this._attackListeners?.abort();
        super._onClose(options);
    }

    _activateAttackButtons(): void {
        this._attackListeners?.abort();
        this._attackListeners = new AbortController();
        this.element.querySelectorAll<HTMLButtonElement>('.hol-attack-button').forEach(button => {
            button.addEventListener('click', event => {
                event.preventDefault();
                void HolActorSheet._onAttackTarget.call(this);
            }, { signal: this._attackListeners!.signal });
        });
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
        const dropZones = html.querySelectorAll<HTMLElement>('.weapon-slot, .item-slot, .skill-slot, .support-slot');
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
        } else if (data['type'] === 'Actor' && target?.classList.contains('support-slot')) {
            const supportActor = await fromUuid(data['uuid']) as Actor | null;
            if (supportActor && supportActor.type === 'unit') {
                await this._addSupport(supportActor);
            }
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

    static async _onCreateCharacter(this: HolActorSheet): Promise<void> {
        try { await openCreation(this.document as Actor); }
        catch (error) {
            console.error('HoL | Character creation failed:', error);
            ui.notifications.error(error instanceof Error ? error.message : 'Character creation failed.');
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
        try { await CommerceApp.open('reward', this.document as Actor); }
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

    static async _onOptionalRules(this: HolActorSheet): Promise<void> {
        if (!game.user.isGM) { ui.notifications.error('Only the GM may edit optional rules.'); return; }
        const actor = this.document as Actor;
        const permissions = creationPermissions(actor);
        const choices = {
            personal: 'Allow GM-approved personal skill (replaces the free-choice starting skill)',
            higherLevel: 'Allow higher-level creation at the current sheet level',
            purchases: 'Allow additional starting consumable purchases',
            weapons: 'Allow additional starting weapons (joining mid-campaign)'
        };
        const worldChoices = {
            divineDice: 'Divine Dice (party-wide shared 1, 10 and 20)',
            classicMode: 'Classic Mode (party-wide KO deadline and removal)',
            classicMapOnly: 'Classic variant: remove only for the current map'
        };
        const result = await foundry.applications.api.DialogV2.prompt({
            window: { title: 'Optional Rules - GM Only' },
            content: Object.entries(choices).map(([key, label]) => `<label><input type="checkbox" name="${key}" ${permissions[key as keyof typeof permissions] ? 'checked' : ''}> ${escapeHTML(label)}</label>`).join('')
                + '<h3>Party-wide Optional Rules</h3><p>These affect the whole world, not just this character.</p>'
                + Object.entries(worldChoices).map(([key, label]) => `<label><input type="checkbox" name="${key}" ${game.settings.get(SYSTEM_ID, key) ? 'checked' : ''}> ${escapeHTML(label)}</label>`).join(''),
            ok: { label: 'Save Permissions', callback: (_event: Event, button: HTMLButtonElement) =>
                Object.fromEntries([...Object.keys(choices), ...Object.keys(worldChoices)].map(key => [key, new FormData(button.form!).has(key)])) }
        });
        if (result && typeof result === 'object') {
            const values = result as Record<string, boolean>;
            await actor.setFlag(SYSTEM_ID, 'creationPermissions', {
                ...Object.fromEntries(Object.keys(choices).map(key => [key, !!values[key]])),
                startingLevel: values.higherLevel ? actor.system.level : 1
            });
            for (const key of Object.keys(worldChoices)) await game.settings.set(SYSTEM_ID, key, !!values[key]);
            await this.render();
        }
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
        const actor = this.document as Actor;
        const supports: Record<string, SupportRank> = { ...actor.system.supports };

        if (!supports[supportActor.id]) {
            supports[supportActor.id] = 'C';
            await actor.update({ 'system.supports': supports });
        }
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

    static async _onIncrementCharge(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        await actor.update({ 'system.charge': (actor.system.charge || 0) + 1 });
    }

    static async _onDecrementCharge(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        const currentCharge = actor.system.charge || 0;
        if (currentCharge > 0) {
            await actor.update({ 'system.charge': currentCharge - 1 });
        }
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
        if (!weapon || !canEquipWeapon(actor, weapon)) {
            ui.notifications?.warn('That weapon is not carried or the unit lacks its proficiency.');
            return;
        }
        if ((phaseState(game.combat)?.index ?? -1) >= 0
          && game.combat?.combatants.some(entry => entry.actor?.uuid === actor.uuid)) {
            const matches = (canvas?.tokens?.placeables ?? []).filter(token => token.actor?.uuid === actor.uuid);
            const selected = matches.filter(token => (canvas?.tokens?.controlled ?? []).includes(token));
            const tokens = selected.length ? selected : matches;
            if (tokens.length !== 1) {
                ui.notifications?.warn('Select exactly one token for this unit to equip during a phase.');
                return;
            }
            try {
                await requestEquipment(tokens[0]!, weaponId);
            } catch (error) {
                console.error('HoL | Could not request equipment change:', error);
                ui.notifications?.error(error instanceof Error ? error.message : 'Could not change equipment. See the console.');
            }
            return;
        }
        await actor.update({ 'system.inventory.equipped': weaponId });

        // Refines that buff the wielder only apply while the weapon is held.
        await syncRefineEffects(actor, weapon, weapon ? weaponRefines(weapon) : []);
    }

    static async _onAttackTarget(this: HolActorSheet): Promise<void> {
        const actor = this.document as Actor;
        const matchesActor = (token: Token): boolean =>
            token.actor?.uuid === actor.uuid || (!actor.token && token.document.actorId === actor.id);
        const controlled = (canvas?.tokens?.controlled ?? []).filter(matchesActor);
        const active = controlled.length ? controlled : actor.getActiveTokens().filter(matchesActor);
        if (active.length !== 1) {
            ui.notifications?.warn('Select exactly one token for this character before attacking.');
            return;
        }
        const targets = Array.from(game.user.targets);
        if (targets.length !== 1) {
            ui.notifications?.warn('Target exactly one unit first.');
            return;
        }
        try {
            const { default: HolCombatForecast } = await import('../combat/forecast.ts');
            await HolCombatForecast.open(active[0], targets[0]);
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
