/**
 * Per-phase danger zones: every space a phase's units could move to or reach next turn,
 * shaded in one colour per phase and toggled from the token controls.
 */

import { phaseState } from './phaseState.ts';
import { isCarried } from './rescueState.ts';
import { threatRange } from './rangeOverlay.ts';

const STYLES = {
  partner: { color: 0x3fbf5f, border: 0x1f7a3a, alpha: 0.3 },
  enemy: { color: 0xe64045, border: 0xa51d2d, alpha: 0.3 },
  other: { color: 0xf2c94c, border: 0xb8901a, alpha: 0.3 }
} as const;
const ICONS = { partner: 'fas fa-handshake', enemy: 'fas fa-skull', other: 'fas fa-flag' } as const;
const REFRESH_HOOKS = ['controlToken', 'updateToken', 'moveToken', 'createToken', 'deleteToken',
  'updateActor', 'createItem', 'updateItem', 'deleteItem', 'createActiveEffect', 'updateActiveEffect', 'deleteActiveEffect',
  'updateCombat', 'createCombatant', 'updateCombatant', 'deleteCombatant', 'deleteCombat', 'updateScene',
  'createWall', 'updateWall', 'deleteWall', 'createTile', 'updateTile', 'deleteTile',
  'createRegion', 'updateRegion', 'deleteRegion'];

const shown = new Set<string>();
let requestRefresh = (): void => {};

function kind(type: string): keyof typeof STYLES {
  const name = type.trim().toLowerCase();
  return name === 'partner' || name === 'enemy' ? name : 'other';
}

export function threatStyle(type: string): (typeof STYLES)[keyof typeof STYLES] {
  return STYLES[kind(type)];
}

export function isThreatShown(type: string): boolean {
  return shown.has(type);
}

export function toggleThreatPhase(type: string, show = !shown.has(type)): void {
  if (show) shown.add(type);
  else shown.delete(type);
  requestRefresh();
}

/** Players only see ranges of units and spaces they can currently see. */
function visibleCells(scene: Scene): (point: Point) => boolean {
  if (game.user.isGM) return () => true;
  const size = scene.grid.size, cache = new Map<string, boolean>();
  return point => {
    const cell = `${point.x},${point.y}`, cached = cache.get(cell);
    if (cached !== undefined) return cached;
    if (!canvas?.visibility) throw new Error('Foundry visibility is unavailable for phase ranges.');
    const visible = canvas.visibility.testVisibility({ x: point.x + size / 2, y: point.y + size / 2 }, { tolerance: 0 });
    cache.set(cell, visible);
    return visible;
  };
}

/** Every space the phase's units could move to or reach, merged into one zone. */
export function phaseThreatCells(type: string, canPreview?: (point: Point) => boolean): Point[] {
  const combat = game.combat, state = phaseState(combat), scene = canvas?.scene;
  if (!combat || !state || !scene || combat.scene && combat.scene.id !== scene.id) return [];
  const cells = new Map<string, Point>();
  for (const token of canvas?.tokens?.placeables ?? []) {
    const document = token.document;
    const member = combat.combatants.find(entry => entry.token?.uuid === document.uuid);
    if (!member || state.assignments[member.id] !== type || token.actor?.type !== 'unit' || isCarried(document)) continue;
    if (!game.user.isGM && (document.hidden || document.object?.visible === false)) continue;
    const range = threatRange(token, canPreview);
    for (const point of [...range.movement, ...range.attack, ...range.heal, ...range.currentAttack, ...range.currentHeal]) {
      cells.set(`${point.x},${point.y}`, point);
    }
  }
  return [...cells.values()];
}

function configuredPhases(): string[] {
  // An invalid phase configuration is reported by the combat tracker; the toolbar just omits the toggles.
  try { return phaseState(game.combat)?.types ?? []; } catch { return []; }
}

export function registerThreatOverlay(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true, painted: string[] = [], phases = '';
  const clear = (): void => {
    const grid = canvas?.interface?.grid;
    if (grid) for (const name of painted) grid.destroyHighlightLayer(name);
    painted = [];
  };
  const refresh = (): void => {
    timer = undefined;
    clear();
    const grid = canvas?.interface?.grid, scene = canvas?.scene;
    if (!active || !shown.size || !grid || !scene || scene.grid.type !== 1) return;
    const canPreview = visibleCells(scene);
    (phaseState(game.combat)?.types ?? []).forEach((type, index) => {
      if (!shown.has(type)) return;
      const name = `hol-threat-${index}`, style = threatStyle(type);
      grid.addHighlightLayer(name);
      painted.push(name);
      for (const point of phaseThreatCells(type, canPreview)) grid.highlightPosition(name, { ...point, ...style });
    });
  };
  const schedule = (): void => {
    if (!active || timer !== undefined) return;
    timer = setTimeout(() => {
      try { refresh(); } catch (error) {
        clear();
        console.error('HoL | Phase range overlay failed:', error);
        ui.notifications.error(error instanceof Error ? error.message : 'Phase range overlay failed. See the console.');
      }
    }, 100);
  };
  requestRefresh = schedule;
  // Re-preparing the toolbar resets Foundry's own toggles, so only do it when the phase list changes.
  const syncControls = (): void => {
    const next = configuredPhases().join('\u0000');
    if (next === phases) return;
    phases = next;
    void ui.controls?.render?.({ reset: true });
  };
  Hooks.on('getSceneControlButtons', (controls: any) => {
    const tokens = Array.isArray(controls) ? controls.find(control => control.name === 'tokens') : controls.tokens;
    if (!tokens) return;
    configuredPhases().forEach((type, index) => {
      const tool = { name: `holThreat${index}`, title: `Show ${type} Range`, icon: ICONS[kind(type)], toggle: true,
        active: shown.has(type), onChange: (_event: Event, show?: boolean) => {
          toggleThreatPhase(type, typeof show === 'boolean' ? show : undefined);
        } };
      if (Array.isArray(tokens.tools)) tokens.tools.push(tool);
      else tokens.tools[tool.name] = tool;
    });
  });
  for (const event of ['createCombat', 'updateCombat', 'deleteCombat']) Hooks.on(event, syncControls);
  for (const event of REFRESH_HOOKS) Hooks.on(event, () => { if (shown.size) schedule(); });
  // Player zones depend on what their units can see.
  Hooks.on('sightRefresh', () => { if (shown.size && !game.user.isGM) schedule(); });
  Hooks.on('canvasReady', () => { active = true; syncControls(); schedule(); });
  Hooks.on('canvasTearDown', () => {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    clear();
  });
}
