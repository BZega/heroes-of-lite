import { SYSTEM_ID } from '../constants.ts';
import type { ReflexOption } from './reflexes.ts';

interface PromptData {
  id: string;
  userId: string;
  name: string;
  reason: string;
  options: ReflexOption[];
}
interface Pending {
  user: GameUser;
  actor: Actor;
  options: ReflexOption[];
  resolve: (choice: string | null) => void;
}
const pending = new Map<string, Pending>();
const displaying = new Set<string>();
const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

async function localPrompt(data: PromptData, onRender?: (dialog: { close(): Promise<unknown> }) => void): Promise<string | null> {
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: `Reflex - ${data.name}` },
    content: `<p>${escape(data.reason)}</p><p>Do you want to use ${
      data.options.map(option => escape(option.name)).join(' or ')}?</p>
      <select name="reflex"><option value="">No - continue</option>${data.options.map(option =>
        `<option value="${option.key}">${escape(option.name)} (${option.cost} Charge)</option>`).join('')}</select>`,
    render: (_event: unknown, dialog: { close(): Promise<unknown> }) => onRender?.(dialog),
    ok: { label: 'Continue', callback: (_event: Event, button: HTMLButtonElement) =>
      (button.form!.elements.namedItem('reflex') as HTMLSelectElement).value },
    rejectClose: false
  });
  if (choice == null || choice === '') return null;
  if (typeof choice !== 'string' || !data.options.some(option => option.key === choice)) throw new Error('Invalid Reflex choice.');
  return choice;
}

/** The owner answers; only the active GM holds and resolves the pending choice. */
export async function promptReflex(actor: Actor, name: string, options: ReflexOption[], reason: string): Promise<string | null> {
  const gm = game.users.activeGM;
  if (!gm?.isSelf) throw new Error('Only the active GM may request a Reflex decision.');
  const owners = (game.users.contents ?? []).filter(user => user.active && !user.isGM && actor.testUserPermission(user, 'OWNER'));
  const owner = owners.find(user => user.character?.uuid === actor.uuid) ?? owners.sort((a, b) => a.id.localeCompare(b.id))[0];
  const data: PromptData = { id: foundry.utils.randomID(), userId: owner?.id ?? gm.id, name, reason, options };
  if (!owner) return localPrompt(data);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: ChatMessage | undefined;
  const expired = Symbol('expired');
  const answer = new Promise<string | null | typeof expired>(resolve => {
    pending.set(data.id, { user: owner, actor, options, resolve });
    timer = setTimeout(() => resolve(expired), 60_000);
  });
  try {
    request = await ChatMessage.create({
      content: `<p>Reflex decision requested for ${escape(name)}.</p>`,
      whisper: [gm.id, owner.id], flags: { [SYSTEM_ID]: { reflexPrompt: data } }
    });
    const choice = await answer;
    if (choice !== expired) return choice;
    pending.delete(data.id);
    await request.delete();
    request = undefined;
    ui.notifications.warn(`No Reflex response from ${name} within 60 seconds. The GM will decide.`);
    return localPrompt({ ...data, userId: gm.id });
  } finally {
    if (timer) clearTimeout(timer);
    pending.delete(data.id);
    if (request) await request.delete();
  }
}

export function registerReflexPrompts(): void {
  Hooks.on('createChatMessage', (message: ChatMessage, _options: unknown, userId: string) => {
    const reply = message.flags?.[SYSTEM_ID]?.reflexReply;
    if (reply && typeof reply === 'object' && game.users.activeGM?.isSelf) {
      const { id, choice } = reply as { id?: unknown; choice?: unknown };
      const waiting = typeof id === 'string' ? pending.get(id) : undefined;
      if (!waiting) return;
      if (userId !== waiting.user.id || !waiting.actor.testUserPermission(waiting.user, 'OWNER')
        || choice !== null && !waiting.options.some(option => option.key === choice)) {
        console.warn('HoL | Rejected unauthorized or invalid Reflex response.');
        return;
      }
      pending.delete(String(id));
      waiting.resolve(choice as string | null);
      void message.delete().catch(error => console.error('HoL | Could not remove Reflex response:', error));
      return;
    }
    const data = message.flags?.[SYSTEM_ID]?.reflexPrompt as PromptData | undefined;
    if (!data || userId !== game.users.activeGM?.id || data.userId !== game.user.id || displaying.has(data.id)) return;
    displaying.add(data.id);
    let dialog: { close(): Promise<unknown> } | undefined;
    let closed = false;
    const hook = Hooks.on('deleteChatMessage', (deleted: ChatMessage) => {
      if (deleted.id !== message.id) return;
      closed = true;
      void dialog?.close();
    });
    void (async () => {
      try {
        const choice = await localPrompt(data, app => {
          dialog = app;
          if (closed) void app.close();
        });
        if (closed) return;
        await ChatMessage.create({
          content: '<p>Reflex response.</p>', whisper: [userId, game.user.id],
          flags: { [SYSTEM_ID]: { reflexReply: { id: data.id, choice } } }
        });
      } catch (error) {
        console.error('HoL | Reflex prompt failed:', error);
        ui.notifications.error('Could not answer the Reflex prompt. The GM will be offered the decision after the timeout.');
      } finally {
        displaying.delete(data.id);
        Hooks.off('deleteChatMessage', hook);
      }
    })();
  });
}
