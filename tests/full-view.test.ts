import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from 'webextension-polyfill';
import { FULL_VIEW_GRANT_MS, RepromptGrants, listenForPopups } from '../src/background/reprompt';
import { fullViewQuery, parseFullView } from '../src/shared/full-view';
import { FULL_VIEW_PORT_PREFIX, POPUP_PORT_PREFIX } from '../src/shared/messages';

const EXTENSION_URL = 'chrome-extension://test-extension-id/';
const ID = '0123456789abcdef0123456789abcdef';

describe('full view URL', () => {
  it('round-trips a target', () => {
    for (const target of [
      { kind: 'list' },
      { kind: 'item', id: '3fa85f64-5717-4562-b3fc-2c963f66afa6' },
      { kind: 'edit', id: 'abc' },
      { kind: 'settings' },
      { kind: 'trash' },
      { kind: 'generator' },
    ] as const) {
      expect(parseFullView(fullViewQuery({ target }))).toEqual({ target });
    }
  });

  it('is not a full view without full=1', () => {
    expect(parseFullView('')).toBeNull();
    expect(parseFullView('?verify=abc')).toBeNull();
  });

  it('falls back to the list for unknown or bad targets', () => {
    expect(parseFullView('?full=1&view=item')).toEqual({ target: { kind: 'list' } });
    expect(parseFullView('?full=1&view=item&id=<script>')).toEqual({ target: { kind: 'list' } });
    expect(parseFullView('?full=1&view=admin')).toEqual({ target: { kind: 'list' } });
  });
});

describe('full view re-prompt grants', () => {
  function connect(name: string, sender: Runtime.MessageSender, now: () => number) {
    const grants = new RepromptGrants(now);
    let listener: ((port: Runtime.Port) => void) | undefined;
    listenForPopups(
      { addListener: (fn) => (listener = fn) },
      grants,
      'test-extension-id',
      EXTENSION_URL,
    );
    const port = {
      name,
      sender,
      disconnect: vi.fn(),
      onDisconnect: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
    };
    listener!(port as unknown as Runtime.Port);
    return grants;
  }

  it('ends five minutes after the password in a full view', () => {
    let now = 1_000;
    const grants = connect(
      FULL_VIEW_PORT_PREFIX + ID,
      {
        id: 'test-extension-id',
        url: `${EXTENSION_URL}popup/index.html?full=1`,
        tab: { id: 7 } as never,
      },
      () => now,
    );
    grants.grant(ID);
    expect(grants.has(ID)).toBe(true);
    now += FULL_VIEW_GRANT_MS - 1;
    expect(grants.has(ID)).toBe(true);
    now += 1;
    expect(grants.has(ID)).toBe(false);
    // Entering the password again starts a new window.
    grants.grant(ID);
    expect(grants.has(ID)).toBe(true);
  });

  it('treats a page in a tab as a full view whatever its port is named', () => {
    let now = 0;
    const grants = connect(
      POPUP_PORT_PREFIX + ID,
      { id: 'test-extension-id', url: `${EXTENSION_URL}popup/index.html`, tab: { id: 7 } as never },
      () => now,
    );
    grants.grant(ID);
    now += FULL_VIEW_GRANT_MS;
    expect(grants.has(ID)).toBe(false);
  });

  it('keeps the popup grant until the popup closes', () => {
    let now = 0;
    const grants = connect(
      POPUP_PORT_PREFIX + ID,
      { id: 'test-extension-id', url: `${EXTENSION_URL}popup/index.html` },
      () => now,
    );
    grants.grant(ID);
    now += 24 * 60 * 60_000;
    expect(grants.has(ID)).toBe(true);
  });
});

describe('filling from the full view', () => {
  it('never fills into the extension tab that asked', async () => {
    const { createHandlers } = await import('../src/background/handlers');
    const { createRouter } = await import('../src/background/router');
    const { createSearchIndex } = await import('../src/search');
    const { createMessage } = await import('../src/shared/messages');
    const { VaultState } = await import('../src/vault/state');
    const { createTestService } = await import('./helpers');
    const vault = new VaultState();
    const search = createSearchIndex();
    const { service } = createTestService(vault, search);
    const fill = vi.fn();
    const route = createRouter(
      createHandlers({ vault, search, service, autofill: { fill } as never }),
      'test-extension-id',
      EXTENSION_URL,
    );
    const fullViewTab = {
      id: 'test-extension-id',
      url: `${EXTENSION_URL}popup/index.html?full=1`,
      tab: { id: 9, index: 0, highlighted: false, active: true, pinned: false, incognito: false },
    };
    await expect(
      route(createMessage('autofill:fill', { tabId: 9, id: 'x' }), fullViewTab),
    ).resolves.toMatchObject({ ok: false, error: 'Vibepass can’t fill its own page' });
    expect(fill).not.toHaveBeenCalled();
  });
});
