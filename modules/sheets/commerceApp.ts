import { SYSTEM_ID, WEAPON_GROUP_LABELS, appTemplate } from '../constants.ts';
import { escapeHTML } from '../creation.ts';
import { getDragEventData } from '../helpers.ts';
import { commerceItem, refineWeapon, resolveRefine, type CommerceItem } from '../refinement.ts';
import {
  commerceCatalog, commerceOpen, commerceSettings, defaultShopOffers, forgeQuote, hasAssignedBarter,
  playerCommerceCatalog, refineDefinitions, requestCommerce, saveCommerce, weaponState,
  barterPrice, type CommerceRequest, type CommerceSettings, type ShopOffer
} from '../commerce.ts';

type Mode = 'shop' | 'stock' | 'forge' | 'forge-stock' | 'customize';
const errorText = (error: unknown): string => error instanceof Error ? error.message : 'Unexpected shop error. See the console.';
function report(error: unknown): void {
  console.error('HoL | Shop operation failed:', error);
  ui.notifications.error(errorText(error));
}

export default class CommerceApp extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {
  mode: Mode;
  actor?: Actor;
  catalog: CommerceItem[];
  tab = 'sword';
  weaponId = '';
  draft = ['', ''];
  customBase?: CommerceItem;
  customName = '';
  customPrice?: number;
  private customOffer?: ShopOffer;
  private busy = false;
  private pendingStockSave?: Promise<void>;
  private waitingForStock = false;
  private hooks: { name: string; id: number }[] = [];
  private parentApp?: CommerceApp;
  private displayedSettings?: CommerceSettings;
  private displayedWeaponState?: string;

  static override DEFAULT_OPTIONS = {
    classes: ['heroes-of-lite', 'hol-sheet', 'commerce-app'],
    window: { title: 'Shops and Services', icon: 'fas fa-store', resizable: true },
    position: { width: 820, height: 720 },
    actions: { category: this._onCategory, buy: this._onBuy, edit: this._onEdit, design: this._onEdit, deleteOffer: this._onDeleteOffer,
      saveEdit: this._onSaveEdit, forge: this._onForge,
      visit: this._onVisit, cancel: this._onCancel, toggleAccess: this._onToggleAccess }
  };
  static override PARTS = { body: { template: appTemplate('commerce.html') } };

  constructor(mode: Mode, catalog: CommerceItem[], actor?: Actor) {
    super();
    this.mode = mode; this.catalog = catalog; this.actor = actor;
    if (actor) {
      this.selectWeapon((actor.system.inventory.weapons ?? [])[0] ?? '');
    }
  }

  static async open(service: 'shop' | 'blacksmith', actor?: Actor, visit = false): Promise<CommerceApp> {
    const manager = game.user.isGM && !visit;
    if (!game.user.isGM && !commerceOpen(commerceSettings(), service)) throw new Error(`The ${service} is closed to players.`);
    actor ??= canvas?.tokens?.controlled?.length === 1 ? canvas.tokens.controlled[0]?.actor ?? undefined : game.user.character ?? undefined;
    if (actor?.type !== 'unit' && manager) actor = undefined;
    if (actor?.type !== 'unit' && visit) actor = undefined;
    if (!manager && actor && (!actor.isOwner || actor.type !== 'unit')) throw new Error('Choose a character you own.');
    if (!manager && !actor) {
      actor = game.actors.find(actor => actor.type === 'unit' && actor.isOwner);
      if (!actor) throw new Error('Select an owned character or assign your player character first.');
    }
    const catalog = manager ? await commerceCatalog() : await playerCommerceCatalog(actor);
    if (manager && service === 'shop') {
      const defaults = defaultShopOffers(catalog);
      if (defaults.some(offer => !commerceSettings().offers.some(old => old.id === offer.id)
        && !commerceSettings().deletedOfferIds?.includes(offer.id))) {
        await saveCommerce(settings => {
          for (const offer of defaults) if (!settings.offers.some(old => old.id === offer.id)
            && !settings.deletedOfferIds?.includes(offer.id)) settings.offers.push(offer);
        });
      }
    }
    const mode: Mode = service === 'shop' ? manager ? 'stock' : 'shop' : manager ? 'forge-stock' : 'forge';
    const app = new this(mode, catalog, actor);
    return app.render({ force: true });
  }

