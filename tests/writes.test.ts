import { describe, expect, it, vi } from 'vitest';
import { createSearchIndex } from '../src/search';
import type { CodedError } from '../src/shared/errors';
import { decryptString } from '../src/crypto';
import { newDraft } from '../src/vault/encrypt';
import { VaultState } from '../src/vault/state';
import { CipherType, type SaveTarget } from '../src/vault/types';
import { officialVaults } from './fixtures';
import {
  COLLECTION_ID,
  ORG_CIPHER_ID,
  ORG_ID,
  WRITABLE_COLLECTION_ID,
  orgVault,
} from './fixtures/org';
import { createTestService, fakeServer } from './helpers';

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com/',
  email: fixture.email,
  masterPassword: fixture.password,
};
const loginId = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!.id;

async function setup() {
  const server = fakeServer(fixture);
  const vault = new VaultState();
  const search = createSearchIndex();
  const { service, deps } = createTestService(vault, search, server);
  await service.login(LOGIN);
  return { server, vault, search, service, deps };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as Partial<CodedError>).code ?? (error as Error).message;
  }
  return undefined;
}

describe('vault writes', () => {
  it('refuses every write while editing is turned off', async () => {
    const { service, deps, server } = await setup();
    deps.stored.writes = false;
    const draft = { ...newDraft(CipherType.Login), name: 'Nope' };
    expect(await codeOf(service.saveItem({ id: null, draft }))).toBe('writes-off');
    expect(await codeOf(service.trashItem(loginId))).toBe('writes-off');
    expect(await codeOf(service.createFolder('Nope'))).toBe('writes-off');
    expect(server.writes).toEqual([]);
  });

  it('creates a login and shows it right away, without a full sync', async () => {
    const { service, search, server, vault } = await setup();
    const syncs = server.calls.filter((c) => c === '/api/sync').length;
    const draft = newDraft(CipherType.Login);
    draft.name = 'New site';
    draft.login = {
      username: 'me@new.example',
      password: 'generated-password',
      totp: '',
      uris: [{ uri: 'https://new.example', match: null }],
    };
    const id = await service.saveItem({ id: null, draft });
    expect(server.writes[0]).toMatchObject({ method: 'POST', path: '/api/ciphers' });
    expect(JSON.stringify(server.writes[0]!.body)).not.toContain('generated-password');
    expect(search.search('new site').map((i) => i.id)).toEqual([id]);
    expect(vault.summary(id)?.subtitle).toBe('me@new.example');
    expect(await service.reveal(id, 'login.password')).toBe('generated-password');
    expect(server.calls.filter((c) => c === '/api/sync').length).toBe(syncs);
  });

  it('updates an item from the editor and keeps the cache in step', async () => {
    const { service, deps } = await setup();
    const editable = await service.editable(loginId);
    editable.draft.name = 'Renamed login';
    editable.draft.login!.password = 'changed';
    await service.saveItem({
      id: loginId,
      draft: editable.draft,
      revisionDate: editable.revisionDate,
    });
    const detail = await service.item(loginId);
    expect(detail.name).toBe('Renamed login');
    expect(await service.reveal(loginId, 'login.password')).toBe('changed');
    const cached = deps.stored.cache.get(fixture.sync.profile.id)!;
    expect(cached.ciphers.find((c) => c.id === loginId)!.passwordHistory).toHaveLength(1);
  });

  it('reports a conflict when another device changed the item, and can overwrite', async () => {
    const { service, server } = await setup();
    const editable = await service.editable(loginId);
    // Another client edits the item; the server now has a newer revision.
    server.sync = structuredClone(server.sync);
    server.sync.ciphers.find((c) => c.id === loginId)!.revisionDate = '2026-11-25T11:00:00.000Z';
    editable.draft.name = 'Mine';
    const save = (overwrite: boolean) =>
      service.saveItem({
        id: loginId,
        draft: editable.draft,
        revisionDate: editable.revisionDate,
        overwrite,
      });
    expect(await codeOf(save(false))).toBe('conflict');
    await save(true);
    expect((await service.item(loginId)).name).toBe('Mine');
  });

  it('a sync since the editor opened is a conflict too', async () => {
    const { service } = await setup();
    const editable = await service.editable(loginId);
    expect(
      await codeOf(service.saveItem({ id: loginId, draft: editable.draft, revisionDate: 'stale' })),
    ).toBe('conflict');
  });

  it('favorites and moves an item without re-encrypting it', async () => {
    const { service, server } = await setup();
    const folder = await service.createFolder('Banking');
    await service.organize(loginId, { favorite: true, folderId: folder.id });
    const partial = server.writes.at(-1)!;
    expect(partial).toMatchObject({
      method: 'PUT',
      path: `/api/ciphers/${loginId}/partial`,
      body: { favorite: true, folderId: folder.id },
    });
    const detail = await service.item(loginId);
    expect(detail.favorite).toBe(true);
    expect(detail.folder).toBe('Banking');
  });

  it('folders: create, rename, delete (items stay, without a folder)', async () => {
    const { service, server, vault } = await setup();
    const folder = await service.createFolder('  Travel  ');
    expect(folder.name).toBe('Travel');
    const sent = server.writes[0]!.body!.name as string;
    expect(sent).toMatch(/^2\./);
    expect(await decryptString(sent, vault.key!)).toBe('Travel');
    await service.organize(loginId, { folderId: folder.id });
    await service.renameFolder(folder.id, 'Trips');
    expect(vault.folders.find((f) => f.id === folder.id)?.name).toBe('Trips');
    await service.deleteFolder(folder.id);
    expect(vault.folders.some((f) => f.id === folder.id)).toBe(false);
    expect(vault.summary(loginId)?.folderId).toBeNull();
    expect(await codeOf(service.createFolder('   '))).toBe('Give the folder a name');
  });

  it('trash: move, restore, and delete for good only from the trash', async () => {
    const { service, search, vault } = await setup();
    expect(await codeOf(service.deleteItem(loginId))).toBe('Move the item to the trash first');
    await service.trashItem(loginId);
    expect(vault.summary(loginId)).toBeNull();
    expect(search.search('example').map((i) => i.id)).not.toContain(loginId);
    expect(service.trash().map((i) => i.id)).toEqual([loginId]);
    expect((await service.item(loginId)).deletedDate).not.toBeNull();

    await service.restoreItem(loginId);
    expect(vault.summary(loginId)).not.toBeNull();
    expect(service.trash()).toEqual([]);

    await service.trashItem(loginId);
    await service.deleteItem(loginId);
    expect(vault.raw(loginId)).toBeNull();
    expect(service.trash()).toEqual([]);
  });

  it('generates passwords into an encrypted history, and remembers the options', async () => {
    const { service, deps } = await setup();
    const first = await service.generatePassword();
    expect(first).toHaveLength(20);
    const phrase = await service.generatePassword({
      options: { ...deps.stored.generatorOptions, kind: 'passphrase' },
    });
    expect(phrase.split('-')).toHaveLength(4);
    expect((await service.generatorOptions()).kind).toBe('passphrase');
    // Site rules win over the user's options when the site declares them.
    const ruled = await service.generatePassword({ rules: 'minlength: 30; required: digit;' });
    expect(ruled.length).toBeGreaterThanOrEqual(30);

    const history = await service.generatorHistory();
    expect(history.map((h) => h.password)).toEqual([ruled, phrase, first]);
    expect(deps.stored.history.join()).not.toContain(first);
    await service.logout();
    expect(deps.stored.history).toEqual([]);
  });
});

