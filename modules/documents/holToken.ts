import { buildUnitProfile } from '../rules.ts';
import { weaponTags } from '../refineIndex.ts';
import { isCarried } from '../combat/rescueState.ts';
import { isPlayerUnit } from '../combat/phaseState.ts';

export default class HeroesOfLiteToken extends TokenDocument {
  protected override _prepareDetectionModes(): void {
    const actor = this.actor;
    if (actor?.type === 'unit' && this.parent && !isCarried(this)) {
      const profile = buildUnitProfile(actor, { weaponTags });
      if (profile.currentHP > 0 && profile.skillList.some(skill => skill.type === 'passive' && skill.key === 'keen-vision')) {
        this.sight.enabled = true;
        this.sight.range = Math.max(this.sight.range, 4 * this.parent.grid.distance);
      }
    }
    super._prepareDetectionModes();
  }
}

export function registerUnitTokenDefaults(): void {
  Hooks.on('preCreateToken', (token: TokenDocument) => {
    if (isPlayerUnit(token.actor)) {
      token.updateSource({ 'sight.enabled': true, actorLink: true });
    }
  });
}

/** Reprepare from source so removing a skill restores GM-configured sight without writing token data. */
export function registerKeenVision(): void {
  const refresh = (actor?: Actor): void => {
    let changed = false;
    for (const token of canvas?.tokens?.placeables ?? []) {
      if (actor && token.actor?.uuid !== actor.uuid && token.document.actorId !== actor.id) continue;
      token.document.prepareData();
      token.initializeVisionSource();
      changed = true;
    }
    if (changed) canvas!.perception.update({ refreshVision: true });
  };
  Hooks.on('canvasReady', () => refresh());
  Hooks.on('updateActor', (actor: Actor) => refresh(actor));
  for (const event of ['createItem', 'updateItem', 'deleteItem']) {
    Hooks.on(event, (item: Item) => { if (item.actor) refresh(item.actor); });
  }
  for (const event of ['createActiveEffect', 'updateActiveEffect', 'deleteActiveEffect']) {
    Hooks.on(event, (effect: ActiveEffect) => { if (effect.parent instanceof Actor) refresh(effect.parent); });
  }
  Hooks.on('updateScene', (scene: Scene) => { if (scene.id === canvas?.scene?.id) refresh(); });
}
