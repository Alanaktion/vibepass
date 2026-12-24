import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { App } from '../src/popup/App';
import {
  NO_PIN,
  type Envelope,
  type Message,
  type MessageType,
  type VaultStatus,
} from '../src/shared/messages';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import {
  CipherType,
  FieldType,
  type AttachmentSummary,
  type CipherDetail,
  type SearchHit,
} from '../src/vault/types';

const base: VaultStatus = {
  state: 'unlocked',
  serverUrl: 'https://vault.example.com',
  email: 'me@example.com',
  lastSync: '2026-11-25T00:00:00.000Z',
  itemCount: 2,
  syncError: null,
  version: 1,
  pin: NO_PIN,
  biometric: false,
  biometricReady: false,
  liveSync: false,
};

const hit = (id: string, name: string, siteMatch: boolean): SearchHit => ({
  id,
  type: CipherType.Login,
  name,
  subtitle: `${id}@example.com`,
  uris: [{ uri: siteMatch ? 'https://login.example.com' : 'https://other.test', match: null }],
  favorite: false,
  folderId: null,
  organizationId: null,
  collectionIds: [],
  hasTotp: false,
  reprompt: false,
  siteMatch,
});

const detail: CipherDetail = {
  id: 'a',
  type: CipherType.Login,
  name: 'Example Login',
  favorite: false,
  folder: 'Work',
  organization: null,
  organizationId: null,
  collections: [],
  collectionIds: [],
  uris: [{ uri: 'https://login.example.com', match: null }],
  sections: [
    {
      title: null,
      fields: [
        { id: 'login.username', label: 'Username', kind: 'text', value: 'alice', canReveal: true },
        {
          id: 'login.password',
          label: 'Password',
          kind: 'concealed',
          value: null,
          canReveal: true,
        },
      ],
    },
  ],
  notes: 'hello notes',
  attachments: [],
  hasTotp: false,
  reprompt: false,
  folderId: null,
  canEdit: true,
  deletedDate: null,
  revisionDate: '2026-11-25T00:00:00.000Z',
  signInWith: [],
  providerOnly: false,
};

type Responder = (payload: unknown) => Envelope<unknown>;

function backend(status: VaultStatus, overrides: Partial<Record<MessageType, Responder>> = {}) {
  const calls: Message[] = [];
  const defaults: Partial<Record<MessageType, Responder>> = {
    'vault:status': () => ({ ok: true, data: status }),
    'settings:get': () => ({ ok: true, data: DEFAULT_SETTINGS }),
    'vault:search': () => ({
      ok: true,
      data: [hit('a', 'Example Login', true), hit('b', 'Other', false)],
    }),
    'vault:item': () => ({ ok: true, data: detail }),
    'vault:reveal': () => ({ ok: true, data: 'hunter2' }),
    'autofill:fill': () => ({
      ok: true,
      data: { filled: ['username', 'password'], copiedTotp: false },
    }),
    'clipboard:copied': () => ({ ok: true, data: undefined }),
  };
  vi.mocked(browser.runtime.sendMessage).mockImplementation(((message: Message) => {
    calls.push(message);
    const responder = overrides[message.type] ?? defaults[message.type];
    return Promise.resolve(
      responder ? responder(message.payload) : { ok: false, error: 'unmocked' },
    );
  }) as never);
  return calls;
}

