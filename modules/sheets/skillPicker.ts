import { appTemplate } from '../constants.ts';
import { creationCatalog, creationPermissions, sourceId } from '../creation.ts';
import { checkSkillEligibility, skillCapForLevel, skillSlotError, slugForSkill } from '../skills.ts';
import type HolActorSheet from './holActorSheet.ts';

export default class SkillPicker extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {
  private catalog: Item[] = [];
  private query = '';
  private kind = '';
  private busy = false;
  private actorSheet: HolActorSheet;
  constructor(actorSheet: HolActorSheet) { super(); this.actorSheet = actorSheet; }
  static override DEFAULT_OPTIONS = {
    classes: ['heroes-of-lite', 'hol-sheet', 'skill-picker'], tag: 'div',
    window: { title: 'Learn Skills', resizable: true }, position: { width: 640, height: 620 },
    actions: { learn: SkillPicker.learn }
  };
  static override PARTS = { body: { template: appTemplate('skill-picker.html') } };
  static async open(sheet: HolActorSheet): Promise<void> {
    const actor = sheet.document as Actor;
    if (!actor.isOwner) throw new Error('You do not control this character.');
    if (!actor.system.weaponProficiency || !actor.system.movementType || !actor.system.size || !actor.system.level) {
      throw new Error('Select level, movement type, size and weapon proficiency before opening the skill picker.');
    }
    const picker = new this(sheet);
    picker.catalog = (await creationCatalog()).filter(item => item.type === 'skill');
    await picker.render({ force: true });
  }
  override async _prepareContext(): Promise<Record<string, unknown>> {
    const actor = this.actorSheet.document as Actor;
    const context = this.actorSheet._skillContext();
    const known = context.knownSlugs;
    const assignedIds: (string | null)[] = actor.system.skills ?? [];
    const assigned = assignedIds.map(id => id ? actor.items.get(id) : null);
    const availableSlot = (item: Item): boolean => Array.from({ length: skillCapForLevel(actor.system.level) }, (_, index) => index)
      .some(index => !assigned[index] && !skillSlotError(item, index, assigned, actor.system.level));
    const skills = this.catalog.filter(item => !known.has(slugForSkill(item)) && checkSkillEligibility(item, context).ok && availableSlot(item))
      .filter(item => (!this.kind || item.system.type === this.kind)
        && `${item.name} ${item.system.effect}`.toLowerCase().includes(this.query.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(item => ({ id: sourceId(item), name: item.name, type: item.system.type, effect: item.system.effect,
        charge: item.system.requiredCharge }));
    return { skills, query: this.query, kind: this.kind,
      remaining: Math.max(0, skillCapForLevel(actor.system.level) - (actor.system.skills ?? []).filter(Boolean).length),
      canPersonal: creationPermissions(actor).personal || game.user.isGM };
  }
  override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this.element.querySelector<HTMLInputElement>('[data-filter="search"]')?.addEventListener('change', event => {
      this.query = (event.target as HTMLInputElement).value;
      void this.render();
    });
    this.element.querySelector<HTMLSelectElement>('[data-filter="type"]')?.addEventListener('change', event => {
      this.kind = (event.target as HTMLSelectElement).value;
      void this.render();
    });
  }
  static async learn(this: SkillPicker, _event: Event, element: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const actor = this.actorSheet.document as Actor;
      const item = this.catalog.find(item => sourceId(item) === element.dataset['skill']);
      if (!item) throw new Error('This skill is no longer available.');
      const skills = (actor.system.skills ?? []) as (string | null)[];
      const cap = skillCapForLevel(actor.system.level);
      const assigned = skills.map(id => id ? actor.items.get(id) : null);
      const slot = Array.from({ length: cap }, (_, index) => index)
        .find(index => !skills[index] && !skillSlotError(item, index, assigned, actor.system.level));
      if (slot === undefined) throw new Error('No unlocked skill slots remain.');
      await this.actorSheet._addSkillToActor(item, slot);
      await this.render();
    } catch (error) {
      console.error('HoL | Could not learn skill:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Could not learn skill.');
    } finally { this.busy = false; }
  }
}
