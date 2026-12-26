/**
 * The save and update banner: a small, non-modal card in the page's top-right corner after a
 * login form is submitted. Like the inline menu it lives in a closed shadow root in the top
 * layer, holds no secrets (names and usernames only; the password stays in the worker), and only
 * trusted clicks and key presses answer it, so the page can't save or dismiss on the user's behalf.
 */
import type { LoginTarget, SaveAnswer, SavePrompt, SaveResult } from '../shared/messages';
import { GUARD_STYLE, hostStyle, PromptGuard } from './prompt-guard';

export interface BannerCallbacks {
  /** Send the answer to the worker; resolves to what to show next, or throws. */
  onAnswer(answer: SaveAnswer): Promise<SaveResult>;
}

export const CARD_STYLE = `
:host { all: initial; }
.card {
  box-sizing: border-box;
  width: 320px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  background: #fff;
  color: #1c1c1e;
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.2);
  font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.brand { color: #6b6b70; font-size: 11px; letter-spacing: 0.02em; }
.title { font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
.sub { color: #6b6b70; overflow-wrap: anywhere; }
label[hidden] { display: none; }
label { display: flex; flex-direction: column; gap: 3px; color: #6b6b70; font-size: 12px; }
input, select {
  font: inherit; color: inherit; background: transparent;
  padding: 6px 8px; border: 1px solid rgba(0, 0, 0, 0.2); border-radius: 6px;
}
.actions { display: flex; gap: 6px; align-items: center; }
.grow { flex: 1; }
button {
  font: inherit; cursor: pointer; padding: 6px 12px; border-radius: 6px;
  border: 1px solid rgba(0, 0, 0, 0.2); background: transparent; color: inherit;
}
button.primary { background: #3b5bdb; border-color: #3b5bdb; color: #fff; }
button.link { border: 0; padding: 4px 0; color: #6b6b70; text-decoration: underline; }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid #3b5bdb; outline-offset: 1px; }
.error { color: #c92a2a; }
@media (prefers-color-scheme: dark) {
  .card { background: #2c2c2e; color: #f2f2f7; border-color: rgba(255, 255, 255, 0.14); }
  .brand, .sub, label, button.link { color: #a1a1a6; }
  input, select, button { border-color: rgba(255, 255, 255, 0.25); }
  button.primary { background: #748ffc; border-color: #748ffc; color: #0b0b0f; }
  .error { color: #ff8787; }
}
`;

/** A saved login in a prompt's list, saying when others will read what is saved on it. */
export function targetLabel({ name, username, sharedWith }: LoginTarget): string {
  const label = username ? `${name} (${username})` : name;
  return sharedWith ? `${label}, shared with ${sharedWith}` : label;
}

/** The "A new login" choice, saying where it goes when that isn't the user's own vault. */
export function newLoginLabel(destination: string | undefined): string {
  return destination ? `A new login in ${destination}` : 'A new login';
}

/** Shown when the place a prompt named can't be used anymore, next to the new one. */
const MOVED_TEXT = 'Not saved yet: the place for new logins changed. Check it, then save again.';

/** How long a confirmation ("Saved") stays before the banner goes away. */
const CONFIRM_MS = 2500;

export class SaveBanner {
  private host: HTMLElement | null = null;
  private guard: PromptGuard | null = null;
  private card: HTMLElement | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The prompt on screen, so the same one isn't rebuilt (and an edited name lost). */
  private shown: string | null = null;

  constructor(private readonly callbacks: BannerCallbacks) {}

  get isOpen(): boolean {
    return this.host !== null;
  }

  show(prompt: SavePrompt): void {
    const key = JSON.stringify(prompt);
    if (this.host && this.shown === key) return;
    this.close();
    this.shown = key;
    this.mount();
    this.render(prompt);
  }

  close(): void {
    clearTimeout(this.timer);
    this.guard?.stop();
    this.guard = null;
    this.host?.remove();
    this.host = null;
    this.card = null;
    this.shown = null;
  }

