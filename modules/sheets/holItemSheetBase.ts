import { activateSheetTabs } from '../helpers.ts';
import { itemPresentation } from './itemPresentation.ts';
import { actorSkillContext, checkSkillEligibility, skillCapForLevel, slugForSkill } from '../skills.ts';
import { creationPermissions } from '../creation.ts';

/**
 * Shared behaviour for every Heroes of Lite item sheet: identical window chrome,
 * compendium read-only handling, and tab switching that survives re-renders.
 */
export default class HolItemSheetBase extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.sheets.ItemSheetV2
) {
  private _closeListener?: AbortController;

  static override DEFAULT_OPTIONS: Record<string, any> = {
    classes: ['heroes-of-lite', 'hol-sheet', 'item-sheet'],
    window: {
      icon: 'fas fa-scroll',
      resizable: true,
      contentClasses: ['standard-form']
    },
    position: {
      width: 720,
      height: 620
    },
    form: {
      submitOnChange: true,
      closeOnSubmit: false
    }
  };

  override async _prepareContext(options: Record<string, unknown>): Promise<Record<string, any>> {
    const context = await super._prepareContext(options);
    const item = this.document as Item;

    context['name'] = item.name;
    context['img'] = item.img;
    context['type'] = item.type;
    context['system'] = item.system.toObject(false);
    context['isFromCompendium'] = !!item.pack;
    context['isReadonly'] = !!item.pack || context['editable'] === false;
    context['isGM'] = game.user.isGM;
    Object.assign(context, itemPresentation(item.type, context['system'], item));
    context['enrichedEffect'] = await this._enrichText(context['system'].effect ?? context['system'].description ?? '');
    if (item.type === 'skill') {
      const controlled = canvas?.tokens?.controlled ?? [];
      const actor = item.actor ?? (controlled.length === 1 ? controlled[0]?.actor : game.user.character);
      if (actor?.isOwner && actor.type === 'unit') {
        const facts = actorSkillContext(actor, { isGM: game.user.isGM, allowPersonal: creationPermissions(actor).personal === true });
        const known = facts.knownSlugs.has(slugForSkill(item));
        const verdict = checkSkillEligibility(item, facts);
        const free = skillCapForLevel(actor.system.level) - (actor.system.skills ?? []).filter(Boolean).length;
        context['eligibility'] = {
          state: known ? 'known' : verdict.ok ? 'eligible' : 'blocked',
          label: known ? 'Already learned' : verdict.ok ? 'Prerequisites met' : 'Requirements not met',
          detail: `${actor.name}: ${known ? 'This unit already has this skill' : verdict.ok
            ? `${Math.max(0, free)} free unlocked slot(s). Drop into a valid slot; replacement and personal-slot rules still apply`
            : verdict.reason}.`
        };
      }
    }

    return context;
  }

  protected async _enrichText(value: unknown): Promise<string> {
    return foundry.applications.ux.TextEditor.implementation.enrichHTML(String(value), {
      secrets: game.user.isGM, relativeTo: this.document
    });
  }

  override _onRender(context: Record<string, any>, options: Record<string, unknown>): void {
    super._onRender(context, options);
    this._applyCompendiumLock();
    this._closeListener?.abort();
    this._closeListener = new AbortController();
    this.element.querySelector<HTMLButtonElement>('.hol-close-readonly')?.addEventListener('click', () => {
      void this.close();
    }, { signal: this._closeListener.signal });
    activateSheetTabs(this);
  }

  /** Report a rejected edit rather than letting it become an unhandled rejection. */
  override _prepareSubmitData(
    event: Event | null,
    form: HTMLFormElement,
    formData: unknown,
    updateData?: Record<string, unknown>
  ): Record<string, any> {
    try {
      return super._prepareSubmitData(event, form, formData, updateData);
    } catch (error) {
      console.error('HoL | Rejected item update:', error);
      ui.notifications?.error(`Heroes of Lite: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  /** Disable item editing without disabling the application window controls. */
  _applyCompendiumLock(): void {
    if (!this.document.pack) return;
    const html = this.element;
    html.querySelectorAll<HTMLInputElement>(
      '.hol-sheet-inner input, .hol-sheet-inner select, .hol-sheet-inner textarea, .hol-sheet-inner button[data-action]'
    ).forEach(el => {
      el.disabled = true;
    });
    html.classList.add('compendium-item-readonly');
  }
}