describe('organization writes', () => {
  async function orgSetup() {
    const server = fakeServer(fixture);
    const { sync, orgKey } = await orgVault({ writable: true });
    server.sync = sync;
    const vault = new VaultState();
    const search = createSearchIndex();
    const { service, deps } = createTestService(vault, search, server);
    await service.login(LOGIN);
    return { server, vault, search, service, deps, orgKey };
  }

  it('offers organizations with collections the user can add to', async () => {
    const { service } = await orgSetup();
    expect(service.saveTargets()).toEqual([
      {
        id: ORG_ID,
        name: 'Acme',
        collections: [
          { id: WRITABLE_COLLECTION_ID, name: 'Design', readOnly: false, noRemove: false },
          { id: COLLECTION_ID, name: 'Engineering', readOnly: true, noRemove: false },
        ],
      },
    ]);
  });

  it('offers nothing when every collection is read-only', async () => {
    const server = fakeServer(fixture);
    server.sync = (await orgVault()).sync;
    const { service } = createTestService(new VaultState(), createSearchIndex(), server);
    await service.login(LOGIN);
    expect(service.saveTargets()).toEqual([]);
  });

  it('creates an item in an organization collection', async () => {
    const { service, server, vault } = await orgSetup();
    const draft = { ...newDraft(CipherType.Login), name: 'Team login' };
    draft.login!.password = 'team-new';
    const id = await service.saveItem({
      id: null,
      draft,
      owner: { organizationId: ORG_ID, collectionIds: [WRITABLE_COLLECTION_ID] },
    });
    const write = server.writes.at(-1)!;
    expect(write).toMatchObject({
      method: 'POST',
      path: '/api/ciphers/create',
      body: { collectionIds: [WRITABLE_COLLECTION_ID], cipher: { organizationId: ORG_ID } },
    });
    expect(JSON.stringify(write.body)).not.toContain('team-new');
    expect(await service.item(id)).toMatchObject({ organization: 'Acme', collections: ['Design'] });
    expect(await service.reveal(id, 'login.password')).toBe('team-new');
    expect(vault.summary(id)?.organizationId).toBe(ORG_ID);
  });

  it('refuses read-only collections, other organizations, and no collection', async () => {
    const { service, server } = await orgSetup();
    const draft = { ...newDraft(CipherType.Login), name: 'Nope' };
    const save = (organizationId: string, collectionIds: string[]) =>
      codeOf(service.saveItem({ id: null, draft, owner: { organizationId, collectionIds } }));
    expect(await save(ORG_ID, [COLLECTION_ID])).toBe('You can’t add items to Engineering');
    expect(await save(ORG_ID, [])).toBe('Pick at least one collection');
    expect(await save('other-org', [WRITABLE_COLLECTION_ID])).toBe(
      'You’re no longer a member of that organization',
    );
    expect(server.writes).toEqual([]);
  });

  it('moves a personal item into an organization, keeping its folder and favorite', async () => {
    const { service, server, deps } = await orgSetup();
    const folder = await service.createFolder('Work');
    await service.organize(loginId, { favorite: true, folderId: folder.id });
    const editable = await service.editable(loginId);
    expect(editable.owner).toEqual({ organizationId: null, collectionIds: [] });
    const password = await service.reveal(loginId, 'login.password');

    await service.saveItem({
      id: loginId,
      draft: editable.draft,
      revisionDate: editable.revisionDate,
      owner: { organizationId: ORG_ID, collectionIds: [WRITABLE_COLLECTION_ID] },
    });
    expect(server.writes.at(-1)).toMatchObject({
      method: 'PUT',
      path: `/api/ciphers/${loginId}/share`,
      body: { collectionIds: [WRITABLE_COLLECTION_ID], cipher: { organizationId: ORG_ID } },
    });
    const detail = await service.item(loginId);
    expect(detail).toMatchObject({
      organization: 'Acme',
      collections: ['Design'],
      folder: 'Work',
      favorite: true,
    });
    expect(await service.reveal(loginId, 'login.password')).toBe(password);
    // The cache holds the organization copy, so it reads back after a restart too.
    const cached = deps.stored.cache.get(fixture.sync.profile.id)!;
    expect(cached.ciphers.find((c) => c.id === loginId)?.organizationId).toBe(ORG_ID);
  });

  it('keeps the organization key for a save when a sync replaces it halfway', async () => {
    const { server, service, vault, orgKey } = await orgSetup();
    const editable = await service.editable(ORG_CIPHER_ID);
    editable.draft.login!.password = 'new team secret';
    const before = vault.orgKeys.get(ORG_ID)!;

    // The website checksum is the first digest of a save, before the password is encrypted.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      server.revision += 1;
      await service.sync();
      return digest(...args);
    });
    await service.saveItem({
      id: ORG_CIPHER_ID,
      draft: editable.draft,
      revisionDate: editable.revisionDate,
    });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    // The sync did replace and zero the key the save started with.
    expect(before.every((byte) => byte === 0)).toBe(true);
    const body = server.writes.at(-1)!.body as { login: { password: string } };
    expect(await decryptString(body.login.password, orgKey)).toBe('new team secret');
  });

  it('changes an organization item’s collections, and never moves it out', async () => {
    const { service, server } = await orgSetup();
    const editable = await service.editable(ORG_CIPHER_ID);
    expect(editable.owner).toEqual({ organizationId: ORG_ID, collectionIds: [COLLECTION_ID] });
    await service.saveItem({
      id: ORG_CIPHER_ID,
      draft: editable.draft,
      revisionDate: editable.revisionDate,
      owner: { organizationId: ORG_ID, collectionIds: [COLLECTION_ID, WRITABLE_COLLECTION_ID] },
    });
    expect(server.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `PUT /api/ciphers/${ORG_CIPHER_ID}`,
      `PUT /api/ciphers/${ORG_CIPHER_ID}/collections_v2`,
    ]);
    expect((await service.item(ORG_CIPHER_ID)).collections).toEqual(['Engineering', 'Design']);

    const again = await service.editable(ORG_CIPHER_ID);
    expect(
      await codeOf(
        service.saveItem({
          id: ORG_CIPHER_ID,
          draft: again.draft,
          revisionDate: again.revisionDate,
          owner: { organizationId: null, collectionIds: [] },
        }),
      ),
    ).toBe('Items can’t be moved out of an organization');
  });
});