  selectWeapon(id: string): void {
    this.weaponId = id;
    const weapon = this.currentWeapon();
    this.draft = [0, 1].map(index => {
      const slot = weapon?.system.refines?.[index]?.id;
      return slot ? resolveRefine(slot, this.catalog).id : '';
    });
  }

  currentWeapon(): Item | CommerceItem | undefined {
    if (this.mode === 'customize') return this.customBase;
    return this.actor?.items.get(this.weaponId) ?? this.catalog.find(item => item.id === this.weaponId && item.type === 'weapon');
  }

  private isBaseOffer(offer: ShopOffer): boolean {
    return this.catalog.some(item => item.type === 'weapon' && item.id === offer.id);
  }

  quote(settings = commerceSettings()) {
    const current = this.currentWeapon();
    if (!current) throw new Error('Choose a weapon first.');
    const owned = this.actor?.items.get(this.weaponId);
    const weapon = owned && current === owned ? commerceItem(owned) : current;
    if (this.mode === 'customize') {
      const plan = refineWeapon(weapon, this.draft, this.catalog, { preservePermanent: false });
      return { ...plan, price: this.customPrice ?? plan.system.costG };
    }
    return forgeQuote(weapon, this.draft, settings, this.catalog);
  }

  override async _prepareContext(): Promise<Record<string, unknown>> {
    const settings = commerceSettings();
    this.displayedSettings = foundry.utils.deepClone(settings);
    const stock = this.mode === 'stock', forgeStock = this.mode === 'forge-stock';
    const editing = stock || forgeStock;
    const serviceOpen = commerceOpen(settings, stock || this.mode === 'shop' ? 'shop' : 'blacksmith');
    const accessBlocked = !game.user.isGM && !serviceOpen;
    const forge = ['forge', 'customize'].includes(this.mode);
    const selected = canvas?.tokens?.controlled;
    const siege = editing && game.user.isGM && selected?.length === 1
      && selected[0]?.actor?.type === 'mapObject' && selected[0].actor.system.kind === 'siege';
    const groups = Object.entries(WEAPON_GROUP_LABELS).filter(([id]) => id !== 'siege' || siege);
    if (this.tab === 'siege' && !siege) this.tab = 'all';
    const actors = game.actors.filter(actor => actor.type === 'unit' && actor.isOwner);
    if (this.actor && !actors.some(actor => actor.uuid === this.actor!.uuid)) actors.push(this.actor);
    let price: number | null = null, reason = '', preview: Item['system'] | undefined;
    if (forge) {
      try { const quote = this.quote(settings); price = quote.price; preview = quote.system; }
      catch (error) { reason = errorText(error); }
      if (accessBlocked) reason = 'The blacksmith is closed to players.';
      if (!reason && (!Number.isSafeInteger(price) || Number(price) < 0)) reason = 'Set a valid price before saving this listing.';
      if (!reason && this.mode !== 'customize' && this.actor!.system.money < Number(price)) reason = 'Not enough Gold.';
    }
    const available = forgeStock ? this.catalog.filter(item => item.type === 'refine' && item.system.category !== 'gmOnly') : [];
    const refines = available.filter(item => this.tab === 'all' || !item.system.appliesToWeaponGroups?.length || item.system.appliesToWeaponGroups.includes(this.tab))
      .map(item => {
        const offer = settings.refines.find(offer => offer.item.id === item.id);
        return { ...item, price: offer?.price ?? item.system.costG, enabled: !!offer,
          description: String(item.system.description ?? '').replace(/<[^>]*>/g, '') };
      });
    const offers = settings.offers.filter(offer => (stock || offer.enabled) &&
      (siege || offer.item.system.weaponGroup !== 'siege') &&
      (this.tab === 'all' || (this.tab === 'items' ? offer.item.type === 'consumable' : offer.item.system.weaponGroup === this.tab)))
      .map(offer => ({ ...offer, protectedBase: this.isBaseOffer(offer),
        validPrice: Number.isSafeInteger(offer.price) && Number(offer.price) >= 0,
        facts: this.facts(offer.item), canBuy: !this.busy && !accessBlocked }));
    const weapon = this.currentWeapon();
    const ownedWeapon = this.actor?.items.get(this.weaponId);
    this.displayedWeaponState = ownedWeapon ? weaponState(ownedWeapon) : undefined;
    const candidates = this.mode === 'customize' ? this.catalog.filter(item => item.type === 'refine')
      : settings.refines.map(offer => this.catalog.find(item => item.id === offer.item.id) ?? offer.item)
        .filter(item => item.system.category !== 'gmOnly');
    const original = [0, 1].map(index => {
      const id = weapon?.system.refines?.[index]?.id;
      return id ? resolveRefine(id, this.catalog) : null;
    });
    for (const item of original) if (item && !candidates.some(candidate => candidate.id === item.id)) candidates.push(item);
    const slots = forge ? [0, 1].map(index => ({
      index, label: index === 0 ? 'Slot 1 - Basic' : 'Slot 2 - Basic / Advanced',
      locked: this.mode !== 'customize' && !!original[index]
        && original[index]?.system.tags?.includes('refine:permanent'),
      options: [{ id: '', name: 'Empty', selected: !this.draft[index], description: '' },
        ...candidates.filter(item => (this.mode === 'customize' || item.system.category !== 'gmOnly' || item.id === original[index]?.id)
          && item.id !== this.draft[1 - index] && (!item.system.appliesToWeaponGroups?.length
          || item.system.appliesToWeaponGroups.includes(weapon?.system.weaponGroup))).filter(item => {
          if (item.id === this.draft[index] || item.id === original[index]?.id) return true;
          const previous = this.draft;
          this.draft = [...previous]; this.draft[index] = item.id;
          try { this.quote(settings); return true; } catch { return false; }
          finally { this.draft = previous; }
        }).map(item => ({ id: item.id, name: `${item.name} (${item.system.category})`, selected: item.id === this.draft[index],
          disabled: this.mode !== 'customize' && item.system.category === 'gmOnly',
          description: String(item.system.description ?? '').replace(/<[^>]*>/g, '') })),
        ...(this.draft[index] && !candidates.some(item => item.id === this.draft[index])
          ? [{ id: this.draft[index], name: resolveRefine(this.draft[index]!, this.catalog).name, selected: true, description: '' }] : [])]
    })) : [];
    const weapons = this.actor ? (this.actor.system.inventory.weapons ?? []).flatMap((id: string) => {
      const item = this.actor!.items.get(id);
      return item?.type === 'weapon' ? [{ id, name: item.name, selected: id === this.weaponId }] : [];
    }) : [];
    return {
      title: { shop: 'Shop', stock: 'Shop Stock (GM)', forge: 'Blacksmith', 'forge-stock': 'Blacksmith Stock (GM)',
        customize: 'Design Shop Weapon' }[this.mode],
      stock, forgeStock, editing, forge, customize: this.mode === 'customize', serviceOpen, accessBlocked,
      shop: this.mode === 'shop', actors: actors.map(actor => ({ id: actor.uuid, name: actor.name, selected: actor.uuid === this.actor?.uuid })),
      chooseActor: !editing && this.mode !== 'customize',
      gold: this.actor?.system.money ?? 0, tabs: [...groups, ...(!forgeStock ? [['items', 'Items']] : []), ['all', 'All']]
        .map(([id, name]) => ({ id, name, selected: this.tab === id })),
      showTabs: !forge, offers, refines, slots, weapons, price, reason, preview,
      canForge: !reason && !this.busy, canEditListing: !!this.customOffer && !this.isBaseOffer(this.customOffer), busy: this.busy,
      customName: this.customName || weapon?.name || '', customPrice: price,
      forgeInstructions: this.mode === 'customize'
          ? `${this.customOffer && this.isBaseOffer(this.customOffer) ? 'Create a new variant' : 'Edit this listing or create a new variant'} with up to two compatible Attributes, including GM-only options. Innate Attributes use no slots. No Gold is charged here.`
          : '200g service fee per purchase + the costs of new/replaced Attributes. No refund for removed Attributes. Innate Attributes use no slots. Permanent Attributes cannot be replaced.'
    };
  }

