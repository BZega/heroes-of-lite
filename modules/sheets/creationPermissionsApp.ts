import { SYSTEM_ID, appTemplate } from '../constants.ts';
import { creationPermissions } from '../creation.ts';

export function registerCreationPermissionsMenu(): void {
  game.settings.registerMenu(SYSTEM_ID, 'creationPermissions', {
    name: 'Character Permissions', label: 'Configure Characters',
    hint: 'Configure creation and starting-purchase permissions for individual characters.',
    icon: 'fas fa-user-shield', type: CreationPermissionsApp, restricted: true
  });
}

export default class CreationPermissionsApp extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  private actorId = '';

  static override DEFAULT_OPTIONS = {
    classes: ['heroes-of-lite', 'hol-sheet', 'creation-permissions-app'],
    window: { title: 'Character Permissions', icon: 'fas fa-user-shield', resizable: true },
    position: { width: 520, height: 'auto' },
    actions: { save: this._onSave }
  };
  static override PARTS = { body: { template: appTemplate('creation-permissions.html') } };

  override async _prepareContext(): Promise<Record<string, unknown>> {
    if (!game.user.isGM) throw new Error('Only the GM may manage character permissions.');
    const actors = game.actors.filter(actor => actor.type === 'unit');
    const actor = actors.find(entry => entry.id === this.actorId) ?? actors[0];
    this.actorId = actor?.id ?? '';
    const permissions = actor ? creationPermissions(actor) : {};
    return {
      actors: actors.map(entry => ({ id: entry.id, name: entry.name, selected: entry.id === this.actorId })),
      hasActor: !!actor, permissions,
      startingLevel: permissions.startingLevel ?? actor?.system.level ?? 1
    };
  }

  override _onRender(context: Record<string, unknown>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this.element.querySelector<HTMLSelectElement>('[data-permissions-actor]')?.addEventListener('change', event => {
      this.actorId = (event.currentTarget as HTMLSelectElement).value;
      void this.render().catch(error => {
        console.error('HoL | Could not load character permissions:', error);
        ui.notifications.error(error instanceof Error ? error.message : 'Could not load character permissions.');
      });
    });
  }

  static async _onSave(this: CreationPermissionsApp): Promise<void> {
    try {
      if (!game.user.isGM) throw new Error('Only the GM may manage character permissions.');
      const actor = game.actors.get(this.actorId);
      if (!actor || actor.type !== 'unit') throw new Error('Choose a character.');
      const field = (name: string): HTMLInputElement => {
        const input = this.element.querySelector<HTMLInputElement>(`[name="${name}"]`);
        if (!input) throw new Error('The character permissions form is unavailable.');
        return input;
      };
      const higherLevel = field('higherLevel').checked;
      const startingLevel = Number(field('startingLevel').value);
      if (higherLevel && (!Number.isSafeInteger(startingLevel) || startingLevel < 1)) {
        throw new Error('Enter a valid authorized starting level.');
      }
      await actor.setFlag(SYSTEM_ID, 'creationPermissions', {
        personal: field('personal').checked, higherLevel,
        startingLevel: higherLevel ? startingLevel : 1,
        purchases: field('purchases').checked, weapons: field('weapons').checked
      });
      ui.notifications.info(`Character permissions saved for ${actor.name}.`);
      await this.render();
    } catch (error) {
      console.error('HoL | Could not save character permissions:', error);
      ui.notifications.error(error instanceof Error ? error.message : 'Could not save character permissions.');
    }
  }
}