  private mount(): void {
    const host = document.createElement('vibepass-banner');
    host.setAttribute(
      'style',
      hostStyle([
        'position: fixed',
        'top: 12px',
        'right: 12px',
        'left: auto',
        'bottom: auto',
        'margin: 0',
        'padding: 0',
        'border: 0',
        'background: transparent',
        'overflow: visible',
        'display: block',
        'z-index: 2147483647',
        'color-scheme: light dark',
      ]),
    );
    host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CARD_STYLE + GUARD_STYLE;
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Vibepass');
    card.addEventListener('keydown', (event) => {
      if (event.isTrusted && event.key === 'Escape') {
        event.stopPropagation();
        void this.answer({ action: 'dismiss' });
      }
    });
    root.append(style, card);
    document.documentElement.append(host);
    const popover = host as Partial<Pick<HTMLElement, 'showPopover'>>;
    try {
      popover.showPopover?.call(host);
    } catch {
      // No popover support: the fixed position and z-index still apply.
    }
    this.host = host;
    this.guard = new PromptGuard(host);
    this.card = card;
  }

  private el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  /** A button that only answers to a real click (or Enter or Space on it) while in plain view. */
  private button(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = this.el('button', className, label);
    button.type = 'button';
    button.addEventListener('click', (event) => {
      if (event.isTrusted && this.guard?.accepts()) onClick();
    });
    return button;
  }

  private render(prompt: SavePrompt): void {
    const card = this.card;
    if (!card) return;
    card.replaceChildren(this.el('div', 'brand', 'Vibepass'));
    const status = this.el('div', 'error');
    status.setAttribute('role', 'status');

    if (prompt.kind === 'save') {
      card.append(this.el('div', 'title', `Save this login for ${prompt.host}?`));
      if (prompt.username) card.append(this.el('div', 'sub', prompt.username));
      if (prompt.hiddenMatch) {
        card.append(
          this.el(
            'div',
            'sub',
            'You have a login for this site in a vault that’s turned off here. This saves a new one.',
          ),
        );
      }
      if (prompt.moved) card.append(this.el('div', 'sub', MOVED_TEXT));
      if (prompt.destination) card.append(this.el('div', 'sub', `Saves to ${prompt.destination}`));
      const label = this.el('label', '', 'Name');
      const name = this.el('input', '');
      name.value = prompt.suggestedName;
      name.addEventListener('keydown', (event) => {
        if (event.isTrusted && event.key === 'Enter') {
          event.preventDefault();
          if (this.guard?.accepts()) {
            void this.answer({ action: 'save', name: name.value }, status);
          }
        }
      });
      label.append(name);
      card.append(label);
      const actions = this.el('div', 'actions');
      actions.append(
        this.button('Save', 'primary', () => {
          void this.answer({ action: 'save', name: name.value }, status);
        }),
        this.button('Not now', '', () => {
          void this.answer({ action: 'dismiss' });
        }),
        this.el('span', 'grow'),
        this.button('Never for this site', 'link', () => {
          void this.answer({ action: 'never' });
        }),
      );
      card.append(actions, status);
      return;
    }

    if (prompt.kind === 'provider') {
      this.renderProvider(prompt, card, status);
      return;
    }

    const [first] = prompt.items;
    card.append(
      this.el(
        'div',
        'title',
        prompt.items.length === 1 && first
          ? `Update the password for ${first.name}?`
          : `Update a saved password for ${prompt.host}?`,
      ),
    );
    if (prompt.username) card.append(this.el('div', 'sub', prompt.username));
    if (prompt.items.length === 1 && first?.sharedWith) {
      const text = `Shared with ${first.sharedWith}. Its members will be able to see this password.`;
      card.append(this.el('div', 'sub', text));
    }
    let select: HTMLSelectElement | null = null;
    if (prompt.items.length > 1) {
      const label = this.el('label', '', 'Login');
      select = this.el('select', '');
      for (const item of prompt.items) {
        const option = this.el('option', '', targetLabel(item));
        option.value = item.id;
        select.append(option);
      }
      label.append(select);
      card.append(label);
    }
    const actions = this.el('div', 'actions');
    actions.append(
      this.button('Update', 'primary', () => {
        const id = select?.value ?? first?.id;
        if (id) void this.answer({ action: 'update', id }, status);
      }),
      this.button('Not now', '', () => {
        void this.answer({ action: 'dismiss' });
      }),
    );
    card.append(actions, status);
  }

