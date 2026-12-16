import { activeUnit, endedTurn, spentWholeAction } from './actionState.ts';
import { requestActivation } from './authority.ts';
import { buildUnitProfile } from '../rules.ts';
import { phaseState } from './phaseState.ts';
import { advanceUnitPhase, assignUnitType, promptUnitTypes, resumeUnitPhases } from './phases.ts';
import { isCarried, rescueRecovery } from './rescueState.ts';
import HolActionMenu from './actionMenu.ts';

interface CombatTracker {
  viewed: Combat | null;
  element: HTMLElement;
  parts: Record<string, HTMLElement | undefined>;
}

function reportTrackerError(error: unknown): void {
  console.error('HoL | Combat tracker failed:', error);
  ui.notifications?.error(error instanceof Error ? error.message : 'Combat tracker failed. See the console.');
}

function button(label: string, action: () => Promise<unknown>): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', event => {
    event.stopPropagation();
    void action().catch(reportTrackerError);
  });
  return element;
}

/** Reuse Foundry's visible combatant rows so hidden combatants and names stay hidden. */
export function renderPhaseTracker(app: CombatTracker): void {
  const combat = app.viewed;
  const tracker = app.parts.tracker;
  if (!combat) {
    app.element.classList.remove('hol-phase-tracker');
    const footer = app.parts.footer;
    if (footer?.dataset['holTrackerHidden'] !== undefined) {
      footer.hidden = footer.dataset['holTrackerHidden'] === 'true';
      delete footer.dataset['holTrackerHidden'];
    }
    return;
  }
  if (!tracker) throw new Error('Could not find the Foundry combat tracker. Check the system compatibility.');
  const state = phaseState(combat);
  const active = activeUnit(combat);
  const allRows = Array.from(tracker.querySelectorAll<HTMLElement>('.combatant[data-combatant-id]'));
  const list = allRows[0]?.parentElement;
  if (allRows.length && (!list || allRows.some(row => row.parentElement !== list))) {
    throw new Error('Could not group the Foundry combat tracker. Check the system compatibility.');
  }
  if (combat.combatants.size && !allRows.length && game.user.isGM) {
    throw new Error('Could not find Foundry combatant rows. Check the system compatibility.');
  }
  const rows = allRows.filter(row => {
    const entry = combat.combatants.get(row.dataset['combatantId'] ?? '');
    if (!entry?.token || !isCarried(entry.token)) return true;
    row.remove();
    return false;
  });

  tracker.querySelectorAll('[data-hol-tracker]').forEach(element => element.remove());
  app.element.classList.add('hol-phase-tracker');
  if (app.parts.footer) {
    if (app.parts.footer.dataset['holTrackerHidden'] === undefined) {
      app.parts.footer.dataset['holTrackerHidden'] = String(app.parts.footer.hidden);
    }
    app.parts.footer.hidden = true;
  }

  const panel = document.createElement('section');
  panel.dataset['holTracker'] = 'panel';
  panel.className = 'hol-phase-controls';
  const heading = document.createElement('strong');
  heading.textContent = state && state.index >= 0
    ? `Turn ${state.round} - ${state.types[state.index]} phase`
    : 'Phases not started';
  panel.append(heading);
  if (state && state.index >= 0 && !state.activationRequired) {
    const notice = document.createElement('span');
    notice.textContent = 'Unit activation begins when the GM advances the phase.';
    panel.append(notice);
  }
  if (state?.blocked) {
    const warning = document.createElement('span');
    warning.textContent = 'Phase interrupted. Resolve effects before resuming.';
    panel.append(warning);
  }
  if (game.user.isGM) {
    const controls = document.createElement('div');
    controls.className = 'hol-phase-buttons';
    const configured = button(state && state.index >= 0 ? 'Add phase' : 'Configure', () => promptUnitTypes(combat));
    configured.disabled = !!state?.blocked;
    controls.append(configured);
    if (state) {
      controls.append(button(state.blocked ? 'Resume' : state.index < 0 ? 'Start phases' : 'Next phase',
        async () => {
          if (state.blocked) {
            const confirmed = await foundry.applications.api.DialogV2.confirm({
              window: { title: 'Resume Interrupted Phase' },
              content: '<p>Resolve any partially applied phase effects manually before continuing.</p>'
            });
            if (confirmed) await resumeUnitPhases(combat);
          } else await advanceUnitPhase(combat);
        }));
    }
    controls.append(button('End encounter', () => combat.endCombat()));
    panel.append(controls);
  }
  tracker.prepend(panel);
  if (!list) return;

  const groups: (string | null)[] = [...(state?.types ?? []), null];
  for (const group of groups) {
    const groupIndex = group === null ? -1 : state?.types.indexOf(group) ?? -1;
    const groupRound = state && state.index >= 0 && groupIndex >= 0
      ? state.round - (groupIndex > state.index ? 1 : 0) : 0;
    const members = rows.filter(row => {
      const id = row.dataset['combatantId'] ?? '';
      return group === null ? !state?.types.includes(state.assignments[id] ?? '') : state?.assignments[id] === group;
    });
    const rank = (row: HTMLElement): number => {
      const id = row.dataset['combatantId'] ?? '';
      const entry = combat.combatants.get(id);
      if (active?.id === id) return 0;
      if (entry?.token && rescueRecovery(entry.token, combat)) return 2;
      if (entry?.actor && buildUnitProfile(entry.actor).currentHP <= 0) return 2;
      if (entry && group && groupRound > 0 && endedTurn(entry, groupRound, group)) return 2;
      return 1;
    };
    members.sort((a, b) => rank(a) - rank(b));
    if (!members.length && group === null) continue;
    const title = document.createElement('li');
    title.dataset['holTracker'] = 'heading';
    title.className = 'hol-phase-heading';
    title.textContent = group ?? 'Unassigned';
    if (state?.index !== undefined && state.index >= 0 && state.types[state.index] === group) {
      title.classList.add('is-current');
    }
    list.append(title);
    for (const row of members) {
      list.append(row);
      const id = row.dataset['combatantId'] ?? '';
      const entry = combat.combatants.get(id);
      if (!entry) continue;
      row.classList.remove('active');
      row.classList.toggle('hol-active', active?.id === id);
      const controls = document.createElement('div');
      controls.dataset['holTracker'] = 'unit';
      controls.className = 'hol-phase-unit-controls';
      const current = !!state && state.index >= 0 && state.assignments[id] === state.types[state.index];
      const spent = !!state && current && spentWholeAction(entry, state.round, state.types[state.index]!);
      const ended = (!!entry.token && rescueRecovery(entry.token, combat))
        || (!!group && groupRound > 0 && endedTurn(entry, groupRound, group));
      const defeated = !!entry.actor && buildUnitProfile(entry.actor).currentHP <= 0;
      const status = document.createElement('span');
      status.textContent = defeated ? 'Defeated' : ended ? 'Done' : active?.id === id ? (spent ? 'Active - actions spent' : 'Active') : current ? 'Ready' : '';
      controls.append(status);
      if (state?.activationRequired && current && !ended && !defeated && entry.actor?.isOwner && active?.id !== id) {
        const activate = button('Activate', async () => {
          if (combat.id !== game.combat?.id) throw new Error('View the active encounter before activating a unit.');
          const token = canvas?.tokens?.placeables.find(candidate => candidate.document.uuid === entry.token?.uuid);
          if (!token) throw new Error('View the scene containing this unit before activating it.');
          await requestActivation(token);
          token.control({ releaseOthers: true });
          await HolActionMenu.open(token);
        });
        activate.disabled = !!active || !!state.blocked;
        if (state.blocked) activate.title = 'The GM must resolve the interrupted phase first.';
        else if (active) activate.title = 'Another unit must finish its actions first.';
        controls.append(activate);
      }
      if (game.user.isGM && entry.actor?.type === 'unit' && state) {
        const select = document.createElement('select');
        select.setAttribute('aria-label', state.assignments[id] ? 'Change unit phase' : 'Assign unit phase');
        select.disabled = !!state.blocked;
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = 'Assign phase';
        select.append(blank);
        for (const type of state.types) {
          const option = document.createElement('option');
          option.value = type;
          option.textContent = type;
          option.selected = state.assignments[id] === type;
          select.append(option);
        }
        select.addEventListener('change', event => {
          event.stopPropagation();
          if (select.value) void assignUnitType(combat, [id], select.value).catch(reportTrackerError);
        });
        select.addEventListener('click', event => event.stopPropagation());
        controls.append(select);
      }
      row.append(controls);
    }
  }
}

export function registerPhaseTracker(): void {
  Hooks.on('renderCombatTracker', (app: CombatTracker) => {
    try {
      renderPhaseTracker(app);
    } catch (error) {
      reportTrackerError(error);
    }
  });
}