describe('changing an item’s collections (issue #5)', () => {
  const v2 = `/api/ciphers/${ORG_CIPHER_ID}/collections_v2`;
  const OTHER = '55555555-4444-4333-8222-111111111111';
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  /** Team Wiki in Design; Engineering is a second collection. Both can change unless told. */
  async function setupCollections(
    engineering: { readOnly?: boolean; hidePasswords?: boolean; manage?: boolean } = {},
    collectionIds = [WRITABLE_COLLECTION_ID],
  ) {
    const server = fakeServer(fixture);
    const { sync } = await orgVault({ writable: true });
    sync.collections = sync.collections!.map((c) =>
      c.id === COLLECTION_ID ? { ...c, readOnly: false, ...engineering } : c,
    );
    sync.ciphers.find((c) => c.id === ORG_CIPHER_ID)!.collectionIds = collectionIds;
    server.sync = sync;
    const vault = new VaultState();
    const { service, deps } = createTestService(vault, createSearchIndex(), server);
    await service.login(LOGIN);
    const cached = () =>
      deps.stored.cache.get(fixture.sync.profile.id)!.ciphers.find((c) => c.id === ORG_CIPHER_ID);
    return { server, vault, service, cached };
  }

  it('adds and removes collections without re-encrypting the item', async () => {
    const { service, server, cached } = await setupCollections();
    const name = cached()!.name;
    expect(
      await service.setCollections(ORG_CIPHER_ID, [WRITABLE_COLLECTION_ID, COLLECTION_ID]),
    ).toEqual({ visible: true });
    expect(server.writes).toEqual([
      {
        method: 'PUT',
        path: v2,
        body: { collectionIds: [WRITABLE_COLLECTION_ID, COLLECTION_ID] },
      },
    ]);
    expect((await service.item(ORG_CIPHER_ID)).collections).toEqual(['Design', 'Engineering']);

    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]);
    expect((await service.item(ORG_CIPHER_ID)).collections).toEqual(['Engineering']);
    expect(cached()).toMatchObject({ name, collectionIds: [COLLECTION_ID] });
    expect(await service.reveal(ORG_CIPHER_ID, 'login.password')).toBe('team-secret');

    // Nothing to change, nothing sent.
    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]);
    expect(server.writes).toHaveLength(2);
  });

  it('falls back to the older route', async () => {
    const { service, server } = await setupCollections();
    server.routes.set(v2, () => json(404, {}));
    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]);
    expect(server.writes.map((w) => w.path)).toEqual([`/api/ciphers/${ORG_CIPHER_ID}/collections`]);
    expect((await service.item(ORG_CIPHER_ID)).collections).toEqual(['Engineering']);
  });

  it('keeps the folder and favorite when the server’s answer leaves them empty', async () => {
    const { service, server, cached } = await setupCollections();
    await service.organize(ORG_CIPHER_ID, { favorite: true });
    server.routes.set(v2, () =>
      json(200, {
        unavailable: false,
        cipher: { ...cached(), favorite: false, collectionIds: null, revisionDate: '2027-01-01' },
      }),
    );
    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]);
    expect(cached()).toMatchObject({
      favorite: true,
      collectionIds: [COLLECTION_ID],
      revisionDate: '2027-01-01',
    });
  });

  it('keeps a favorite set in another window while the change was on its way', async () => {
    const { service, server, cached } = await setupCollections();
    const real = server.fetch;
    server.fetch = async (url, init) => {
      if (url.endsWith('collections_v2')) {
        await service.organize(ORG_CIPHER_ID, { favorite: true });
      }
      return real(url, init);
    };
    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]);
    expect(cached()).toMatchObject({ favorite: true, collectionIds: [COLLECTION_ID] });
  });

  it('drops an item that is only in collections the user can’t see', async () => {
    const { service, server, vault, cached } = await setupCollections({}, [
      WRITABLE_COLLECTION_ID,
      OTHER,
    ]);
    server.routes.set(v2, () => {
      server.sync = {
        ...server.sync,
        ciphers: server.sync.ciphers.filter((c) => c.id !== ORG_CIPHER_ID),
      };
      return json(200, { unavailable: true, cipher: null });
    });
    expect(await service.setCollections(ORG_CIPHER_ID, [OTHER])).toEqual({ visible: false });
    expect(vault.summary(ORG_CIPHER_ID)).toBeNull();
    expect(cached()).toBeUndefined();
  });

  it('syncs to settle an answer with no collections in it', async () => {
    const { service, server, vault, cached } = await setupCollections();
    // Vaultwarden, when the item is now out of the user's sight: available, but in nothing.
    server.routes.set(v2, () => {
      const cipher = { ...cached(), collectionIds: [], edit: false };
      server.sync = {
        ...server.sync,
        ciphers: server.sync.ciphers.filter((c) => c.id !== ORG_CIPHER_ID),
      };
      return json(200, { unavailable: false, cipher });
    });
    expect(await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID])).toEqual({
      visible: false,
    });
    expect(vault.summary(ORG_CIPHER_ID)).toBeNull();
  });

  it('refuses what the user may not do, before asking the server', async () => {
    const readOnly = await setupCollections({ readOnly: true });
    const both = [WRITABLE_COLLECTION_ID, COLLECTION_ID];
    expect(await codeOf(readOnly.service.setCollections(ORG_CIPHER_ID, both))).toBe(
      'You can’t add items to Engineering',
    );
    expect(await codeOf(readOnly.service.setCollections(ORG_CIPHER_ID, []))).toBe(
      'An organization item has to stay in at least one collection',
    );
    expect(await codeOf(readOnly.service.setCollections(loginId, both))).toBe(
      'Only organization items have collections',
    );
    expect(readOnly.server.writes).toEqual([]);

    const cannotRemove = 'You can’t remove items from Engineering';
    const locked = await setupCollections({ readOnly: true }, both);
    expect(
      await codeOf(locked.service.setCollections(ORG_CIPHER_ID, [WRITABLE_COLLECTION_ID])),
    ).toBe(cannotRemove);
    // Bitwarden: "Edit items, hidden passwords" can add items but not remove them.
    const hidden = await setupCollections({ hidePasswords: true }, both);
    expect(
      await codeOf(hidden.service.setCollections(ORG_CIPHER_ID, [WRITABLE_COLLECTION_ID])),
    ).toBe(cannotRemove);
    expect([...locked.server.writes, ...hidden.server.writes]).toEqual([]);
  });

  it('explains a permission error from either server, and changes nothing', async () => {
    const { service, server, cached } = await setupCollections();
    const change = () => codeOf(service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]));
    const refused =
      'Your organization doesn’t let you make this change. Sync to see your current access.';
    server.routes.set(v2, () => json(403, {}));
    expect(await change()).toBe(refused);
    server.routes.set(v2, () => json(400, { message: 'No rights to modify the collection' }));
    expect(await change()).toBe(refused);
    server.routes.set(v2, () => json(400, { message: 'Collection cannot be changed' }));
    expect(await change()).toBe(refused);
    // Anything else is shown as the server put it.
    server.routes.set(v2, () => json(400, { message: 'Collections are frozen' }));
    expect(await change()).toBe('Collections are frozen');
    expect(cached()!.collectionIds).toEqual([WRITABLE_COLLECTION_ID]);
  });

  it('lets hidden-password collections be added to, and managers take items out too', async () => {
    const both = [WRITABLE_COLLECTION_ID, COLLECTION_ID];
    const noRemove = (service: { saveTargets: () => SaveTarget[] }) =>
      service.saveTargets()[0]!.collections.find((c) => c.id === COLLECTION_ID)!.noRemove;
    const hidden = await setupCollections({ hidePasswords: true });
    expect(noRemove(hidden.service)).toBe(true);
    await hidden.service.setCollections(ORG_CIPHER_ID, both);
    expect(hidden.cached()!.collectionIds).toEqual(both);

    const manager = await setupCollections({ hidePasswords: true, manage: true }, both);
    expect(noRemove(manager.service)).toBe(false);
    await manager.service.setCollections(ORG_CIPHER_ID, [WRITABLE_COLLECTION_ID]);
    expect(manager.cached()!.collectionIds).toEqual([WRITABLE_COLLECTION_ID]);
  });

  it('keeps a read-only collection the item is in, without naming it to the server', async () => {
    // Engineering is read-only; the item is in it and in Design, and Extra can be added.
    const EXTRA = OTHER;
    const { service, server, cached } = await setupCollections({ readOnly: true }, [
      COLLECTION_ID,
      WRITABLE_COLLECTION_ID,
    ]);
    const design = server.sync.collections!.find((c) => c.id === WRITABLE_COLLECTION_ID)!;
    server.sync = {
      ...server.sync,
      collections: [...server.sync.collections!, { ...design, id: EXTRA }],
    };
    server.revision++;
    await service.sync();
    await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID, WRITABLE_COLLECTION_ID, EXTRA]);
    expect(server.writes.at(-1)!.body).toEqual({ collectionIds: [WRITABLE_COLLECTION_ID, EXTRA] });
    expect([...cached()!.collectionIds!].sort()).toEqual(
      [COLLECTION_ID, WRITABLE_COLLECTION_ID, EXTRA].sort(),
    );
    // Out of every collection but the read-only one: still visible there.
    expect(await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID])).toEqual({ visible: true });
    expect(server.writes.at(-1)!.body).toEqual({ collectionIds: [] });
    expect(cached()!.collectionIds).toEqual([COLLECTION_ID]);
  });

  it('takes an answer without an item as the change it asked for', async () => {
    const { service, server, cached } = await setupCollections();
    server.routes.set(v2, () => json(200, { unavailable: false, cipher: null }));
    expect(await service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID])).toEqual({ visible: true });
    expect(cached()!.collectionIds).toEqual([COLLECTION_ID]);
  });

  it('says so when the sync that settles an empty answer fails', async () => {
    const { service, server, cached } = await setupCollections();
    server.routes.set(v2, () => {
      server.offline = true;
      return json(200, { unavailable: false, cipher: { ...cached(), collectionIds: [] } });
    });
    expect(await codeOf(service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]))).toMatch(
      /Could not reach/,
    );
  });

  it('drops the item after an editor save too, never trusting a sync already running', async () => {
    const { service, server, vault, cached } = await setupCollections();
    const editable = await service.editable(ORG_CIPHER_ID);
    let early: Promise<unknown> | undefined;
    server.routes.set(v2, () => {
      // A sync that read the vault before the change, still running when the answer arrives.
      early = service.sync();
      const cipher = { ...cached(), collectionIds: [], edit: false };
      const before = server.sync;
      server.routes.set('/api/sync', () => {
        server.routes.delete('/api/sync');
        server.sync = {
          ...before,
          ciphers: before.ciphers.filter((c) => c.id !== ORG_CIPHER_ID),
        };
        return json(200, before);
      });
      return json(200, { unavailable: false, cipher });
    });
    await service.saveItem({
      id: ORG_CIPHER_ID,
      draft: editable.draft,
      revisionDate: editable.revisionDate,
      owner: { organizationId: ORG_ID, collectionIds: [COLLECTION_ID] },
    });
    await early;
    expect(vault.summary(ORG_CIPHER_ID)).toBeNull();
    expect(cached()).toBeUndefined();
  });

  it('refuses an item in the trash', async () => {
    const { service } = await setupCollections();
    await service.trashItem(ORG_CIPHER_ID);
    expect(await codeOf(service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]))).toBe(
      'Restore this item before editing it',
    );
  });

  it('needs editing turned on', async () => {
    const { service, server, cached } = await setupCollections();
    const off = createTestService(new VaultState(), createSearchIndex(), server);
    await off.service.login(LOGIN);
    off.deps.stored.writes = false;
    expect(await codeOf(off.service.setCollections(ORG_CIPHER_ID, [COLLECTION_ID]))).toBe(
      'writes-off',
    );
    expect(await service.item(ORG_CIPHER_ID)).toMatchObject({ collections: ['Design'] });
    expect(cached()).toBeDefined();
  });
});

