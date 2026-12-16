/**
 * Registers the player-facing entry points for the automation: selected-token panel,
 * keybinding, chat commands, scene control tool and the `game.heroesOfLite` API.
 */

import { SYSTEM_ID } from '../constants.ts';
import HolActionMenu from '../combat/actionMenu.ts';
import HolCombatForecast from '../combat/forecast.ts';
import { resetMapCharge, runPhaseStart } from '../combat/actions.ts';
import { advanceStatusPhase } from '../effects/statuses.ts';
import { clearPhaseSkillBuffs, clearTonics } from '../effects/buffs.ts';
import { inferWeaponGroup, MAGICAL_WEAPON_GROUPS } from '../data/common.ts';
import { createTerrainTile, promptTerrainTile, promptRegionTerrain, reportMovement, syncSceneTerrain } from './terrain.ts';
import { phaseState } from '../combat/phaseState.ts';
import { isCarried } from '../combat/rescueState.ts';
import { divineRoll, manageDivineDice } from '../optionalRules.ts';
import { withTurnLock } from '../combat/turnLock.ts';
import { requestMovementReset } from '../combat/authority.ts';
import { toggleMovementOverride } from '../combat/movement.ts';
import CommerceApp from '../sheets/commerceApp.ts';
import RefineRewardApp from '../sheets/refineRewardApp.ts';
import { clearTempleBlessings, openTemple } from '../temple.ts';
import { openStartingShop } from '../sheets/startingShop.ts';
import { openSell } from '../inventoryTransactions.ts';
import { createMapObject, promptMapObject } from '../mapObjects/objects.ts';
import { promptObjectInteraction } from '../mapObjects/interactions.ts';
import {
  advanceUnitPhase, assignUnitType, configureUnitTypes, promptAssignUnitType,
  promptUnitTypes, resumeUnitPhases
} from '../combat/phases.ts';

function reportPhaseError(error: unknown): void {
  console.error('HoL | Phase management failed:', error);
  ui.notifications?.error(error instanceof Error ? error.message : 'Phase management failed. See the console.');
}

function escapeChat(value: string): string {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

/**
 * Backfill the weapon group on world weapons that were created without one,
 * guessing from the weapon name. Weapons that already have a group are left alone.
 */
async function repairWeaponGroups(): Promise<number> {
  let repaired = 0;
  for (const item of game.items) {
    if (item.type !== 'weapon' || item.system.weaponGroup) continue;
    const group = inferWeaponGroup(item.name);
    if (!group) continue;
    await item.update({
      'system.weaponGroup': group,
      'system.damageType': MAGICAL_WEAPON_GROUPS.has(group) ? 'magical' : 'physical'
    });
    repaired += 1;
  }

  for (const actor of game.actors) {
    for (const item of actor.items) {
      if (item.type !== 'weapon' || item.system.weaponGroup) continue;
      const group = inferWeaponGroup(item.name);
      if (!group) continue;
      await item.update({
        'system.weaponGroup': group,
        'system.damageType': MAGICAL_WEAPON_GROUPS.has(group) ? 'magical' : 'physical'
      });
      repaired += 1;
    }
  }

  ui.notifications?.info(`Heroes of Lite: set the weapon group on ${repaired} weapon(s).`);
  return repaired;
}

/** Open the forecast for the controlled token against the single target. */
async function quickAttack(): Promise<void> {
  const attacker = canvas?.tokens?.controlled?.[0] ?? game.user.character?.getActiveTokens()?.[0];
  const targets = Array.from(game.user.targets);
  if (targets.length !== 1) {
    ui.notifications?.warn('Target exactly one unit first.');
    return;
  }
  await HolCombatForecast.open(attacker, targets[0]);
}

export function registerApi(): void {
  game.heroesOfLite = {
    openActions: (token: Token) => HolActionMenu.open(token),
    attack: (attacker: Token, defender: Token) => HolCombatForecast.open(attacker, defender),
    quickAttack,
    tagRegionTerrain: promptRegionTerrain,
    createTerrainTile,
    openTerrainPalette: promptTerrainTile,
    createMapObject,
    openMapObjectPalette: promptMapObject,
    interact: promptObjectInteraction,
    syncTerrain: syncSceneTerrain,
    movementReport: reportMovement,
    resetMovement: requestMovementReset,
    toggleMovementOverride,
    runPhaseStart,
    configureUnitTypes,
    assignUnitType,
    advanceUnitPhase,
    resumeUnitPhases,
    repairWeaponGroups,
    divineRoll,
    divineDice: manageDivineDice
  };
}

export function registerKeybindings() {
  game.keybindings.register(SYSTEM_ID, 'openActions', {
    name: 'Open Action Menu',
    hint: 'Opens the Heroes of Lite action menu for the selected token.',
    editable: [{ key: 'KeyQ' }],
    onDown: () => { HolActionMenu.open(); return true; }
  });

  game.keybindings.register(SYSTEM_ID, 'quickAttack', {
    name: 'Attack Target',
    hint: 'Opens the combat forecast against your current target.',
    editable: [{ key: 'KeyE' }],
    onDown: () => { quickAttack(); return true; }
  });
}

/** Keep one action panel in step with the user's controlled unit. */
export function registerActionSelection(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  const refresh = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      const controlled = canvas?.tokens?.controlled ?? [];
      const token = controlled.length === 1 ? controlled[0]! : null;
      pending = pending.then(() => HolActionMenu.select(token)).catch(error => {
        console.error('HoL | Could not open selected unit actions:', error);
        ui.notifications?.error('Could not open unit actions. See the console for details.');
      });
    }, 0);
  };
  Hooks.on('controlToken', refresh);
  const bindClick = (token: Token): void => {
    token.off('pointertap', onTokenClick);
    token.on('pointertap', onTokenClick);
  };
  const onTokenClick = (): void => { refresh(); };
  Hooks.on('drawToken', bindClick);
  Hooks.on('canvasReady', () => { for (const token of canvas?.tokens?.placeables ?? []) bindClick(token); });
  Hooks.on('canvasTearDown', () => {
    if (timer !== undefined) clearTimeout(timer);
    pending = pending.then(() => HolActionMenu.select(null)).catch(error => {
      console.error('HoL | Could not close unit actions:', error);
      ui.notifications?.error('Could not close unit actions. See the console for details.');
    });
  });
}