  /** "Save “Sign in with GitHub” for app.netlify.com?": onto a login for the site, or a new one. */
  private renderProvider(
    prompt: Extract<SavePrompt, { kind: 'provider' }>,
    card: HTMLElement,
    status: HTMLElement,
  ): void {
    card.append(
      this.el('div', 'title', `Save “Sign in with ${prompt.providerName}” for ${prompt.host}?`),
    );
    if (prompt.moved) card.append(this.el('div', 'sub', MOVED_TEXT));
    const NEW = '';
    let target: HTMLSelectElement | null = null;
    if (prompt.items.length > 0) {
      const label = this.el('label', '', 'Save to');
      target = this.el('select', '');
      for (const item of prompt.items) {
        const option = this.el('option', '', targetLabel(item));
        option.value = item.id;
        target.append(option);
      }
      const fresh = this.el('option', '', newLoginLabel(prompt.destination));
      fresh.value = NEW;
      target.append(fresh);
      if (prompt.items[0]?.sharedWith) target.value = NEW;
      label.append(target);
      card.append(label);
    } else if (prompt.destination) {
      card.append(this.el('div', 'sub', `Saves to ${prompt.destination}`));
    }
    const nameLabel = this.el('label', '', 'Name');
    const name = this.el('input', '');
    name.value = prompt.suggestedName;
    nameLabel.append(name);
    card.append(nameLabel);
    const syncName = () => {
      nameLabel.hidden = target !== null && target.value !== NEW;
    };
    target?.addEventListener('change', syncName);
    syncName();

    let account: HTMLSelectElement | null = null;
    if (prompt.accounts.length > 0) {
      const label = this.el('label', '', `${prompt.providerName} account`);
      account = this.el('select', '');
      for (const item of prompt.accounts) {
        const option = this.el(
          'option',
          '',
          item.username ? `${item.username} (${item.name})` : item.name,
        );
        option.value = item.id;
        account.append(option);
      }
      const any = this.el('option', '', `Any ${prompt.providerName} account`);
      any.value = NEW;
      account.append(any);
      label.append(account);
      card.append(label);
    }

    const save = () => {
      const id = target && target.value !== NEW ? target.value : null;
      const linkedId = account && account.value !== NEW ? account.value : null;
      void this.answer({ action: 'save-provider', id, name: name.value, linkedId }, status);
    };
    name.addEventListener('keydown', (event) => {
      if (event.isTrusted && event.key === 'Enter') {
        event.preventDefault();
        if (this.guard?.accepts()) save();
      }
    });
    const actions = this.el('div', 'actions');
    actions.append(
      this.button('Save', 'primary', save),
      this.button('Not now', '', () => {
        void this.answer({ action: 'dismiss' });
      }),
      this.el('span', 'grow'),
      this.button('Never for this site', 'link', () => {
        void this.answer({ action: 'never' });
      }),
    );
    card.append(actions, status);
  }

  private async answer(answer: SaveAnswer, status?: HTMLElement): Promise<void> {
    try {
      const result = await this.callbacks.onAnswer(answer);
      if ('prompt' in result) {
        if (this.card) this.show(result.prompt);
        return;
      }
      const { message } = result;
      if (!message || !this.card) {
        this.close();
        return;
      }
      this.card.replaceChildren(
        this.el('div', 'brand', 'Vibepass'),
        this.el('div', 'title', message),
      );
      this.timer = setTimeout(() => {
        this.close();
      }, CONFIRM_MS);
    } catch (error) {
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not save';
      else this.close();
    }
  }
}
