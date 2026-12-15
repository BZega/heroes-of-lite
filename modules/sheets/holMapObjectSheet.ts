import { sheetTemplate } from '../constants.ts';
import { getDragEventData } from '../helpers.ts';
import { readMapObject } from '../mapObjects/state.ts';
import { syncObjectWalls } from '../mapObjects/objects.ts';

export default class HolMapObjectSheet extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.sheets.ActorSheetV2
) {
  private _dropListeners?: AbortController;
  static override DEFAULT_OPTIONS = {
    classes: ['heroes-of-lite', 'hol-sheet', 'map-object-sheet'],
    window: { icon: 'fas fa-dungeon', resizable: true, contentClasses: ['standard-form'] },
    position: { width: 540, height: 'auto' },
    form: { submitOnChange: false, closeOnSubmit: false },
    actions: { linkWalls: HolMapObjectSheet._linkWalls }
  };

  static override PARTS = { form: { template: sheetTemplate('map-object-sheet.html') } };

  override async _prepareContext(options: Record<string, unknown>): Promise<Record<string, unknown>> {
    const actor = this.document as Actor, data = readMapObject(actor);
    return { ...await super._prepareContext(options), name: actor.name, img: actor.img, system: data,
      isGM: game.user.isGM, isWall: data.kind === 'wall', isChest: data.kind === 'chest',
      isClosed: data.openState === 'closed', isOpening: data.openState === 'opening', isOpen: data.openState === 'open',
      onScene: !!actor.token?.parent };
  }

  override _onRender(context: Record<string, unknown>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this._dropListeners?.abort();
    this._dropListeners = new AbortController();
    const optionsWithSignal = { signal: this._dropListeners.signal };
    this.element.addEventListener('dragover', event => { if (game.user.isGM) event.preventDefault(); }, optionsWithSignal);
    this.element.addEventListener('drop', event => {
      void this._onDrop(event).catch(error => {
        console.error('HoL | Chest reward drop failed:', error);
        ui.notifications.error(error instanceof Error ? error.message : 'Could not set the chest reward.');
      });
    }, optionsWithSignal);
  }

  override _onClose(options: Record<string, unknown>): void {
    this._dropListeners?.abort();
    super._onClose(options);
  }

  override async _onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    const actor = this.document as Actor;
    if (!game.user.isGM || readMapObject(actor).kind !== 'chest') throw new Error('Only the GM may assign chest loot.');
    const data = getDragEventData(event);
    if (data.type !== 'Item' || typeof data.uuid !== 'string') throw new Error('Drop a weapon or consumable from the sidebar or a compendium.');
    const item = await fromUuid(data.uuid);
    if (!(item instanceof Item) || !['weapon', 'consumable'].includes(item.type)) throw new Error('A chest contains a weapon or consumable.');
    await actor.update({ 'system.lootUuid': item.uuid });
  }

  static async _linkWalls(this: HolMapObjectSheet): Promise<void> {
    try {
      const actor = this.document as Actor;
      if (!game.user.isGM || readMapObject(actor).kind !== 'wall' || !actor.token?.parent) throw new Error('Open the placed cracked wall token\'s sheet as the GM.');
      if (actor.system.resources.hp.value === 0) throw new Error('Repair the object before changing its linked walls.');
      const walls = canvas?.walls?.controlled ?? [];
      if (walls.some(entry => entry.document.door)) throw new Error('Select normal native walls, not doors.');
      if (walls.some(entry => entry.document.parent?.id !== actor.token!.parent!.id)) throw new Error('Select walls on this object\'s scene.');
      await syncObjectWalls(actor.token);
      await actor.update({ 'system.wallIds': walls.map(entry => entry.document.id).join(',') });
      await syncObjectWalls(actor.token);
    } catch (error) {
      console.error('HoL | Could not link native walls:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Could not link native walls.');
    }
  }
}