  private facts(item: CommerceItem): string {
    return item.type === 'weapon'
      ? `${item.system.might} Might | Range ${item.system.range.min}-${item.system.range.max} | ${
        (item.system.refines ?? []).map((slot: { name: string }) => slot.name).filter(Boolean).join(', ') || 'No added Attributes'}`
      : `${item.system.uses} uses | ${String(item.system.effect ?? '').replace(/<[^>]*>/g, '')}`;
  }

  private async run(action: () => Promise<void>, renderAfter = true): Promise<void> {
    if (this.busy) {
      if (!this.pendingStockSave || this.waitingForStock) return;
      this.waitingForStock = true;
      try { await this.pendingStockSave; }
      finally { this.waitingForStock = false; }
      if (this.busy) return;
    }
    this.busy = true;
    let releaseStock: (() => void) | undefined;
    if (!renderAfter) this.pendingStockSave = new Promise(resolve => { releaseStock = resolve; });
    let succeeded = false;
    try { await action(); succeeded = true; }
    catch (error) { report(error); }
    finally {
      this.busy = false;
      try { if ((renderAfter || !succeeded) && this.element?.isConnected) await this.render().catch(report); }
      finally {
        this.pendingStockSave = undefined;
        releaseStock?.();
      }
    }
  }

  override _onRender(context: Record<string, unknown>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    const bind = (selector: string, handler: (input: HTMLInputElement | HTMLSelectElement) => Promise<void>, renderAfter = true) =>
      this.element.querySelectorAll<HTMLInputElement | HTMLSelectElement>(selector).forEach(input =>
        input.addEventListener('change', () => { void this.run(() => handler(input), renderAfter); }));
    bind('[data-shop-enabled], [data-shop-price]', async input => {
      const row = input.closest<HTMLElement>('[data-offer]')!;
      const priceInput = row.querySelector<HTMLInputElement>('[data-shop-price]')!;
      const price = priceInput.value === '' ? null : Number(priceInput.value);
      const enabled = row.querySelector<HTMLInputElement>('[data-shop-enabled]')!.checked;
      if (enabled && (!Number.isSafeInteger(price) || Number(price) < 0)) throw new Error('Set a valid Gold price before offering this item.');
      await saveCommerce(settings => {
        const offer = settings.offers.find(offer => offer.id === row.dataset.offer);
        if (!offer) throw new Error('This listing no longer exists.');
        offer.price = price; offer.enabled = enabled;
      });
    }, false);
    bind('[data-forge-enabled], [data-forge-price]', async input => {
      const row = input.closest<HTMLElement>('[data-refine-offer]')!;
      const enabled = row.querySelector<HTMLInputElement>('[data-forge-enabled]')!.checked;
      const raw = row.querySelector<HTMLInputElement>('[data-forge-price]')!.value;
      const item = this.catalog.find(item => item.id === row.dataset.refineOffer)!;
      if (!item || item.type !== 'refine' || item.system.category === 'gmOnly') {
        throw new Error('GM-only Attributes are not available at the blacksmith.');
      }
      if (enabled && (raw === '' || !Number.isSafeInteger(Number(raw)))) throw new Error('Set an Attribute price before enabling it.');
      await saveCommerce(settings => {
        settings.refines = settings.refines.filter(offer => offer.item.id !== item.id);
        if (enabled) settings.refines.push({ item, price: Number(raw) });
      });
    });
    bind('[data-customer]', async input => {
      const actor = await fromUuid(input.value);
      if (!(actor instanceof Actor) || !actor.isOwner) throw new Error('Choose an owned character.');
      this.actor = actor; this.catalog = await playerCommerceCatalog(actor);
      this.selectWeapon((actor.system.inventory.weapons ?? [])[0] ?? '');
    });
    bind('[data-weapon]', async input => { this.selectWeapon(input.value); });
    bind('[data-refine-slot]', async input => {
      const previous = this.draft;
      this.draft = [...previous]; this.draft[Number(input.dataset.refineSlot)] = input.value;
      try { this.quote(); } catch (error) {
        if (this.mode === 'customize' || input.value) { this.draft = previous; throw error; }
      }
    });
    const customName = this.element.querySelector<HTMLInputElement>('[data-custom-name]');
    customName?.addEventListener('input', () => {
      this.customName = customName.value.trim();
    });
    const customPrice = this.element.querySelector<HTMLInputElement>('[data-custom-price]');
    customPrice?.addEventListener('input', () => {
      const input = customPrice;
      const valid = !input.validity.badInput && (input.value === '' || (Number.isSafeInteger(Number(input.value)) && Number(input.value) >= 0));
      let reason = valid ? '' : 'Enter a nonnegative Gold price.';
      if (valid) this.customPrice = input.value === '' ? undefined : Number(input.value);
      let price: number | null = null;
      if (!reason) {
        try {
          price = this.quote().price;
          if (!Number.isSafeInteger(price) || Number(price) < 0) reason = 'Set a valid price before saving this listing.';
        } catch (error) { reason = errorText(error); }
      }
      const footer = input.closest('.commerce-body')?.querySelector<HTMLElement>('.commerce-footer');
      const total = footer?.querySelector<HTMLElement>('[data-commerce-total]');
      const status = footer?.querySelector<HTMLElement>('[data-commerce-reason]');
      if (total) total.textContent = `Total: ${price != null && Number.isSafeInteger(price) && price >= 0 ? `${price}g` : '--'}`;
      if (status) { status.textContent = reason; status.hidden = !reason; }
      footer?.querySelectorAll<HTMLButtonElement>('[data-action="saveEdit"], [data-action="forge"]')
        .forEach(button => { button.disabled = !!reason; });
    });
    this.element.querySelectorAll<HTMLElement>('[data-drop-slot]').forEach(slot => {
      slot.addEventListener('dragover', event => event.preventDefault());
      slot.addEventListener('drop', event => {
        event.preventDefault();
        const data = getDragEventData(event);
        const index = Number(slot.dataset.dropSlot);
        void this.run(async () => {
          if (data.type !== 'Item') throw new Error('Drop a Refine item here.');
          const item = await Item.implementation.fromDropData(data);
          if (!item || item.type !== 'refine') throw new Error('Only Refine items can be dropped here.');
          const previous = this.draft;
          this.draft = [...previous]; this.draft[index] = commerceItem(item).id;
          try { this.quote(); } catch (error) { this.draft = previous; throw error; }
        });
      });
    });
    if (!this.hooks.length) for (const name of ['updateActor', 'updateSetting']) {
      this.hooks.push({ name, id: Hooks.on(name, (document: Actor | { key?: string }) => {
        if (this.busy) return;
        if (name === 'updateSetting' && 'key' in document && document.key === `${SYSTEM_ID}.commerce`) {
          void (async () => {
            if (!['stock', 'forge-stock', 'customize'].includes(this.mode)) this.catalog = await playerCommerceCatalog(this.actor);
            await this.render();
          })().catch(report);
        } else if (name === 'updateActor' && document === this.actor) void this.render().catch(report);
      }) });
    }
    if (!this.hooks.some(hook => hook.name === 'controlToken')) {
      this.hooks.push({ name: 'controlToken', id: Hooks.on('controlToken', () => {
        if (['stock', 'forge-stock'].includes(this.mode) && !this.busy) void this.render().catch(report);
      }) });
    }
  }

