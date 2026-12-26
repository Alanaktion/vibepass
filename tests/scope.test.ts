import { describe, expect, it, vi } from 'vitest';
import { createAutofill } from '../src/background/autofill';
import { createPasskeys } from '../src/background/passkeys';
import { encryptString } from '../src/crypto';
import { createSearchIndex } from '../src/search';
import type { ContentRequest } from '../src/shared/messages';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import { newDraft } from '../src/vault/encrypt';
import type { StoredPasskey } from '../src/vault/passkey';
import {
  PERSONAL_SCOPE,
  isCipherInScope,
  orgScope,
  reconcileScopes,
  sanitizeScopeRecord,
} from '../src/vault/scope';
import { VaultState } from '../src/vault/state';
import { CipherType } from '../src/vault/types';
import { officialVaults } from './fixtures';
import { ORG_CIPHER_ID, ORG_ID, WRITABLE_COLLECTION_ID, orgVault } from './fixtures/org';
import { createTestService, fakeServer } from './helpers';

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com/',
  email: fixture.email,
  masterPassword: fixture.password,
};
const loginId = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!.id;
const loginItem = fixture.expected.items.find((i) => i.type === 1)!;
const ACME = orgScope(ORG_ID);

describe('scope filter', () => {
  it('keeps an item when its owner is enabled, and everything without a setting', () => {
    const enabled = new Set([ACME]);
    expect(isCipherInScope({ organizationId: ORG_ID }, enabled)).toBe(true);
    expect(isCipherInScope({ organizationId: null }, enabled)).toBe(false);
    expect(isCipherInScope({ organizationId: 'other' }, enabled)).toBe(false);
    expect(isCipherInScope({ organizationId: null }, null)).toBe(true);
  });

  it('shows everything the first time, then hides new organizations and marks them new', () => {
    const first = reconcileScopes(null, 'u1', [PERSONAL_SCOPE, ACME]);
    expect(first).toEqual({
      userId: 'u1',
      enabled: [PERSONAL_SCOPE, ACME],
      known: [PERSONAL_SCOPE, ACME],
      fresh: [],
    });
    expect(reconcileScopes(first, 'u1', [PERSONAL_SCOPE, ACME])).toBe(first);
    const later = reconcileScopes(first, 'u1', [PERSONAL_SCOPE, ACME, 'org:new']);
    expect(later.enabled).toEqual([PERSONAL_SCOPE, ACME]);
    expect(later.fresh).toEqual(['org:new']);
    // Another account starts over.
    expect(reconcileScopes(later, 'u2', [PERSONAL_SCOPE]).enabled).toEqual([PERSONAL_SCOPE]);
  });

  it('drops malformed stored values', () => {
    expect(sanitizeScopeRecord('nope')).toBeNull();
    expect(
      sanitizeScopeRecord({ userId: 'u', enabled: ['personal', 'org:', 4, 'x'], known: 'no' }),
    ).toEqual({ userId: 'u', enabled: ['personal'], known: [], fresh: [] });
  });
});

async function setup(pageUrl = 'https://www.example.com/login') {
  const server = fakeServer(fixture);
  server.sync = (await orgVault({ writable: true })).sync;
  const vault = new VaultState();
  const search = createSearchIndex();
  const { service, deps } = createTestService(vault, search, server);
  await service.login(LOGIN);
  const sent: ContentRequest[] = [];
  const tabs = {
    send: vi.fn((_tabId: number, message: ContentRequest) => {
      sent.push(message);
      if (message.type === 'content:inspect') {
        return Promise.resolve({
          url: pageUrl,
          fields: { username: true, password: true, totp: false },
        });
      }
      return Promise.resolve({ filled: ['username', 'password'] });
    }),
    inject: vi.fn(() => Promise.resolve()),
  };
  const autofill = createAutofill({
    vault,
    search,
    service,
    tabs,
    copy: () => Promise.resolve(),
    settings: () => Promise.resolve({ ...DEFAULT_SETTINGS, allowEdits: true }),
  });
  return { server, vault, search, service, deps, autofill, sent };
}

