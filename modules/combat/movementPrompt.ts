import { SYSTEM_ID } from '../constants.ts';
import { escapeHTML } from '../creation.ts';
import { slugForSkill } from '../skills.ts';
import { requestMovementSkill } from './authority.ts';
import { pendingMovement, postMovementOptions } from './skillMovement.ts';

const showing = new Set<string>();

function reportPromptError(error: unknown): void {
  console.error('HoL | Post-combat movement failed:', error);
  ui.notifications.error(error instanceof Error ? error.message : 'Post-combat movement failed. See the console.');
}

/** Reused by the automatic follow-up and by Skills on token and character panels. */
export async function promptPostCombatMovement(token: Token, key?: string): Promise<void> {
  const source = token.document;
  if (showing.has(source.uuid)) return;
  if (!token.actor?.isOwner) throw new Error('You do not control this unit.');
  const pending = pendingMovement(source);
  if (!pending) throw new Error('The post-combat movement window has ended.');
  if (key && !pending.skills.some(skill => skill === key)) throw new Error('That movement Strategy is no longer available.');
  showing.add(source.uuid);
  try {
    const foe = Array.from(source.parent!.tokens).find(other => other.id === pending.foeId);
    if (!foe) throw new Error('The combat opponent is no longer on the scene.');
    const options = pending.skills.filter(skill => !key || skill === key).flatMap(skill =>
      postMovementOptions(source, foe, skill).map(({ option, plan, reason }) => {
        const assigned = (token.actor!.system.skills ?? []) as (string | null)[];
        const item = assigned.map(id => id ? token.actor!.items.get(id) : null)
          .find(item => item && slugForSkill(item) === skill);
        const destinations = plan.placements.map(({ token: mover, path }) => {
          const end = path.at(-1)!;
          return `${mover.name} to (${end.x / source.parent!.grid.size}, ${end.y / source.parent!.grid.size})`;
        }).join('; ');
        return { value: `${skill}:${option}`, skill, option, reason,
          label: `${item?.name ?? skill.replace(/-/g, ' ')}: ${destinations}` };
      }));
    const available = options.filter(option => !option.reason);
    const result = await foundry.applications.api.DialogV2.wait({
      window: { title: `Post-Combat Movement - ${token.name}` }, rejectClose: false,
      content: '<p>Combat has resolved. Choose a declared movement Strategy and destination. This costs no additional action or movement.</p>'
        + `<select name="movement" aria-label="Post-combat movement">${options.map(option =>
          `<option value="${option.value}" ${option.reason ? 'disabled' : ''} ${option === available[0] ? 'selected' : ''}>${escapeHTML(option.label)}${option.reason ? ` - ${escapeHTML(option.reason)}` : ''}</option>`).join('')}</select>`
        + options.filter(option => option.reason).map(option => `<p>${escapeHTML(option.label)}: ${escapeHTML(option.reason)}</p>`).join('')
        + '<p>Resolve multiple declared Strategies in any order. Later keeps them available in Skills; Wait or normal movement forfeits them.</p>',
      buttons: [
        ...(available.length ? [{ action: 'move', label: 'Move', default: true,
          callback: (_event: Event, button: HTMLButtonElement) =>
            (button.form!.elements.namedItem('movement') as HTMLSelectElement).value }] : []),
        { action: 'skip', label: 'Skip remaining movement' },
        { action: 'later', label: 'Later' }
      ]
    });
    if (result === null || result === 'later') return;
    const selected = available.find(option => option.value === result);
    if (result !== 'skip' && !selected) throw new Error('Choose a legal movement destination.');
    await requestMovementSkill(token, { kind: 'postCombat', key: selected?.skill ?? 'skip', option: selected?.option,
      targetId: null, pendingId: pending.id, turnKey: pending.turnKey });
  } finally {
    showing.delete(source.uuid);
    const next = pendingMovement(source);
    // The local GM can finish movement while its dialog is still awaiting the request.
    if (next?.userId === game.user.id && next.id === pending.id && next.skills.join() !== pending.skills.join()) {
      await promptPostCombatMovement(token);
    }
  }
}

/** Only the authenticated combat requester's client opens the automatic follow-up. */
export function registerPostCombatMovementPrompts(): void {
  Hooks.on('updateToken', (source: TokenDocument, changes: Record<string, any>) => {
    if (!Object.hasOwn(changes, `flags.${SYSTEM_ID}.postCombatMovement`)
      && !Object.hasOwn(changes.flags?.[SYSTEM_ID] ?? {}, 'postCombatMovement')) return;
    const pending = pendingMovement(source);
    if (!pending || pending.userId !== game.user.id) return;
    const token = canvas?.tokens?.placeables.find(token => token.document.uuid === source.uuid);
    if (token) void promptPostCombatMovement(token).catch(reportPromptError);
  });
}
