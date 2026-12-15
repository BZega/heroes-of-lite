import { syncSceneTerrain } from '../automation/terrain.ts';
import { registerObjectInteractions } from './interactions.ts';
import { syncObjectWalls } from './objects.ts';

export function registerMapObjects(): void {
  registerObjectInteractions();
  const report = (error: unknown): void => {
    console.error('HoL | Map object sync failed:', error);
    ui.notifications.error(error instanceof Error ? error.message : 'Map object sync failed. See the console.');
  };
  let queue = Promise.resolve();
  const sync = (actor?: Actor): void => {
    if (!game.users.activeGM?.isSelf) return;
    queue = queue.then(async () => {
      for (const token of canvas?.scene?.tokens ?? []) {
        if (token.actor?.type === 'mapObject' && (!actor || token.actor.uuid === actor.uuid)) await syncObjectWalls(token);
      }
      await syncSceneTerrain();
    }).catch(report);
  };
  Hooks.on('canvasReady', () => sync());
  Hooks.on('updateActor', (actor: Actor) => { if (actor.type === 'mapObject') sync(actor); });
  for (const event of ['createToken', 'deleteToken', 'updateToken']) {
    Hooks.on(event, (token: TokenDocument) => { if (token.actor?.type === 'mapObject') sync(); });
  }
  Hooks.on('preCreateToken', (token: TokenDocument) => {
    if (token.actor?.type !== 'mapObject') return;
    token.updateSource({ actorLink: false, disposition: 0, 'sight.enabled': false });
  });
  Hooks.on('preUpdateToken', (token: TokenDocument, changes: Record<string, unknown>) => {
    if (token.actor?.type === 'mapObject' && changes.actorLink === true) {
      ui.notifications.error('Map object tokens must remain unlinked so HP and loot are independent.');
      return false;
    }
  });
}
