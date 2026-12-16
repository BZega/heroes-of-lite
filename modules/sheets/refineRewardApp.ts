import { appTemplate } from '../constants.ts';
import { STARTING_WEAPONS } from '../creation.ts';
import { pendingRefineRewards, refineDefinitions, requestCommerce, rewardCatalog, rewardQuote, weaponState } from '../commerce.ts';
import { getDragEventData } from '../helpers.ts';
import { commerceItem, RefinementError, resolveRefine, type CommerceItem } from '../refinement.ts';

const windows = new Map<string, RefineRewardApp>();
function report(error: unknown): void {
  console.error('HoL | Level-up refinement failed:', error);
  ui.notifications.error(error instanceof Error ? error.message : 'Unexpected level-up refinement error. See the console.');
}

export default class RefineRewardApp extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {
  actor: Actor;
  catalog: CommerceItem[];
  eligible: CommerceItem[];
  milestone: number;
  weaponId: string;
  refineId = '';
  selectedSlot = -1;
  private displayedWeaponState?: string;
  private busy = false;
  private actorHook?: number;

  static override DEFAULT_OPTIONS = {
    classes: ['heroes-of-lite', 'hol-sheet', 'refine-reward-app'],
    window: { title: 'Level-Up Refinement', icon: 'fas fa-gem', resizable: true },
    position: { width: 650, height: 600 },
    actions: { claim: this._onClaim }
  };
  static override PARTS = { body: { template: appTemplate('refine-reward.html') } };

  constructor(actor: Actor, catalog: CommerceItem[], eligible: CommerceItem[]) {
    super();
    this.actor = actor;
    this.catalog = catalog;
    this.eligible = eligible;
    this.milestone = pendingRefineRewards(actor)[0] ?? 7;
    this.weaponId = actor.system.inventory.weapons?.[0] ?? '';
  }

  static async open(actor: Actor): Promise<RefineRewardApp> {
    if (actor.type !== 'unit' || !actor.isOwner) throw new Error('Choose a character you own.');
    const existing = windows.get(actor.uuid);
    if (existing) return existing.render({ force: true });
    if (!pendingRefineRewards(actor).length) throw new Error('This character has no unclaimed level-up refinements.');
    const { catalog, eligible } = await rewardCatalog(actor);
    const app = new this(actor, catalog, eligible);
    windows.set(actor.uuid, app);
    try { return await app.render({ force: true }); }
    catch (error) { windows.delete(actor.uuid); throw error; }
  }

  private weapons(): { id: string; name: string; selected: boolean }[] {
    const weapons = (this.actor.system.inventory.weapons ?? []).flatMap((id: string) => {
      const item = this.actor.items.get(id);
      return item?.type === 'weapon' ? [{ id, name: item.name, selected: id === this.weaponId }] : [];
    });
    if (this.milestone === 27 && this.actor.items.filter(item => item.type === 'weapon').length < 2) {
      for (const id of Object.values(STARTING_WEAPONS)) {
        const item = this.eligible.find(entry => entry.id === id && entry.type === 'weapon');
        if (item) weapons.push({ id, name: `New ${item.name} (500g)`, selected: id === this.weaponId });
      }
    }
    return weapons;
  }

  private currentWeapon(): CommerceItem | undefined {
    const owned = this.actor.items.get(this.weaponId);
    return owned ? commerceItem(owned) : this.eligible.find(entry => entry.id === this.weaponId && entry.type === 'weapon');
  }

  private choice(weapon: CommerceItem, item: CommerceItem, index: number): { ids: string[]; quote: ReturnType<typeof rewardQuote> } | undefined {
    const ids = [0, 1].map(index => {
      const id = weapon.system.refines?.[index]?.id;
      return id ? resolveRefine(id, this.catalog).id : '';
    });
    if (ids[index]) return undefined;
    ids[index] = item.id;
    try {
      return { ids, quote: rewardQuote(this.actor, weapon, ids, this.milestone, this.catalog,
        !this.actor.items.get(this.weaponId), this.eligible) };
    } catch (error) {
      if (!(error instanceof RefinementError)) throw error;
      return undefined;
    }
  }

  selectRefine(index: number, id: string): void {
    if (index !== 0 && index !== 1) throw new Error('Choose a valid Attribute slot.');
    if (!id) {
      if (this.selectedSlot === index) { this.refineId = ''; this.selectedSlot = -1; }
      return;
    }
    const weapon = this.currentWeapon();
    const item = this.eligible.find(entry => entry.type === 'refine' && entry.id === id);
    if (!weapon || !item || !this.choice(weapon, item, index)) throw new Error('This Attribute is not eligible for that slot.');
    this.refineId = item.id;
    this.selectedSlot = index;
  }