export function registerChatCommands() {
  Hooks.on('chatMessage', (chatLog, message) => {
    const command = message.trim().toLowerCase();
    if (command === '/hol divine') {
      void manageDivineDice().catch(reportPhaseError);
      return false;
    }
    if (command.startsWith('/hol divine-roll ')) {
      void divineRoll(message.trim().slice('/hol divine-roll '.length)).catch(reportPhaseError);
      return false;
    }
    if (command === '/hol' || command === '/actions') {
      HolActionMenu.open();
      return false;
    }
    if (command === '/attack') {
      quickAttack();
      return false;
    }
    if (command === '/hol phases') {
      void promptUnitTypes().catch(reportPhaseError);
      return false;
    }
    if (command === '/hol assign') {
      void promptAssignUnitType().catch(reportPhaseError);
      return false;
    }
    if (command === '/hol next') {
      if (!game.combat) ui.notifications?.warn('Create an encounter first.');
      else void advanceUnitPhase(game.combat).catch(reportPhaseError);
      return false;
    }
    if (command === '/hol resume') {
      if (!game.combat) ui.notifications?.warn('Create an encounter first.');
      else {
        const combat = game.combat;
        void foundry.applications.api.DialogV2.confirm({
          window: { title: 'Resume Interrupted Phase' },
          content: '<p>Resolve any partially applied phase effects manually before continuing. Resume phase advancement?</p>'
        }).then(confirmed => confirmed ? resumeUnitPhases(combat) : undefined).catch(reportPhaseError);
      }
      return false;
    }
    return true;
  });
}

/** GM tools for creating terrain Tiles and tagging Tiles or Regions. */
export function registerSceneControls() {
  Hooks.on('renderItemDirectory', (_app: unknown, html: HTMLElement) => {
    html.querySelector('.hol-commerce-shortcuts')?.remove();
    const services = document.createElement('div');
    services.className = 'hol-commerce-shortcuts';
    const label = document.createElement('label');
    label.textContent = 'Services for ';
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Character using shops and services');
    const selected = canvas?.tokens?.controlled?.length === 1
      ? canvas.tokens.controlled[0]?.document.actorId : game.user.character?.id;
    for (const actor of game.actors.filter(actor => actor.type === 'unit' && actor.isOwner)) {
      const option = document.createElement('option');
      option.value = actor.id;
      option.textContent = actor.name;
      option.selected = actor.id === selected;
      select.append(option);
    }
    label.append(select);
    services.append(label);
    const character = (): Actor => {
      const actor = game.actors.get(select.value);
      if (!actor || actor.type !== 'unit' || !actor.isOwner) throw new Error('Choose a character you own.');
      return actor;
    };
    const entries: [string, string, () => Promise<unknown>][] = [
      ['Shop', 'fas fa-store', () => CommerceApp.open('shop', game.user.isGM && !select.value ? undefined : character())],
      ['Blacksmith', 'fas fa-hammer', () => CommerceApp.open('blacksmith', game.user.isGM && !select.value ? undefined : character())],
      ['Starting Purchases', 'fas fa-coins', () => openStartingShop(character())],
      ['Level-Up Refine', 'fas fa-gem', () => RefineRewardApp.open(character())],
      ['Redeem Gems', 'fas fa-sack-dollar', () => openSell(character())]
    ];
    if (game.user.isGM) entries.splice(2, 0, ['Temple', 'fas fa-place-of-worship', () => openTemple(character())]);
    for (const [title, icon, open] of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.innerHTML = `<i class="${icon}"></i> ${title}`;
      button.addEventListener('click', () => {
        void Promise.resolve().then(open).catch(error => {
          console.error('HoL | Could not open service:', error);
          ui.notifications.error(error instanceof Error ? error.message : 'Could not open service. See the console.');
        });
      });
      services.append(button);
    }
    (html.querySelector('.directory-header') ?? html).append(services);
  });
  Hooks.on('getSceneControlButtons', controls => {
    const tokens = Array.isArray(controls) ? controls.find(control => control.name === 'tokens') : controls.tokens;
    if (!game.user.isGM) return;
    if (tokens) {
      const tool = { name: 'holMapObjects', title: 'Create Map Object', icon: 'fas fa-dungeon', button: true,
        onChange: () => { void promptMapObject().catch(reportPhaseError); } };
      if (Array.isArray(tokens.tools)) tokens.tools.push(tool);
      else tokens.tools[tool.name] = tool;
    }
    for (const layer of ['regions', 'tiles'] as const) {
      const control = Array.isArray(controls) ? controls.find(control => control.name === layer) : controls[layer];
      if (!control) continue;
      const add = (name: string, title: string, action: () => Promise<void>): void => {
        const tool = { name, title, icon: 'fas fa-mountain-sun', button: true,
          onChange: () => { void action().catch(error => {
            console.error('HoL | Terrain editing failed:', error);
            ui.notifications?.error(error instanceof Error ? error.message : 'Terrain editing failed. See the console.');
          }); } };
        if (Array.isArray(control.tools)) control.tools.push(tool);
        else control.tools[name] = tool;
      };
      add('holTerrain', 'Tag Terrain', () => promptRegionTerrain(layer));
      if (layer === 'tiles') add('holCreateTerrain', 'Create Terrain Tile', promptTerrainTile);
    }
  });
}