describe('popup', () => {
  beforeEach(() => {
    vi.mocked(browser.runtime.sendMessage).mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.resolve()) },
    });
    window.close = vi.fn();
    void browser.storage.session.remove('setupDraft');
    vi.mocked(browser.permissions.request).mockClear();
    vi.mocked(browser.permissions.contains).mockImplementation(() => Promise.resolve(false));
  });

  it('shows setup when logged out', async () => {
    backend({ ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 });
    render(<App />);
    expect(await screen.findByLabelText('Server URL')).toBeTruthy();
  });

  it('asks for server access before the email and master password', async () => {
    backend({ ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 });
    render(<App />);
    fireEvent.input(await screen.findByLabelText('Server URL'), {
      target: { value: 'https://vault.example.com/' },
    });
    expect(screen.queryByLabelText('Master password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Master password')).toBeTruthy();
    expect(browser.permissions.request).toHaveBeenCalledWith({
      origins: ['https://vault.example.com/*'],
    });
    expect(screen.getByText('https://vault.example.com')).toBeTruthy();
  });

  it('warns about a server address that isn’t https, but not loopback', async () => {
    backend({ ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 });
    render(<App />);
    const input = await screen.findByLabelText('Server URL');
    fireEvent.input(input, { target: { value: 'http://vault.example.com' } });
    expect(await screen.findByText(/plain http/)).toBeTruthy();
    fireEvent.input(input, { target: { value: 'http://localhost:8080' } });
    expect(screen.queryByText(/plain http/)).toBeNull();
    fireEvent.input(input, { target: { value: 'https://vault.example.com' } });
    expect(screen.queryByText(/plain http/)).toBeNull();
  });

  it('stays on the server step when access is refused', async () => {
    backend({ ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 });
    vi.mocked(browser.permissions.request).mockResolvedValueOnce(false);
    render(<App />);
    fireEvent.input(await screen.findByLabelText('Server URL'), {
      target: { value: 'https://vault.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByLabelText('Server URL')).toBeTruthy();
  });

  it('reopens on the credentials step after the permission prompt closed the popup', async () => {
    backend({ ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 });
    await browser.storage.session.set({
      setupDraft: { serverUrl: 'https://vault.example.com', email: 'me@example.com' },
    });
    vi.mocked(browser.permissions.contains).mockResolvedValue(true);
    render(<App />);
    expect(await screen.findByLabelText('Master password')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Email').value).toBe('me@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Change server' }));
    expect((await screen.findByLabelText<HTMLInputElement>('Server URL')).value).toBe(
      'https://vault.example.com',
    );
  });

  it('shows the lock screen when locked', async () => {
    backend({ ...base, state: 'locked', itemCount: 0 });
    render(<App />);
    expect(await screen.findByLabelText('Master password')).toBeTruthy();
    expect(screen.getByText('me@example.com')).toBeTruthy();
  });

  it('lists site matches first and fills the selected item on Enter', async () => {
    const calls = backend(base);
    render(<App />);
    expect(await screen.findByText('Suggested for login.example.com')).toBeTruthy();
    expect(within(screen.getByRole('listbox')).getByText('All items')).toBeTruthy();
    expect((await screen.findByRole('button', { name: 'Fill' })).textContent).toBe('Fill');
    const search = screen.getByLabelText('Search vault');
    await waitFor(() => {
      expect(
        calls.some((c) => c.type === 'vault:search' && (c.payload as { url?: string }).url),
      ).toBe(true);
    });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => {
      expect(calls.find((c) => c.type === 'autofill:fill')?.payload).toMatchObject({
        tabId: 7,
        id: 'a',
      });
    });
    await waitFor(() => {
      expect(window.close).toHaveBeenCalled();
    });
  });

  it('suggests cards for a payment form, and fills one on Enter', async () => {
    const card: SearchHit = {
      ...hit('c', 'Travel card', false),
      type: CipherType.Card,
      subtitle: 'Visa •••• 1111',
      uris: [],
      siteMatch: false,
      formMatch: true,
    };
    const calls = backend(base, {
      'autofill:inspect': () => ({
        ok: true,
        data: { username: false, password: false, totp: false, card: true, identity: false },
      }),
      'vault:search': (payload) => ({
        ok: true,
        data: (payload as { formTypes?: number[] }).formTypes?.includes(CipherType.Card)
          ? [card, hit('b', 'Other', false)]
          : [hit('b', 'Other', false)],
      }),
    });
    render(<App />);
    expect(await screen.findByText('Suggested for this form')).toBeTruthy();
    expect(within(screen.getByRole('listbox')).getByText('All items')).toBeTruthy();
    fireEvent.keyDown(screen.getByLabelText('Search vault'), { key: 'Enter' });
    await waitFor(() => {
      expect(calls.find((c) => c.type === 'autofill:fill')?.payload).toMatchObject({ id: 'c' });
    });
  });

  it('moves the selection with the arrow keys and copies the password with a chord', async () => {
    const calls = backend(base);
    render(<App />);
    await screen.findByText('Other');
    const search = screen.getByLabelText('Search vault');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(
        screen.getByText('Other').closest('[role=option]')?.getAttribute('aria-selected'),
      ).toBe('true');
    });
    fireEvent.keyDown(search, {
      key: 'c',
      code: 'KeyC',
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
    });
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hunter2');
    });
    expect(calls.find((c) => c.type === 'vault:reveal')?.payload).toMatchObject({ id: 'b' });
    await waitFor(() => {
      expect(calls.some((c) => c.type === 'clipboard:copied')).toBe(true);
    });
    expect(await screen.findByText(/Password copied · clears in 30s/)).toBeTruthy();
  });

  it('filters by category and sorts by date, and remembers both after reopening', async () => {
    const dated = (id: string, name: string, revisionDate: string): SearchHit => ({
      ...hit(id, name, false),
      revisionDate,
    });
    const calls = backend(base, {
      'vault:search': (payload) => ({
        ok: true,
        data:
          (payload as { sort?: { by: string } }).sort?.by === 'modified'
            ? [
                dated('n', 'Newer', '2026-11-20T12:00:00Z'),
                dated('m', 'Also November', '2026-11-02T12:00:00Z'),
                dated('o', 'Older', '2026-10-15T12:00:00Z'),
              ]
            : [hit('b', 'Other', false)],
      }),
    });
    const view = render(<App />);
    await screen.findByText('Other');

    fireEvent.click(screen.getByRole('button', { name: 'Show: All items' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Cards' }));
    await waitFor(() => {
      expect(calls.at(-1)?.payload).toMatchObject({ type: CipherType.Card });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sort: Title, A to Z' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Date modified' }));
    expect(await screen.findByText('Newer')).toBeTruthy();
    expect(calls.at(-1)?.payload).toMatchObject({
      type: CipherType.Card,
      sort: { by: 'modified', descending: true },
    });
    const month = (iso: string) =>
      new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(
        Date.parse(iso),
      );
    expect(screen.getAllByRole('presentation').map((li) => li.textContent)).toEqual([
      month('2026-11-20T12:00:00Z'),
      month('2026-10-15T12:00:00Z'),
    ]);

    // Reopening the popup keeps the filter and sort.
    view.unmount();
    render(<App />);
    expect(
      await screen.findByRole('button', { name: 'Sort: Date modified, Newest first' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show: Cards' })).toBeTruthy();
    await browser.storage.local.remove('listView');
  });

  it('clears the search with its clear button', async () => {
    backend(base);
    render(<App />);
    await screen.findByText('Other');
    const search = screen.getByLabelText<HTMLInputElement>('Search vault');
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    fireEvent.input(search, { target: { value: 'oth' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }));
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });

  it('opens an item with secrets masked until revealed', async () => {
    backend(base);
    render(<App />);
    fireEvent.click(await screen.findByText('Example Login'));
    expect(await screen.findByText('alice')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Fill' }).textContent).toBe('Fill');
    expect(screen.getByText('hello notes')).toBeTruthy();
    expect(screen.queryByText('hunter2')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal Password' }));
    expect(await screen.findByText('hunter2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide Password' }));
    expect(screen.queryByText('hunter2')).toBeNull();
  });

  it('copies the masked value directly while keeping it concealed', async () => {
    const calls = backend(base);
    render(<App />);
    fireEvent.click(await screen.findByText('Example Login'));
    const masked = await screen.findByRole('button', { name: 'Copy Password (masked)' });
    expect(calls.some((c) => c.type === 'vault:reveal')).toBe(false);
    fireEvent.click(masked);
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hunter2');
      expect(calls.some((c) => c.type === 'clipboard:copied')).toBe(true);
    });
    expect(calls.find((c) => c.type === 'vault:reveal')?.payload).toEqual({
      id: 'a',
      fieldId: 'login.password',
    });
    expect(screen.queryByText('hunter2')).toBeNull();
    expect((await screen.findByRole('status')).textContent).toBe('Password copied · clears in 30s');
  });

  it('keeps organization-restricted masked values unavailable to copy', async () => {
    const calls = backend(base, {
      'vault:item': () => ({
        ok: true,
        data: {
          ...detail,
          sections: [
            {
              title: null,
              fields: [
                {
                  id: 'login.password',
                  label: 'Password',
                  kind: 'concealed',
                  value: null,
                  canReveal: false,
                },
              ],
            },
          ],
        },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByText('Example Login'));
    await screen.findByText('Hidden by your organization');
    fireEvent.click(screen.getByText('••••••••••'));
    expect(screen.queryByRole('button', { name: /^(Copy|Reveal) Password/ })).toBeNull();
    expect(calls.some((c) => c.type === 'vault:reveal')).toBe(false);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('asks for the master password on re-prompt items', async () => {
    let attempts = 0;
    const calls = backend(base, {
      'vault:reveal': (payload) => {
        attempts++;
        return (payload as { masterPassword?: string }).masterPassword === 'pw'
          ? { ok: true, data: 'hunter2' }
          : { ok: false, error: 'Enter your master password', code: 'reprompt-required' };
      },
    });
    render(<App />);
    fireEvent.click(await screen.findByText('Example Login'));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Password (masked)' }));
    const input = await screen.findByLabelText('Master password');
    fireEvent.input(input, { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('Continue'));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hunter2');
    });
    expect(screen.queryByText('hunter2')).toBeNull();
    expect(attempts).toBe(2);
    expect(calls.filter((c) => c.type === 'vault:reveal')).toHaveLength(2);
  });

  it('unlocks with the PIN, and offers the master password instead', async () => {
    const pin = { ...NO_PIN, set: true, unlock: true };
    const calls = backend(
      { ...base, state: 'locked', itemCount: 0, pin },
      {
        'vault:unlock-pin': (payload) =>
          (payload as { pin: string }).pin === '2468'
            ? { ok: true, data: { ...base, pin } }
            : { ok: false, error: 'Incorrect PIN. 4 tries left.' },
      },
    );
    render(<App />);
    const input = await screen.findByLabelText('PIN');
    fireEvent.input(input, { target: { value: '0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText('Incorrect PIN. 4 tries left.')).toBeTruthy();
    fireEvent.click(screen.getByText('Use master password instead'));
    expect(await screen.findByLabelText('Master password')).toBeTruthy();
    fireEvent.click(screen.getByText('Use PIN instead'));
    fireEvent.input(await screen.findByLabelText('PIN'), { target: { value: '2468' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText('Example Login')).toBeTruthy();
    expect(calls.filter((c) => c.type === 'vault:unlock-pin')).toHaveLength(2);
  });

  it('accepts the PIN on re-prompt items when turned on, showing a wrong PIN', async () => {
    const calls = backend(
      {
        ...base,
        pin: { ...NO_PIN, set: true, unlock: true, reprompt: true, repromptSetting: true },
      },
      {
        'vault:reveal': (payload) => {
          const { pin } = payload as { pin?: string };
          if (pin === '2468') return { ok: true, data: 'hunter2' };
          if (pin) return { ok: false, error: 'Incorrect PIN. 4 tries left.' };
          return { ok: false, error: 'Enter your master password', code: 'reprompt-required' };
        },
      },
    );
    render(<App />);
    fireEvent.click(await screen.findByText('Example Login'));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Password (masked)' }));
    fireEvent.input(await screen.findByLabelText('PIN'), { target: { value: '1111' } });
    fireEvent.click(screen.getByText('Continue'));
    expect(await screen.findByText('Incorrect PIN. 4 tries left.')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('PIN'), { target: { value: '2468' } });
    fireEvent.click(screen.getByText('Continue'));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hunter2');
    });
    expect(calls.filter((c) => c.type === 'vault:reveal')).toHaveLength(3);
  });

  it('asks for the master password, never the PIN, for a setting that weakens it', async () => {
    const pin = { ...NO_PIN, set: true, unlock: true, reprompt: true, repromptSetting: true };
    const calls = backend(
      { ...base, pin },
      {
        'settings:set': (payload) =>
          (payload as { masterPassword?: string }).masterPassword === 'right'
            ? { ok: true, data: { ...DEFAULT_SETTINGS, skipPasskeyVerification: true } }
            : { ok: false, error: 'Enter it', code: 'reprompt-required' },
      },
    );
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Autofill' }));
    const toggle = () =>
      screen.getByRole<HTMLInputElement>('switch', { name: 'Skip identity verification' });
    fireEvent.click(toggle());
    const dialog = await screen.findByRole('dialog', { name: 'Master password required' });
    expect(within(dialog).queryByText(/PIN/)).toBeNull();
    // Cancelling leaves the switch off.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(toggle().checked).toBe(false);

    fireEvent.click(toggle());
    fireEvent.input(await screen.findByLabelText('Master password'), {
      target: { value: 'right' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => {
      expect(toggle().checked).toBe(true);
    });
    expect(calls.at(-1)?.payload).toEqual({
      skipPasskeyVerification: true,
      masterPassword: 'right',
    });
  });

  it('asks before filling an item not saved for the page', async () => {
    let forced = false;
    backend(base, {
      'autofill:fill': (payload) => {
        if (
          (payload as { confirmedOrigin?: string }).confirmedOrigin === 'https://login.example.com'
        ) {
          forced = true;
          return { ok: true, data: { filled: ['password'], copiedTotp: false } };
        }
        return {
          ok: false,
          error: '“Other” isn’t saved for login.example.com',
          code: 'fill-mismatch',
          details: { origin: 'https://login.example.com' },
        };
      },
    });
    render(<App />);
    await screen.findByText('Other');
    fireEvent.keyDown(screen.getByLabelText('Search vault'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByLabelText('Search vault'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('Fill anyway'));
    await waitFor(() => {
      expect(forced).toBe(true);
    });
  });

  it('switches to the lock screen when the worker locks', async () => {
    backend(base);
    render(<App />);
    await screen.findByLabelText('Search vault');
    const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0] as (
      m: unknown,
    ) => void;
    listener({ source: 'vibepass', type: 'event:status', payload: { ...base, state: 'locked' } });
    expect(await screen.findByRole('heading', { name: 'Unlock' })).toBeTruthy();
  });

  it('asks for a two-step code after the password', async () => {
    const calls = backend(
      { ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 },
      {
        'vault:login': () => ({
          ok: false,
          error: 'Enter your two-step login code',
          code: 'two-factor-required',
          details: { providers: [0], emailHint: null },
        }),
        'vault:login-continue': () => ({ ok: true, data: base }),
      },
    );
    render(<App />);
    fireEvent.input(await screen.findByLabelText('Server URL'), {
      target: { value: 'https://vault.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.input(await screen.findByLabelText('Email'), { target: { value: 'me@example.com' } });
    fireEvent.input(screen.getByLabelText('Master password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByText('Log in'));
    expect(await screen.findByText('Two-step login')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByText('Continue'));
    await waitFor(() => {
      expect(calls.filter((c) => c.type === 'vault:login-continue').at(-1)?.payload).toEqual({
        challenge: { twoFactor: { provider: 0, token: '123456', remember: true } },
      });
    });
    // The password goes to the worker once; the second step never sends it again.
    expect(JSON.stringify(calls.filter((c) => c.type === 'vault:login-continue'))).not.toContain(
      'pw',
    );
    expect(await screen.findByLabelText('Search vault')).toBeTruthy();
    expect(screen.getByText('Your vault is ready')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByText('Your vault is ready')).toBeNull();
  });

  it('picks up a waiting security key login when reopened, and opens the key page', async () => {
    const calls = backend(
      { ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 },
      {
        'vault:pending-login': () => ({
          ok: true,
          data: {
            step: 'two-factor',
            serverUrl: 'https://vault.example.com',
            email: 'me@example.com',
            details: { providers: [0, 7], emailHint: null },
            fingerprint: null,
            flowProvider: null,
            error: null,
          },
        }),
        'vault:two-factor-tab': () => ({ ok: true, data: undefined }),
      },
    );
    render(<App />);
    // WebAuthn ranks above the authenticator app, as in Bitwarden.
    fireEvent.click(await screen.findByRole('button', { name: 'Use security key' }));
    await waitFor(() => {
      expect(calls.find((c) => c.type === 'vault:two-factor-tab')?.payload).toEqual({
        provider: 7,
        remember: true,
      });
    });
    expect(await screen.findByText(/Finish in the tab/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use authenticator app' }));
    expect(await screen.findByLabelText('Code')).toBeTruthy();
  });

  it('logs in with another device after it approves', async () => {
    vi.mocked(browser.permissions.contains).mockImplementation(() => Promise.resolve(true));
    await browser.storage.session.set({
      setupDraft: { serverUrl: 'https://vault.example.com', email: 'me@example.com' },
    });
    let approved = false;
    const calls = backend(
      { ...base, state: 'logged-out', serverUrl: null, email: null, itemCount: 0 },
      {
        'vault:known-device': () => ({ ok: true, data: true }),
        'vault:device-login': () => ({ ok: true, data: 'alpha-bravo-charlie-delta-echo' }),
        'vault:device-login-check': () => ({ ok: true, data: approved ? base : null }),
      },
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Log in with another device' }));
      expect(await screen.findByText('alpha-bravo-charlie-delta-echo')).toBeTruthy();
      expect(calls.find((c) => c.type === 'vault:device-login')?.payload).toEqual({
        serverUrl: 'https://vault.example.com',
        email: 'me@example.com',
      });
      await vi.advanceTimersByTimeAsync(3100);
      expect(screen.getByText('Waiting for approval…')).toBeTruthy();
      approved = true;
      await vi.advanceTimersByTimeAsync(3100);
      expect(await screen.findByLabelText('Search vault')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('editing', () => {
    const editing = { ...DEFAULT_SETTINGS, allowEdits: true };
    const editable = {
      id: 'a',
      revisionDate: '2026-11-25T00:00:00.000Z',
      organization: null,
      owner: { organizationId: null, collectionIds: [] as string[] },
      attachments: [] as AttachmentSummary[],
      draft: {
        type: CipherType.Login,
        name: 'Example Login',
        notes: 'hello notes',
        favorite: false,
        folderId: null,
        reprompt: false,
        login: {
          username: 'alice',
          password: 'hunter2',
          totp: '',
          uris: [{ uri: 'https://login.example.com', match: null }],
        },
        card: null,
        identity: null,
        sshKey: null,
        fields: [],
      },
    };
    const writeBackend = (overrides: Partial<Record<MessageType, Responder>> = {}) =>
      backend(base, {
        'settings:get': () => ({ ok: true, data: editing }),
        'vault:edit': () => ({ ok: true, data: structuredClone(editable) }),
        'vault:folders': () => ({ ok: true, data: [{ id: 'f1', name: 'Work' }] }),
        'vault:save': () => ({ ok: true, data: { id: 'a' } }),
        ...overrides,
      });

    it('deletes an attachment after a confirmation, and saves against the new revision', async () => {
      const calls = writeBackend({
        'vault:edit': () => ({
          ok: true,
          data: {
            ...structuredClone(editable),
            attachments: [{ id: 'f1', fileName: 'tax.pdf', sizeName: '2 KB' }],
          },
        }),
        'vault:delete-attachment': () => ({
          ok: true,
          data: { attachments: [], revisionDate: 'after-delete' },
        }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete tax.pdf' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(calls.some((c) => c.type === 'vault:delete-attachment')).toBe(false);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete file' }));
      await waitFor(() => {
        expect(screen.queryByText('tax.pdf')).toBeNull();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          revisionDate: 'after-delete',
        });
      });
    });

    it('adds files in the full view, since the file picker closes the popup', async () => {
      const calls = writeBackend({ 'ui:open-full': () => ({ ok: true, data: undefined }) });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add file' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'ui:open-full')?.payload).toEqual({
          target: { kind: 'edit', id: 'a' },
        });
      });
    });

    it('hides editing while it is turned off', async () => {
      backend(base);
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      await screen.findByText('alice');
      expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'New item' })).toBeNull();
    });

    it('edits an item and saves it with the revision it started from', async () => {
      const calls = writeBackend();
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      const name = await screen.findByLabelText('Name');
      fireEvent.input(name, { target: { value: 'Renamed' } });
      fireEvent.keyDown(document, { key: 's', ctrlKey: true, metaKey: true });
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: 'a',
          revisionDate: editable.revisionDate,
          draft: { name: 'Renamed', login: { password: 'hunter2' } },
        });
      });
      expect(await screen.findByText('Saved')).toBeTruthy();
      // Back on the item view.
      expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy();
    });

    it('asks before saving over a change from another device', async () => {
      const calls = writeBackend({
        'vault:save': (payload) =>
          (payload as { overwrite?: boolean }).overwrite
            ? { ok: true, data: { id: 'a' } }
            : { ok: false, error: 'Changed elsewhere', code: 'conflict' },
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await screen.findByLabelText('Name');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      fireEvent.click(await screen.findByText('Save mine'));
      await waitFor(() => {
        expect(calls.filter((c) => c.type === 'vault:save').at(-1)?.payload).toMatchObject({
          overwrite: true,
        });
      });
    });

    it('adds a Sign in with provider linked to a provider login', async () => {
      const calls = writeBackend({
        'vault:search': (payload) =>
          (payload as { url?: string }).url === 'https://github.com/'
            ? {
                ok: true,
                data: [
                  { ...hit('gh1', 'GitHub', true), subtitle: 'octo' },
                  hit('x', 'Unrelated', false),
                ],
              }
            : { ok: true, data: [hit('a', 'Example Login', true)] },
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add sign-in provider' }));
      expect(screen.getByLabelText<HTMLSelectElement>('Sign-in provider 1').value).toBe('github');
      const account = screen.getByLabelText<HTMLSelectElement>('Sign-in provider 1 account');
      await screen.findByText('octo (GitHub)');
      expect(screen.queryByText('Unrelated')).toBeNull();
      fireEvent.change(account, { target: { value: 'gh1' } });
      // Not listed again as an ordinary custom field.
      expect(screen.queryByLabelText('Field 1 name')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          draft: {
            fields: [{ name: 'Sign in with', value: 'github:gh1', type: FieldType.Text }],
          },
        });
      });
    });

    it('shows Sign in with providers and signs in with one', async () => {
      const calls = backend(base, {
        'vault:item': () => ({
          ok: true,
          data: {
            ...detail,
            sections: [],
            providerOnly: true,
            signInWith: [
              {
                provider: 'github',
                name: 'GitHub',
                linked: { id: 'gh1', name: 'GitHub', subtitle: 'octo' },
                linkMissing: false,
                canSignIn: true,
              },
              {
                provider: 'google',
                name: 'Google',
                linked: null,
                linkMissing: true,
                canSignIn: true,
              },
            ],
          },
        }),
        'autofill:sign-in': () => ({ ok: true, data: { opened: false, provider: 'google' } }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      expect(await screen.findByText('octo')).toBeTruthy();
      expect(screen.getByText('Linked login not found · any Google account')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'autofill:sign-in')?.payload).toMatchObject({
          id: 'a',
          provider: 'google',
        });
      });
    });

    const targets = [
      {
        id: 'org1',
        name: 'Acme',
        collections: [
          { id: 'c-eng', name: 'Engineering', readOnly: false, noRemove: false },
          { id: 'c-ops', name: 'Operations', readOnly: false, noRemove: false },
          { id: 'c-ro', name: 'Finance', readOnly: true, noRemove: false },
        ],
      },
    ];

    it('creates an item in an organization, in the collections picked', async () => {
      const calls = writeBackend({
        'vault:save-targets': () => ({
          ok: true,
          data: { personal: true, targets, preferred: { organizationId: null, collectionIds: [] } },
        }),
        'vault:save': () => ({ ok: true, data: { id: 'new' } }),
      });
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'New item' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Login' }));
      const savedIn = await screen.findByLabelText<HTMLSelectElement>('Saved in');
      await screen.findByRole('option', { name: 'Acme' });
      expect(savedIn.value).toBe('');
      fireEvent.change(savedIn, { target: { value: 'org1' } });
      // Read-only collections can't take new items, so they aren't offered.
      expect(screen.queryByLabelText('Finance')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Pick at least one collection')).toBeTruthy();
      expect(calls.some((c) => c.type === 'vault:save')).toBe(false);
      fireEvent.click(screen.getByLabelText('Operations'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: null,
          owner: { organizationId: 'org1', collectionIds: ['c-ops'] },
        });
      });
    });

    it('asks before moving a personal item into an organization', async () => {
      const calls = writeBackend({
        'vault:save-targets': () => ({
          ok: true,
          data: { personal: true, targets, preferred: { organizationId: null, collectionIds: [] } },
        }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await screen.findByRole('option', { name: 'Acme' });
      fireEvent.change(screen.getByLabelText('Saved in'), { target: { value: 'org1' } });
      fireEvent.click(screen.getByLabelText('Engineering'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/Move this item to Acme\?/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: 'a',
          owner: { organizationId: 'org1', collectionIds: ['c-eng'] },
        });
      });
      expect(await screen.findByText('Moved to Acme')).toBeTruthy();
    });

    it('keeps an organization item in its organization, with its collections editable', async () => {
      const calls = writeBackend({
        'vault:save-targets': () => ({
          ok: true,
          data: { personal: true, targets, preferred: { organizationId: null, collectionIds: [] } },
        }),
        'vault:edit': () => ({
          ok: true,
          data: {
            ...structuredClone(editable),
            organization: 'Acme',
            owner: { organizationId: 'org1', collectionIds: ['c-eng', 'c-ro'] },
          },
        }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await screen.findByRole('option', { name: 'Acme' });
      const savedIn = screen.getByLabelText<HTMLSelectElement>('Saved in');
      expect(savedIn.disabled).toBe(true);
      expect(screen.queryByRole('option', { name: 'My vault' })).toBeNull();
      // A read-only collection the item is already in stays, locked.
      expect(screen.getByLabelText<HTMLInputElement>('Finance').disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Operations'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          owner: { organizationId: 'org1', collectionIds: ['c-eng', 'c-ro', 'c-ops'] },
        });
      });
    });

    const orgDetail = {
      ...detail,
      organization: 'Acme',
      organizationId: 'org1',
      collections: ['Engineering', 'Finance'],
      collectionIds: ['c-eng', 'c-ro'],
    };
    const saveTargets = () => ({
      ok: true as const,
      data: { personal: true, targets, preferred: null },
    });

    it('changes an item’s collections from the item view', async () => {
      const calls = writeBackend({
        'vault:item': () => ({ ok: true, data: orgDetail }),
        'vault:save-targets': saveTargets,
        'vault:set-collections': () => ({ ok: true, data: { visible: true } }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Change collections' }));
      const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
      expect(save.disabled).toBe(true);
      expect(document.activeElement).toBe(screen.getByLabelText('Engineering'));
      expect(screen.getByLabelText<HTMLInputElement>('Finance').disabled).toBe(true);
      // Escape closes the dialog, not the item.
      fireEvent.keyDown(screen.getByLabelText('Engineering'), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      const opener = screen.getByRole('button', { name: 'Change collections' });
      expect(document.activeElement).toBe(opener);
      fireEvent.click(opener);
      // Tab stays in the dialog. Save is off until something changes, so Cancel is last.
      const first = screen.getByLabelText('Engineering');
      fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
      expect(document.activeElement).toBe(first);
      fireEvent.click(screen.getByLabelText('Engineering'));
      fireEvent.click(screen.getByLabelText('Operations'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Collections changed')).toBeTruthy();
      expect(calls.find((c) => c.type === 'vault:set-collections')?.payload).toEqual({
        id: 'a',
        collectionIds: ['c-ro', 'c-ops'],
      });
    });

    it('keeps the collections dialog open on an error, and leaves an item that is gone', async () => {
      let visible = false;
      const calls = writeBackend({
        'vault:item': () => ({ ok: true, data: { ...orgDetail, collectionIds: ['c-eng'] } }),
        'vault:save-targets': saveTargets,
        'vault:set-collections': () =>
          visible ? { ok: true, data: { visible: false } } : { ok: false, error: 'Not allowed' },
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Change collections' }));
      fireEvent.click(screen.getByLabelText('Engineering'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/has to stay in at least one collection/)).toBeTruthy();
      expect(calls.some((c) => c.type === 'vault:set-collections')).toBe(false);
      fireEvent.click(screen.getByLabelText('Operations'));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Not allowed')).toBeTruthy();
      visible = true;
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Moved to collections you can’t see')).toBeTruthy();
      expect(await screen.findByLabelText('Search vault')).toBeTruthy();
    });

    it('keeps the picker’s choices through a sync, on top of what the sync brought', async () => {
      let version = 1;
      let collectionIds = ['c-eng'];
      const calls = writeBackend({
        'vault:status': () => ({ ok: true, data: { ...base, version } }),
        'vault:item': () => ({ ok: true, data: { ...orgDetail, collectionIds } }),
        'vault:save-targets': saveTargets,
        'vault:set-collections': () => ({ ok: true, data: { visible: true } }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Change collections' }));
      fireEvent.click(screen.getByLabelText('Operations'));
      // Someone else added it to Finance meanwhile.
      version = 2;
      collectionIds = ['c-eng', 'c-ro'];
      const loads = () => calls.filter((c) => c.type === 'vault:item').length;
      const before = loads();
      const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0] as (
        message: unknown,
      ) => void;
      listener({
        source: 'vibepass',
        type: 'event:status',
        payload: { ...base, version },
      });
      await waitFor(() => {
        expect(loads()).toBeGreaterThan(before);
      });
      expect((await screen.findByLabelText<HTMLInputElement>('Finance')).checked).toBe(true);
      expect(screen.getByLabelText<HTMLInputElement>('Operations').checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:set-collections')?.payload).toEqual({
          id: 'a',
          collectionIds: ['c-eng', 'c-ro', 'c-ops'],
        });
      });
    });

    it('offers no collections picker on a personal item', async () => {
      writeBackend({ 'vault:save-targets': saveTargets });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      await screen.findByRole('button', { name: 'Move to trash' });
      expect(screen.queryByRole('button', { name: 'Change collections' })).toBeNull();
    });

    it('rejects an invalid one-time password key before saving', async () => {
      const calls = writeBackend();
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.input(await screen.findByLabelText('One-time password key'), {
        target: { value: 'not base32 !!' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/one-time password key isn’t valid/)).toBeTruthy();
      expect(calls.some((c) => c.type === 'vault:save')).toBe(false);
    });

    it('starts a new login for the current site and fills in a generated password', async () => {
      const calls = writeBackend({
        'generator:generate': () => ({ ok: true, data: { password: 'Gen3rated-Pass' } }),
        'vault:save': () => ({ ok: true, data: { id: 'new' } }),
      });
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'New item' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Login' }));
      expect((await screen.findByLabelText<HTMLInputElement>('Name')).value).toBe(
        'login.example.com',
      );
      expect(screen.getByLabelText<HTMLInputElement>('Website 1').value).toBe(
        'https://login.example.com',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Generate a password' }));
      await waitFor(() => {
        expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('Gen3rated-Pass');
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: null,
          draft: { login: { password: 'Gen3rated-Pass' } },
        });
      });
    });

    it('creates a card from the New item menu, with the brand filled in from the number', async () => {
      const calls = writeBackend({ 'vault:save': () => ({ ok: true, data: { id: 'card' } }) });
      render(<App />);
      const button = await screen.findByRole('button', { name: 'New item' });
      fireEvent.click(button);
      const menu = await screen.findByRole('menu');
      // Keyboard: the first choice has focus, and Down moves through the menu.
      expect(document.activeElement?.textContent).toBe('Login');
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
      expect(document.activeElement?.textContent).toBe('Card');
      fireEvent.click(document.activeElement!);
      expect(await screen.findByRole('heading', { name: 'New card' })).toBeTruthy();
      fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Travel card' } });
      fireEvent.input(screen.getByLabelText('Cardholder name'), {
        target: { value: 'Alice Example' },
      });
      fireEvent.input(screen.getByLabelText('Number'), {
        target: { value: '4111 1111 1111 1111' },
      });
      expect(screen.getByLabelText<HTMLSelectElement>('Brand').value).toBe('Visa');
      fireEvent.change(screen.getByLabelText('Expiration month'), { target: { value: '4' } });
      fireEvent.input(screen.getByLabelText('Expiration year'), { target: { value: '30' } });
      fireEvent.input(screen.getByLabelText('Security code'), { target: { value: '123' } });
      expect(screen.getByLabelText<HTMLInputElement>('Security code').type).toBe('password');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: null,
          draft: {
            type: CipherType.Card,
            name: 'Travel card',
            login: null,
            card: {
              cardholderName: 'Alice Example',
              brand: 'Visa',
              number: '4111111111111111',
              expMonth: '4',
              expYear: '2030',
              code: '123',
            },
          },
        });
      });
    });

    describe('SSH keys', () => {
      const NEW_KEY = {
        publicKey: 'ssh-ed25519 AAAANEW',
        keyFingerprint: 'SHA256:new',
        pending: 'handle-1',
      };
      const PASTED =
        '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n';

      async function openNew() {
        render(<App />);
        fireEvent.click(await screen.findByRole('button', { name: 'New item' }));
        fireEvent.click(await screen.findByRole('menuitem', { name: 'SSH key' }));
        fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Server' } });
      }

      it('generates a key, and won’t save without one', async () => {
        const calls = writeBackend({ 'ssh:generate': () => ({ ok: true, data: NEW_KEY }) });
        await openNew();
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByText('Generate or import a key first')).toBeTruthy();
        expect(calls.some((c) => c.type === 'vault:save')).toBe(false);
        fireEvent.change(screen.getByLabelText('Key type'), { target: { value: 'rsa4096' } });
        fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
        expect(await screen.findByText('SHA256:new')).toBeTruthy();
        expect(calls.find((c) => c.type === 'ssh:generate')?.payload).toEqual({
          algorithm: 'rsa4096',
        });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
          expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
            id: null,
            draft: { type: CipherType.SshKey, name: 'Server', sshKey: NEW_KEY },
          });
        });
      });

      it('imports a pasted key, asking for its passphrase when it has one', async () => {
        const calls = writeBackend({
          'ssh:import': (payload) =>
            (payload as { passphrase?: string }).passphrase === 'pass'
              ? { ok: true, data: NEW_KEY }
              : { ok: false, error: 'This key has a passphrase.', code: 'ssh-passphrase' },
        });
        await openNew();
        fireEvent.click(screen.getByRole('button', { name: 'Import a private key' }));
        // Pasting a whole key imports it right away.
        fireEvent.input(screen.getByLabelText('Private key'), { target: { value: PASTED } });
        const passphrase = await screen.findByLabelText<HTMLInputElement>('Passphrase');
        expect(passphrase.type).toBe('password');
        // Saving now would leave the pasted key out.
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByText(/SSH key isn’t ready/)).toBeTruthy();
        fireEvent.input(passphrase, { target: { value: 'pass' } });
        fireEvent.keyDown(passphrase, { key: 'Enter' });
        expect(await screen.findByText('SHA256:new')).toBeTruthy();
        expect(calls.filter((c) => c.type === 'ssh:import').at(-1)?.payload).toEqual({
          privateKey: PASTED,
          passphrase: 'pass',
        });
        expect(screen.queryByLabelText('Private key')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
          expect(calls.some((c) => c.type === 'vault:save')).toBe(true);
        });
      });

      it('replaces a saved key only after asking for it', async () => {
        const saved = { publicKey: 'ssh-rsa OLD', keyFingerprint: 'SHA256:old', pending: null };
        const calls = writeBackend({
          'ssh:generate': () => ({ ok: true, data: NEW_KEY }),
          'vault:edit': () => ({
            ok: true,
            data: {
              ...structuredClone(editable),
              draft: { ...editable.draft, type: CipherType.SshKey, login: null, sshKey: saved },
            },
          }),
        });
        render(<App />);
        fireEvent.click(await screen.findByText('Example Login'));
        fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
        expect(await screen.findByText('SHA256:old')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Replace key' }));
        fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
        expect(await screen.findByText('SHA256:new')).toBeTruthy();
        expect(screen.getByText(/old key can’t be brought back/)).toBeTruthy();
        // And back again, without losing the rest of the edit.
        fireEvent.click(screen.getByRole('button', { name: 'Keep the current key' }));
        expect(await screen.findByText('SHA256:old')).toBeTruthy();
        expect(screen.queryByText(/old key can’t be brought back/)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
          expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
            draft: { sshKey: saved },
          });
        });
      });
    });

    it('refuses a card number with letters in it', async () => {
      const calls = writeBackend();
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'New item' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Card' }));
      fireEvent.input(await screen.findByLabelText('Name'), { target: { value: 'Card' } });
      fireEvent.input(screen.getByLabelText('Number'), { target: { value: '4111 abcd' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/card number should be/)).toBeTruthy();
      expect(calls.some((c) => c.type === 'vault:save')).toBe(false);
    });

    it('edits an identity, keeping documents concealed until shown', async () => {
      const identity = {
        title: 'Dr',
        firstName: 'Alice',
        middleName: '',
        lastName: 'Example',
        address1: '1 Main St',
        address2: '',
        address3: '',
        city: 'Springfield',
        state: 'OR',
        postalCode: '97477',
        country: 'US',
        company: '',
        email: 'alice@example.com',
        phone: '',
        ssn: '123-45-6789',
        username: '',
        passportNumber: '',
        licenseNumber: '',
      };
      const calls = writeBackend({
        'vault:edit': () => ({
          ok: true,
          data: {
            ...structuredClone(editable),
            draft: {
              ...structuredClone(editable.draft),
              type: CipherType.Identity,
              name: 'Me',
              login: null,
              identity,
            },
          },
        }),
      });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      const ssn = await screen.findByLabelText<HTMLInputElement>('Social Security number');
      expect(ssn.type).toBe('password');
      fireEvent.click(screen.getByRole('button', { name: 'Show social security number' }));
      expect(screen.getByLabelText<HTMLInputElement>('Social Security number').type).toBe('text');
      expect(screen.getByLabelText<HTMLSelectElement>('Title').value).toBe('Dr');
      fireEvent.input(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:save')?.payload).toMatchObject({
          id: 'a',
          draft: { identity: { ...identity, phone: '555-0100' } },
        });
      });
    });

    it('moves an item to the trash after confirming', async () => {
      const calls = writeBackend({ 'vault:trash-item': () => ({ ok: true, data: undefined }) });
      render(<App />);
      fireEvent.click(await screen.findByText('Example Login'));
      fireEvent.click(await screen.findByRole('button', { name: /Move to trash/ }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByText('Move to trash'));
      await waitFor(() => {
        expect(calls.find((c) => c.type === 'vault:trash-item')?.payload).toEqual({ id: 'a' });
      });
      expect(await screen.findByLabelText('Search vault')).toBeTruthy();
    });
  });
});
