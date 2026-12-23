import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import type { App as AppType } from '../src/popup/App';
import {
  NO_PIN,
  type Envelope,
  type Message,
  type MessageType,
  type VaultStatus,
} from '../src/shared/messages';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import { CipherType, type CipherDetail, type SearchHit } from '../src/vault/types';

const status: VaultStatus = {
  state: 'unlocked',
  serverUrl: 'https://vault.example.com',
  email: 'me@example.com',
  lastSync: '2026-11-25T00:00:00.000Z',
  itemCount: 3,
  syncError: null,
  version: 1,
  pin: NO_PIN,
  biometric: false,
  biometricReady: false,
  liveSync: false,
};

const hit = (id: string, name: string, extra: Partial<SearchHit> = {}): SearchHit => ({
  id,
  type: CipherType.Login,
  name,
  subtitle: `${id}@example.com`,
  uris: [{ uri: 'https://example.com', match: null }],
  favorite: false,
  folderId: null,
  organizationId: null,
  collectionIds: [],
  hasTotp: false,
  reprompt: false,
  siteMatch: false,
  ...extra,
});

const detail = (id: string, name: string): CipherDetail => ({
  id,
  type: CipherType.Login,
  name,
  favorite: false,
  folder: null,
  organization: null,
  organizationId: null,
  collections: [],
  collectionIds: [],
  uris: [{ uri: 'https://example.com', match: null }],
  sections: [],
  notes: null,
  attachments: [],
  hasTotp: false,
  reprompt: false,
  folderId: null,
  canEdit: true,
  deletedDate: null,
  revisionDate: '2026-11-25T00:00:00.000Z',
  signInWith: [],
  providerOnly: false,
});

const ITEMS = [
  hit('a', 'Alpha'),
  hit('b', 'Bravo', { folderId: 'f1', favorite: true }),
  hit('c', 'Charlie'),
  hit('d', 'Delta', { organizationId: 'org1', collectionIds: ['c1'] }),
];

type Responder = (payload: unknown) => Envelope<unknown>;