/**
 * Count down every status inflicted by the side whose phase is starting.
 *
 * This is deliberately combat-wide rather than per-combatant: a status counts
 * down on the phase of whoever *inflicted* it (rules p.29), so when the Enemy
 * Phase begins, every status an enemy inflicted ticks, wherever it landed.
 */
async function advancePhaseStatuses(combat: Combat, phaseOwner: number): Promise<void> {
  const seen = new Set<string>();

  for (const combatant of combat.combatants) {
    const actor = combatant.actor;
    if (actor?.type !== 'unit' || seen.has(actor.uuid)) continue;
    seen.add(actor.uuid);

    const expired = await advanceStatusPhase(actor, phaseOwner, combatant.token?.disposition ?? null);
    if (expired.length) {
      const hidden = Array.from(combat.combatants).some(entry =>
        entry.actor?.uuid === actor.uuid && (entry.hidden || entry.token?.hidden));
      await ChatMessage.create({
        content: `<p class="hol-chat-line"><strong>${escapeChat(actor.name)}</strong> recovered from ${expired.map(escapeChat).join(', ')}.</p>`,
        ...(hidden ? { whisper: [game.users.activeGM!.id] } : {})
      });
    }
  }
}

/**
 * Tonics last until the end of the map and Charge resets at the start of one
 * (rules p.20, p.37), so ending the encounter clears both.
 */
async function endOfMapCleanup(combat: Combat): Promise<void> {
  const seen = new Set<string>();
  for (const combatant of combat.combatants) {
    const actor = combatant.actor;
    if (actor?.type !== 'unit' || seen.has(actor.uuid)) continue;
    seen.add(actor.uuid);

    await clearTonics(actor);
    await clearPhaseSkillBuffs(actor, combat.id);
    if (actor.system.charge) await actor.update({ 'system.charge': 0 });
  }
  await clearTempleBlessings(combat);
}

/** Run start-of-phase bookkeeping when the combat turn advances. */
export function registerTurnAutomation() {
  Hooks.on('combatStart', (combat: Combat) => {
    if (!game.users.activeGM?.isSelf || (phaseState(combat)?.index ?? -1) >= 0) return;
    return withTurnLock(() => resetMapCharge(combat));
  });
  Hooks.on('combatTurnChange', async (combat, previous, current) => {
    if (!game.users.activeGM?.isSelf) return;
    if ((phaseState(combat)?.index ?? -1) >= 0) return;
    const combatant = combat.combatants.get(current?.combatantId);
    const actor = combatant?.actor;
    if (actor?.type !== 'unit' || (combatant?.token && isCarried(combatant.token))) return;

    const previousDisposition = combat.combatants.get(previous?.combatantId)?.token?.disposition ?? null;
    const disposition = combatant.token?.disposition ?? null;
    if (disposition !== null && previousDisposition !== disposition) {
      await advancePhaseStatuses(combat, disposition);
    }

    const notes = await runPhaseStart(actor, combat);
    if (notes.length) {
      await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ actor }),
        content: `<p class="hol-chat-line"><strong>${escapeChat(actor.name)}</strong>: ${notes.map(escapeChat).join('; ')}.</p>`,
        ...(combatant.hidden || combatant.token?.hidden ? { whisper: [game.users.activeGM!.id] } : {})
      });
    }
  });

  Hooks.on('deleteCombat', async combat => {
    if (!game.users.activeGM?.isSelf) return;
    await withTurnLock(() => endOfMapCleanup(combat));
  });
}