  async dropRefine(event: DragEvent): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    target.classList.remove('drag-over');
    const data = getDragEventData(event);
    if (data.type !== 'Item') throw new Error('Drop an Attribute from the rules compendium.');
    const dropped = await Item.implementation.fromDropData(data);
    if (!dropped || dropped.type !== 'refine') throw new Error('Drop an Attribute from the rules compendium.');
    const entry = commerceItem(dropped);
    const item = this.eligible.find(candidate => candidate.type === 'refine'
      && (candidate.id === entry.id || candidate.aliases?.includes(entry.id)
        || entry.aliases?.includes(candidate.id)));
    if (!item) throw new Error('This Attribute is not available as a level-up reward.');
    this.selectRefine(Number(target.dataset.rewardSlot), item.id);
    await this.render();
  }

  override async _prepareContext(): Promise<Record<string, unknown>> {
    const weapons = this.weapons();
    const owned = this.actor.items.get(this.weaponId);
    this.displayedWeaponState = owned ? weaponState(owned) : undefined;
    const weapon = this.currentWeapon();
    if (weapon) refineDefinitions(weapon, this.catalog);
    const slots = [0, 1].map(index => {
      const id = weapon?.system.refines?.[index]?.id;
      const existing = id ? resolveRefine(id, this.catalog) : undefined;
      const choices = !existing && weapon ? this.eligible.filter(item => item.type === 'refine'
        && ['basic', 'advanced'].includes(item.system.category)).flatMap(item => {
        const choice = this.choice(weapon, item, index);
        return choice ? [{ item, ...choice }] : [];
      }) : [];
      return { index, label: index === 0 ? 'Slot 1 - Basic' : 'Slot 2 - Basic / Advanced', existing,
        disabled: !weapon || !!existing || !choices.length,
        choices, options: choices.map(({ item }) => ({ id: item.id, name: `${item.name} (${item.system.category})`,
          selected: item.id === this.refineId && index === this.selectedSlot })) };
    });
    const selected = slots[this.selectedSlot]?.choices.find(choice => choice.item.id === this.refineId);
    const price = selected?.quote.price;
    const reason = !weapons.some(weapon => weapon.selected) ? 'Choose a weapon.'
      : !slots.some(slot => slot.choices.length) ? 'No eligible Attributes are available for this weapon.'
      : !selected ? 'Choose an Attribute.'
      : this.actor.system.money < price! ? 'Not enough Gold for the new weapon.' : '';
    return {
      actorName: this.actor.name, gold: this.actor.system.money,
      milestones: pendingRefineRewards(this.actor).map(level => ({ level, selected: level === this.milestone })),
      weapons, slots,
      description: String(selected?.item.system.description ?? '').replace(/<[^>]*>/g, ''),
      preview: selected?.quote.system, price, reason, canClaim: !reason && !this.busy
    };
  }

  override _onRender(context: Record<string, unknown>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this.element.querySelectorAll<HTMLSelectElement>('[data-milestone], [data-weapon], [data-reward-refine]')
      .forEach(select => select.addEventListener('change', () => {
        if (select.hasAttribute('data-milestone')) {
          this.milestone = Number(select.value);
          this.weaponId = this.actor.system.inventory.weapons?.[0] ?? '';
          this.refineId = '';
          this.selectedSlot = -1;
        } else if (select.hasAttribute('data-weapon')) {
          this.weaponId = select.value;
          this.refineId = '';
          this.selectedSlot = -1;
        } else {
          try { this.selectRefine(Number(select.dataset.rewardRefine), select.value); }
          catch (error) { report(error); }
        }
        void this.render().catch(report);
      }));
    this.element.querySelectorAll<HTMLElement>('[data-reward-drop]').forEach(slot => {
      slot.addEventListener('dragover', event => { event.preventDefault(); slot.classList.add('drag-over'); });
      slot.addEventListener('dragleave', () => slot.classList.remove('drag-over'));
      slot.addEventListener('drop', event => { void this.dropRefine(event).catch(report); });
    });
    if (this.actorHook === undefined) this.actorHook = Hooks.on('updateActor', (actor: Actor) => {
      if (actor === this.actor && !this.busy) void this.render().catch(report);
    });
  }

  override _onClose(options: Record<string, unknown>): void {
    if (this.actorHook !== undefined) Hooks.off('updateActor', this.actorHook);
    this.actorHook = undefined;
    windows.delete(this.actor.uuid);
    super._onClose(options);
  }

  static async _onClaim(this: RefineRewardApp): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!this.weapons().some(weapon => weapon.selected)) throw new Error('Choose an eligible weapon.');
      const item = this.eligible.find(entry => entry.type === 'refine' && entry.id === this.refineId);
      const weapon = this.currentWeapon();
      const choice = weapon && item && this.choice(weapon, item, this.selectedSlot);
      if (!choice) throw new Error('Choose an eligible Attribute.');
      const owned = this.actor.items.get(this.weaponId);
      await requestCommerce(this.actor, {
        kind: 'reward', revision: '', milestone: this.milestone, refines: choice.ids, price: choice.quote.price,
        ...(owned ? { weaponId: owned.id, weaponState: this.displayedWeaponState ?? weaponState(owned) }
          : { baseId: this.weaponId })
      });
      ui.notifications.info('Level-up refinement claimed.');
      const remaining = pendingRefineRewards(this.actor);
      if (!remaining.length) { await this.close(); return; }
      this.milestone = remaining[0]!;
      this.weaponId = this.actor.system.inventory.weapons?.[0] ?? '';
      this.refineId = '';
      this.selectedSlot = -1;
      const { catalog, eligible } = await rewardCatalog(this.actor);
      this.catalog = catalog;
      this.eligible = eligible;
    } catch (error) { report(error); }
    finally {
      this.busy = false;
      if (this.element?.isConnected) await this.render().catch(report);
    }
  }
}

export function registerRefineRewardPrompts(): void {
  Hooks.on('updateActor', (actor: Actor, changes: Record<string, unknown>) => {
    const level = changes['system.level'] ?? (changes.system as Record<string, unknown> | undefined)?.level;
    if (level === undefined || actor.type !== 'unit' || !pendingRefineRewards(actor).length) return;
    const owners = (game.users.contents ?? []).filter(user => user.active && !user.isGM && actor.testUserPermission(user, 'OWNER'))
      .sort((a, b) => a.id.localeCompare(b.id));
    const user = owners.find(user => user.character?.uuid === actor.uuid) ?? owners[0] ?? game.users.activeGM;
    if (user?.id === game.user.id) void RefineRewardApp.open(actor).catch(report);
  });
}
