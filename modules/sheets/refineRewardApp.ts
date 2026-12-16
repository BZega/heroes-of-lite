import { appTemplate } from '../constants.ts';
import { STARTING_WEAPONS } from '../creation.ts';
import { pendingRefineRewards, requestCommerce, rewardCatalog, rewardQuote, weaponState } from '../commerce.ts';
import { resolveRefine, type CommerceItem } from '../refinement.ts';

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

  private choice(item: CommerceItem): { ids: string[]; quote: ReturnType<typeof rewardQuote> } | undefined {
    const weapon = this.actor.items.get(this.weaponId) ?? this.eligible.find(entry =>
      entry.id === this.weaponId && entry.type === 'weapon');
    if (!weapon) return undefined;
    const current = [0, 1].map(index => {
      const id = weapon.system.refines?.[index]?.id;
      return id ? resolveRefine(id, this.catalog).id : '';
    });
    for (const index of [0, 1]) {
      if (current[index]) continue;
      const ids = [...current];
      ids[index] = item.id;
      try {
        return { ids, quote: rewardQuote(this.actor, weapon, ids, this.milestone, this.catalog,
          !this.actor.items.get(this.weaponId), this.eligible) };
      } catch {
        // Ineligible options are excluded; the transaction validates the chosen option again.
      }
    }
    return undefined;
  }

  override async _prepareContext(): Promise<Record<string, unknown>> {
    const weapons = this.weapons();
    const owned = this.actor.items.get(this.weaponId);
    this.displayedWeaponState = owned ? weaponState(owned) : undefined;
    const choices = this.eligible.filter(item => item.type === 'refine'
      && ['basic', 'advanced'].includes(item.system.category)).flatMap(item => {
      const choice = this.choice(item);
      return choice ? [{ item, ...choice }] : [];
    });
    const selected = choices.find(choice => choice.item.id === this.refineId);
    const price = selected?.quote.price;
    const reason = !weapons.some(weapon => weapon.selected) ? 'Choose a weapon.'
      : !choices.length ? 'No eligible Attributes are available for this weapon.'
      : !selected ? 'Choose an Attribute.'
      : this.actor.system.money < price! ? 'Not enough Gold for the new weapon.' : '';
    return {
      actorName: this.actor.name, gold: this.actor.system.money,
      milestones: pendingRefineRewards(this.actor).map(level => ({ level, selected: level === this.milestone })),
      weapons, options: choices.map(({ item }) => ({ id: item.id, name: `${item.name} (${item.system.category})`,
        selected: item.id === this.refineId })),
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
        } else if (select.hasAttribute('data-weapon')) {
          this.weaponId = select.value;
          this.refineId = '';
        } else this.refineId = select.value;
        void this.render().catch(report);
      }));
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
      const choice = item && this.choice(item);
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