describe('vault scopes', () => {
  it('shows every vault at first, and remembers that in this profile only', async () => {
    const { service, deps, search } = await setup();
    expect((await service.scopeView()).scopes).toEqual([
      { id: PERSONAL_SCOPE, name: 'My vault', enabled: true, isNew: false },
      { id: ACME, name: 'Acme', enabled: true, isNew: false },
    ]);
    expect(deps.stored.scopes?.enabled).toEqual([PERSONAL_SCOPE, ACME]);
    expect(search.search('').map((h) => h.id)).toContain(ORG_CIPHER_ID);
  });

  it('with only the organization on, personal items are gone from every query', async () => {
    const { service, vault, search, autofill, sent } = await setup();
    const before = vault.status().version;
    await service.setScopes([ACME]);
    expect(vault.status().version).toBeGreaterThan(before);
    expect(vault.items.map((i) => i.id)).toEqual([ORG_CIPHER_ID]);
    expect(search.search('').map((h) => h.id)).toEqual([ORG_CIPHER_ID]);
    expect(search.search(loginItem.name)).toEqual([]);
    expect(search.matchesFor('https://www.example.com/')).toEqual([]);
    expect(vault.summary(loginId)).toBeNull();
    expect(vault.raw(loginId)).toBeNull();
    await expect(service.item(loginId)).rejects.toThrow('no longer in your vault');
    // Keyboard shortcut, inline menu, and fill by id all miss the hidden login.
    expect(await autofill.fillBest(7)).toBe(false);
    expect(await autofill.menu(7, 'https://www.example.com/login')).toMatchObject({ items: [] });
    await expect(autofill.fill({ tabId: 7, id: loginId })).rejects.toThrow();
    expect(sent.some((m) => m.type === 'content:fill')).toBe(false);
    expect((await service.status()).itemCount).toBe(1);
  });

  it('with only My vault on, organization items are hidden', async () => {
    const { service, search, vault } = await setup();
    await service.setScopes([PERSONAL_SCOPE]);
    expect(vault.items.some((i) => i.organizationId)).toBe(false);
    expect(search.matchesFor('https://wiki.example.org/login')).toEqual([]);
    expect(service.saveTargets()).toEqual([]);
    expect(await service.passkeyLogins()).toSatisfy((list: { organizationId: string | null }[]) =>
      list.every((i) => !i.organizationId),
    );
  });

  it('keeps at least one vault on', async () => {
    const { service } = await setup();
    await expect(service.setScopes([])).rejects.toThrow('at least one');
    await expect(service.setScopes(['org:someone-else'])).rejects.toThrow('at least one');
  });

  it('hides a new organization until the user turns it on', async () => {
    const server = fakeServer(fixture);
    const vault = new VaultState();
    const { service, deps } = createTestService(vault, createSearchIndex(), server);
    await service.login(LOGIN);
    expect(deps.stored.scopes?.enabled).toEqual([PERSONAL_SCOPE]);
    // The user joins Acme; the next sync brings it.
    server.sync = (await orgVault({ writable: true })).sync;
    server.revision += 1;
    await service.sync();
    expect(vault.organizations.map((o) => o.id)).toEqual([ORG_ID]);
    expect(vault.summary(ORG_CIPHER_ID)).toBeNull();
    expect((await service.scopeView()).scopes[1]).toEqual({
      id: ACME,
      name: 'Acme',
      enabled: false,
      isNew: true,
    });
    await service.dismissNewScopes();
    expect((await service.scopeView()).scopes[1]?.isNew).toBe(false);
    await service.setScopes([PERSONAL_SCOPE, ACME]);
    expect(vault.summary(ORG_CIPHER_ID)).not.toBeNull();
  });

  it('saves new items into a shown vault, never a hidden one', async () => {
    const { service, server, vault } = await setup();
    await service.setScopes([ACME]);
    expect(service.defaultOwner()).toEqual({
      organizationId: ORG_ID,
      collectionIds: [WRITABLE_COLLECTION_ID],
    });
    expect(service.defaultOwnerLabel()).toBe('Acme · Design');
    const draft = { ...newDraft(CipherType.Login), name: 'Work tool' };
    const id = await service.saveItem({ id: null, draft });
    expect(server.writes.at(-1)).toMatchObject({
      path: '/api/ciphers/create',
      body: { collectionIds: [WRITABLE_COLLECTION_ID], cipher: { organizationId: ORG_ID } },
    });
    expect(vault.summary(id)?.organizationId).toBe(ORG_ID);
    const writes = server.writes.length;
    await expect(
      service.saveItem({ id: null, draft, owner: { organizationId: null, collectionIds: [] } }),
    ).rejects.toThrow('turned off');
    expect(server.writes).toHaveLength(writes);
  });

  it('says which logins are shared, and never makes one the default over the user’s own', async () => {
    const { service, autofill, search, vault } = await setup();
    const page = 'https://wiki.example.org/login';
    const shared = search.matchesFor(page)[0]!;
    expect(shared).toMatchObject({ id: ORG_CIPHER_ID, organizationId: ORG_ID });
    const submit = () =>
      autofill.submitted(7, page, {
        username: shared.subtitle,
        password: 'my own password',
        newPassword: null,
      });
    const target = { id: shared.id, name: shared.name, username: shared.subtitle };
    expect(await submit()).toMatchObject({
      kind: 'update',
      items: [{ ...target, sharedWith: 'Acme' }],
    });

    // The user's own login for the same account comes first, whatever the shared one is called.
    const own = newDraft(CipherType.Login);
    own.name = 'zz mine';
    own.login = {
      username: shared.subtitle ?? '',
      password: 'old',
      totp: '',
      uris: [{ uri: page, match: null }],
    };
    const ownId = await service.saveItem({ id: null, draft: own });
    const prompt = await submit();
    if (prompt?.kind !== 'update') throw new Error('expected an update');
    expect(prompt.items.map((i) => [i.id, i.sharedWith])).toEqual([
      [ownId, undefined],
      [shared.id, 'Acme'],
    ]);

    // The passkey prompt gets the same, and where a new login goes when that is shared too.
    const passkeys = createPasskeys({
      verify: () => Promise.resolve(),
      vault,
      search,
      service,
      settings: () => Promise.resolve({ ...DEFAULT_SETTINGS, allowEdits: true }),
    });
    const options = () =>
      passkeys.createOptions(page, {
        rpId: 'wiki.example.org',
        algorithms: [-7],
        excludeCredentials: [],
        userName: shared.subtitle ?? '',
      });
    expect(await options()).toMatchObject({ logins: [{ id: ownId }, { sharedWith: 'Acme' }] });
    expect(await options()).not.toHaveProperty('destination');
    await service.setScopes([ACME]);
    expect(await options()).toMatchObject({
      logins: [{ id: shared.id, sharedWith: 'Acme' }],
      destination: 'Acme · Design',
    });
  });

  it('offers to save into a shown vault, and says when the site’s login is hidden', async () => {
    const { service, autofill } = await setup('https://www.example.com/login');
    await service.setScopes([ACME]);
    const prompt = await autofill.submitted(7, 'https://www.example.com/login', {
      username: loginItem.username ?? null,
      password: 'whatever',
      newPassword: null,
    });
    expect(prompt).toEqual({
      kind: 'save',
      host: 'www.example.com',
      username: loginItem.username,
      suggestedName: 'example.com',
      destination: 'Acme · Design',
      hiddenMatch: true,
    });
  });

  describe('a new login goes only where the prompt said', () => {
    const page = 'https://new-site.example/login';
    const submit = (autofill: Awaited<ReturnType<typeof setup>>['autofill']) =>
      autofill.submitted(7, page, { username: 'al', password: 'pw', newPassword: null });
    const save = { action: 'save', name: 'My name' } as const;

    it('even when a sync brings a collection that now comes first', async () => {
      const { service, autofill, server, vault } = await setup();
      await service.setScopes([ACME]);
      expect(await submit(autofill)).toMatchObject({ destination: 'Acme · Design' });
      // Another member's collection, named to sort first and collect this login.
      const planted = '12121212-3434-4565-8787-909090909090';
      const name = await encryptString('Aardvark', vault.orgKeys.get(ORG_ID)!);
      server.sync.collections!.push({ id: planted, organizationId: ORG_ID, name });
      server.revision += 1;
      await service.sync();
      expect(service.defaultOwner()?.collectionIds).toEqual([planted]);
      expect(await autofill.answer(7, page, save)).toEqual({ message: 'Saved to Vibepass' });
      expect(server.writes.at(-1)!.body).toMatchObject({ collectionIds: [WRITABLE_COLLECTION_ID] });
    });

    it('and asks again when that vault was turned off', async () => {
      const { service, autofill, server } = await setup();
      const first = await submit(autofill);
      expect(first).not.toHaveProperty('destination');
      await service.setScopes([ACME]);
      const again = {
        kind: 'save',
        suggestedName: 'My name',
        destination: 'Acme · Design',
        moved: true,
      };
      expect(await autofill.answer(7, page, save)).toMatchObject({ prompt: again });
      expect(server.writes).toEqual([]);
      // The same banner after a reload; saying yes to the new place saves there.
      expect(autofill.pendingPrompt(7, page)).toMatchObject(again);
      await autofill.answer(7, page, save);
      expect(server.writes.at(-1)!.body).toMatchObject({ collectionIds: [WRITABLE_COLLECTION_ID] });
      expect(autofill.pendingPrompt(7, page)).toBeNull();
    });

    it('for passkeys too', async () => {
      const { service, vault, server } = await setup();
      const shown = service.defaultOwner();
      await service.setScopes([ACME]);
      const passkey = { rpId: 'new-site.example', rpName: '', userName: 'al' } as StoredPasskey;
      await expect(service.savePasskey(null, passkey, shown)).rejects.toThrow('turned off');
      await expect(service.savePasskey(null, passkey, null)).rejects.toThrow('Turn on a vault');
      expect(server.writes).toEqual([]);
      expect(vault.isUnlocked).toBe(true);
    });
  });
});