function backend(overrides: Partial<Record<MessageType, Responder>> = {}) {
  const calls: Message[] = [];
  const defaults: Partial<Record<MessageType, Responder>> = {
    'vault:status': () => ({ ok: true, data: status }),
    'settings:get': () => ({ ok: true, data: { ...DEFAULT_SETTINGS, allowEdits: true } }),
    // Filters like the worker does, so the test sees what the request asked for.
    'vault:search': (p) => {
      const { folderId, scope } = p as { folderId?: string | null; scope?: string };
      return {
        ok: true,
        data: ITEMS.filter(
          (i) =>
            (folderId === undefined || i.folderId === folderId) &&
            (scope === undefined || `org:${i.organizationId ?? ''}` === scope),
        ),
      };
    },
    'vault:item': (p) => {
      const id = (p as { id: string }).id;
      return { ok: true, data: detail(id, ITEMS.find((i) => i.id === id)?.name ?? id) };
    },
    'vault:folders': () => ({ ok: true, data: [{ id: 'f1', name: 'Work' }] }),
    'vault:scopes': () => ({ ok: true, data: { scopes: [] } }),
    'vault:save-targets': () => ({
      ok: true,
      data: { personal: true, targets: [], preferred: null },
    }),
    'vault:edit': (p) => ({
      ok: true,
      data: {
        id: (p as { id: string }).id,
        revisionDate: 'r',
        organization: null,
        owner: { organizationId: null, collectionIds: [] },
        attachments: [],
        draft: {
          type: CipherType.Login,
          name: 'Alpha',
          notes: '',
          favorite: false,
          folderId: null,
          reprompt: false,
          login: { username: '', password: '', totp: '', uris: [] },
          card: null,
          identity: null,
          sshKey: null,
          fields: [],
        },
      },
    }),
    'vault:bulk': (p) => ({
      ok: true,
      data: { done: (p as { ids: string[] }).ids, failed: [] },
    }),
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

let App: typeof AppType;

describe('full view', () => {
  beforeAll(async () => {
    // The surface is read from the page's URL when the module loads.
    history.replaceState(null, '', '/popup/index.html?full=1&view=item&id=a');
    vi.resetModules();
    ({ App } = await import('../src/popup/App'));
  });

  beforeEach(() => {
    vi.mocked(browser.runtime.sendMessage).mockReset();
    vi.mocked(browser.tabs.query).mockClear();
    window.close = vi.fn();
    history.replaceState(null, '', '/popup/index.html?full=1&view=item&id=a');
  });

  it('shows the list and the linked item side by side, with no fill and no site context', async () => {
    const calls = backend();
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    expect(await within(list).findByText('Bravo')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Alpha' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fill' })).toBeNull();
    expect(browser.tabs.query).not.toHaveBeenCalled();
    const search = calls.find((c) => c.type === 'vault:search')!;
    expect(search.payload).not.toHaveProperty('url');
    expect(calls.some((c) => c.type === 'autofill:inspect')).toBe(false);
  });

  it('filters by folder from the sidebar and keeps the URL on the open item', async () => {
    backend();
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await within(list).findByText('Alpha');
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Work' }));
    await waitFor(() => {
      expect(within(list).queryByText('Alpha')).toBeNull();
    });
    expect(within(list).getByText('Bravo')).toBeTruthy();
    fireEvent.click(within(list).getByText('Bravo'));
    expect(await screen.findByRole('heading', { name: 'Bravo' })).toBeTruthy();
    expect(location.search).toBe('?full=1&view=item&id=b');
  });

  it("asks the worker for an organization's items when filtering to it", async () => {
    const calls = backend({
      'vault:scopes': () => ({
        ok: true,
        data: {
          scopes: [
            { id: 'personal', name: 'My vault', enabled: true, isNew: false },
            { id: 'org:org1', name: 'Org', enabled: true, isNew: false },
          ],
        },
      }),
    });
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await within(list).findByText('Alpha');
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Org' }));
    await waitFor(() => {
      expect(within(list).queryByText('Alpha')).toBeNull();
    });
    expect(within(list).getByText('Delta')).toBeTruthy();
    expect(calls.filter((c) => c.type === 'vault:search').at(-1)!.payload).toMatchObject({
      scope: 'org:org1',
    });
  });

  it('bulk favorites the checked items', async () => {
    const calls = backend();
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await within(list).findByText('Alpha');
    fireEvent.click(screen.getByLabelText('Select Alpha'));
    fireEvent.click(screen.getByLabelText('Select Charlie'));
    expect(screen.getByText('2 selected')).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('toolbar', { name: 'Selected items' })).getByRole('button', {
        name: 'Add to favorites',
      }),
    );
    await waitFor(() => {
      expect(calls.some((c) => c.type === 'vault:bulk')).toBe(true);
    });
    expect(calls.find((c) => c.type === 'vault:bulk')!.payload).toEqual({
      action: 'favorite',
      ids: ['a', 'c'],
    });
  });

  it('select all, then trash asks first', async () => {
    const calls = backend();
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await within(list).findByText('Alpha');
    fireEvent.click(screen.getByLabelText('Select all shown items'));
    expect(screen.getByText('4 selected')).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('toolbar', { name: 'Selected items' })).getByRole('button', {
        name: 'Move to trash',
      }),
    );
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Move 4 items to the trash?')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move to trash' }));
    await waitFor(() => {
      expect(calls.find((c) => c.type === 'vault:bulk')?.payload).toEqual({
        action: 'trash',
        ids: ['a', 'b', 'c', 'd'],
      });
    });
  });

  it('asks before leaving an edit with unsaved changes', async () => {
    backend();
    history.replaceState(null, '', '/popup/index.html?full=1&view=edit&id=a');
    render(<App />);
    const name = await screen.findByLabelText('Name');
    fireEvent.input(name, { target: { value: 'Alpha 2' } });
    const list = screen.getByRole('listbox', { name: 'Results' });
    fireEvent.click(within(list).getByText('Bravo'));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Discard your changes?')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(screen.getByLabelText('Name')).toBeTruthy();
    // Closing the tab asks too.
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('uploads a picked file with progress, holds Save meanwhile, and can be stopped', async () => {
    backend();
    const listeners: ((m: unknown) => void)[] = [];
    const port = {
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onDisconnect: { addListener: vi.fn() },
      onMessage: { addListener: (fn: (m: unknown) => void) => listeners.push(fn) },
    };
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const input = await screen.findByLabelText<HTMLInputElement>('File to attach');
    vi.mocked(browser.runtime.connect).mockReturnValue(port as never);
    const pick = () => {
      const file = new File(['hello'], 'notes.txt');
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      fireEvent.change(input);
    };
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    const worker = (message: unknown) => {
      for (const fn of listeners) fn(message);
    };

    pick();
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'add',
        id: 'a',
        fileName: 'notes.txt',
        size: 5,
        revisionDate: 'r',
      }),
    );
    worker({ type: 'pull', offset: 0, length: 5 });
    await waitFor(() => {
      expect(port.postMessage).toHaveBeenCalledWith({ type: 'chunk', base64: btoa('hello') });
    });
    worker({ type: 'progress', phase: 'uploading', loaded: 40, total: 100 });
    expect(await screen.findByText('Uploading… 40%')).toBeTruthy();
    expect(save().disabled).toBe(true);
    worker({
      type: 'done',
      result: {
        ok: true,
        data: {
          attachments: [{ id: 'f', fileName: 'notes.txt', sizeName: '5 B' }],
          revisionDate: 'r2',
        },
      },
    });
    expect(await screen.findByRole('button', { name: 'Delete notes.txt' })).toBeTruthy();
    expect(save().disabled).toBe(false);

    // The server's reason is shown as it is.
    listeners.length = 0;
    pick();
    worker({ type: 'done', result: { ok: false, error: 'You need premium.' } });
    expect((await screen.findByRole('alert')).textContent).toBe('You need premium.');

    port.disconnect.mockClear();
    pick();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(save().disabled).toBe(false);
    });
    expect(port.disconnect).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