describe('bulk actions (issue #15)', () => {
  const ids = fixture.sync.ciphers.filter((c) => !c.deletedDate).map((c) => c.id);

  it('favorites, moves, and trashes many items with one view update', async () => {
    const { service, server, vault } = await setup();
    const folder = await service.createFolder('Bulk');
    const fav = await service.bulk({ action: 'favorite', ids });
    expect(fav.failed).toEqual([]);
    expect(ids.every((id) => vault.summary(id)?.favorite)).toBe(true);
    const moved = await service.bulk({ action: 'move', ids, folderId: folder.id });
    expect(moved.done.sort()).toEqual([...ids].sort());
    expect(ids.every((id) => vault.summary(id)?.folderId === folder.id)).toBe(true);
    // Moving keeps favorites; nothing was re-encrypted.
    expect(ids.every((id) => vault.summary(id)?.favorite)).toBe(true);
    expect(server.writes.every((w) => !w.path.endsWith(`/ciphers/${ids[0]!}`))).toBe(true);
    const trashed = await service.bulk({ action: 'trash', ids });
    expect(trashed.failed).toEqual([]);
    expect(ids.every((id) => vault.summary(id) === null)).toBe(true);
    expect(
      service
        .trash()
        .map((i) => i.id)
        .sort(),
    ).toEqual([...ids].sort());
  });

  it('reports items it could not change and does the rest', async () => {
    const { service, vault } = await setup();
    const result = await service.bulk({ action: 'favorite', ids: [loginId, 'missing'] });
    expect(result.done).toEqual([loginId]);
    expect(result.failed).toEqual([
      { id: 'missing', error: 'That item is no longer in your vault' },
    ]);
    expect(vault.summary(loginId)?.favorite).toBe(true);
  });

  it('is a write: refused while editing is off, and checks the folder', async () => {
    const { service, deps, server } = await setup();
    expect(await codeOf(service.bulk({ action: 'move', ids, folderId: 'nope' }))).toBe(
      'That folder no longer exists',
    );
    deps.stored.writes = false;
    expect(await codeOf(service.bulk({ action: 'trash', ids }))).toBe('writes-off');
    expect(server.writes).toEqual([]);
  });
});