  override _onClose(options: Record<string, unknown>): void {
    for (const hook of this.hooks) Hooks.off(hook.name, hook.id);
    this.hooks = [];
    super._onClose(options);
  }

  static _onCategory(this: CommerceApp, _event: Event, element: HTMLElement): void {
    this.tab = element.dataset.category!; void this.render().catch(report);
  }
  static async _onCancel(this: CommerceApp): Promise<void> { await this.close(); }
  static async _onToggleAccess(this: CommerceApp): Promise<void> {
    await this.run(async () => {
      if (!['stock', 'forge-stock'].includes(this.mode)) throw new Error('Open the GM stock manager to change player access.');
      const service = this.mode === 'stock' ? 'shop' : 'blacksmith';
      await saveCommerce(settings => {
        const open = !commerceOpen(settings, service);
        if (service === 'shop') settings.shopOpen = open;
        else settings.blacksmithOpen = open;
      });
    });
  }
  static async _onVisit(this: CommerceApp): Promise<void> {
    try { await CommerceApp.open(this.mode === 'stock' ? 'shop' : 'blacksmith', this.actor, true); } catch (error) { report(error); }
  }
  static async _onEdit(this: CommerceApp, _event: Event, element: HTMLElement): Promise<void> {
    await this.run(async () => {
      if (this.mode !== 'stock' || !game.user.isGM) throw new Error('Only a GM may edit shop listings.');
      const offer = commerceSettings().offers.find(offer => offer.id === element.dataset.offer);
      if (!offer || offer.item.type !== 'weapon') throw new Error('Choose a weapon listing.');
      if (this.isBaseOffer(offer) && element.dataset.action !== 'design') throw new Error('Base weapon listings cannot be edited.');
      const app = new CommerceApp('customize', this.catalog);
      app.customBase = foundry.utils.deepClone(offer.item); app.customOffer = foundry.utils.deepClone(offer);
      app.customName = offer.item.name; app.customPrice = offer.price ?? undefined; app.parentApp = this;
      app.draft = [0, 1].map(index => offer.item.system.refines?.[index]?.id ?? '');
      await app.render({ force: true });
    });
  }
  static async _onDeleteOffer(this: CommerceApp, _event: Event, element: HTMLElement): Promise<void> {
    await this.run(async () => {
      if (this.mode !== 'stock' || !game.user.isGM) throw new Error('Only a GM may delete shop listings.');
      const id = element.dataset.offer;
      const offer = commerceSettings().offers.find(entry => entry.id === id && entry.item.type === 'weapon');
      if (!offer) throw new Error('This weapon listing no longer exists.');
      if (this.isBaseOffer(offer)) throw new Error('Base weapon listings cannot be deleted.');
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Delete weapon listing' },
        content: `<p>Delete ${escapeHTML(offer.item.name)} from the shop?</p>`,
        yes: { label: 'Delete' }, no: { label: 'Cancel' }
      });
      if (!confirmed) return;
      await saveCommerce(settings => {
        const index = settings.offers.findIndex(entry => entry.id === id && entry.item.type === 'weapon');
        if (index < 0) throw new Error('This weapon listing no longer exists.');
        if (JSON.stringify(settings.offers[index]) !== JSON.stringify(offer)) {
          throw new Error('This listing changed. Reopen it before deleting.');
        }
        settings.offers.splice(index, 1);
        if (!(settings.deletedOfferIds ??= []).includes(id!)) settings.deletedOfferIds.push(id!);
      });
    });
  }
  static async _onSaveEdit(this: CommerceApp): Promise<void> {
    await this.run(async () => {
      if (this.mode !== 'customize' || !game.user.isGM || !this.customOffer || !this.customBase) {
        throw new Error('Choose a weapon listing to edit.');
      }
      if (this.isBaseOffer(this.customOffer)) throw new Error('Base weapon listings cannot be edited.');
      const quote = this.quote();
      if (!Number.isSafeInteger(quote.price) || quote.price < 0) throw new Error('Set a valid price.');
      const item = { ...foundry.utils.deepClone(this.customBase), name: this.customName || this.customBase.name,
        system: { ...quote.system, costG: quote.price } };
      const definitions = refineDefinitions(item, this.catalog);
      await saveCommerce(settings => {
        const offer = settings.offers.find(entry => entry.id === this.customOffer!.id);
        if (!offer || JSON.stringify(offer) !== JSON.stringify(this.customOffer)) {
          throw new Error('This listing changed. Reopen it before editing.');
        }
        offer.item = item; offer.price = quote.price; offer.definitions = definitions;
      });
      await this.parentApp?.render();
      await this.close();
    });
  }
  static async _onBuy(this: CommerceApp, _event: Event, element: HTMLElement): Promise<void> {
    await this.run(async () => {
      const settings = this.displayedSettings ?? commerceSettings();
      const offer = settings.offers.find(offer => offer.id === element.dataset.offer);
      if (!offer || !this.actor) throw new Error('Choose an item and character.');
      let barterSacrificeId: string | undefined;
      if (hasAssignedBarter(this.actor)) {
        const carried = [...(this.actor.system.inventory.weapons ?? []), ...(this.actor.system.inventory.items ?? [])]
          .flatMap(id => {
            const item = this.actor!.items.get(id);
            return item && ['weapon', 'consumable'].includes(item.type)
              && this.actor!.system.inventory.equipped !== id ? [item] : [];
          });
        if (carried.length) {
          const selection = await foundry.applications.api.DialogV2.prompt({
            window: { title: 'Barter' },
            content: `<p>Buy ${escapeHTML(offer.item.name)} for ${Number(offer.price)}g, or offer a carried unequipped item and pay half price?</p>
              <select name="sacrifice"><option value="">Pay full price (${Number(offer.price)}g)</option>
              ${carried.map(item => `<option value="${escapeHTML(item.id)}">Barter ${escapeHTML(item.name)} for ${barterPrice(Number(offer.price))}g</option>`).join('')}</select>`,
            ok: { label: 'Review Purchase', callback: (_event: Event, button: HTMLButtonElement) =>
              (button.form?.elements.namedItem('sacrifice') as HTMLSelectElement).value }
          });
          if (selection == null) return;
          if (selection) barterSacrificeId = String(selection);
        }
      }
      const price = barterSacrificeId ? barterPrice(Number(offer.price)) : Number(offer.price);
      await requestCommerce(this.actor, {
        kind: 'buy', revision: settings.revision, offerId: offer.id, price,
        ...(barterSacrificeId ? { barterSacrificeId } : {})
      });
      ui.notifications.info(`Purchased ${offer.item.name}${barterSacrificeId ? ' with Barter' : ''}.`);
    });
  }
  static async _onForge(this: CommerceApp): Promise<void> {
    await this.run(async () => {
      const settings = this.displayedSettings ?? commerceSettings();
      const quote = this.quote(settings);
      if (!Number.isSafeInteger(quote.price) || quote.price < 0) throw new Error('Set a valid price.');
      if (this.mode === 'customize') {
        const item = { ...foundry.utils.deepClone(this.customBase!), name: this.customName || this.customBase!.name,
          system: { ...quote.system, costG: quote.price } };
        const offer: ShopOffer = { id: foundry.utils.randomID(), item, price: quote.price, enabled: false,
          definitions: refineDefinitions(item, this.catalog) };
        await saveCommerce(settings => { settings.offers.push(offer); });
        await this.parentApp?.render();
        await this.close();
        return;
      }
      const owned = this.actor!.items.get(this.weaponId);
      const request: Omit<CommerceRequest, 'id' | 'actorUuid'> = {
        kind: 'forge', revision: settings.revision,
        refines: [...this.draft], price: quote.price,
        ...(owned ? { weaponId: owned.id, weaponState: this.displayedWeaponState ?? weaponState(owned) } : { baseId: this.weaponId })
      };
      await requestCommerce(this.actor!, request);
      ui.notifications.info('Weapon refined.');
      this.catalog = await playerCommerceCatalog(this.actor);
      this.selectWeapon(owned?.id ?? this.actor!.system.inventory.weapons.at(-1));
      const again = await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Blacksmith' },
        content: '<p>Do you need to refine another weapon?</p>', yes: { label: 'Yes' }, no: { label: 'No' }
      });
      if (!again) await this.close();
    });
  }
}
