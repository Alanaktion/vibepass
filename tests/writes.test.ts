import { describe, expect, it } from 'vitest';
import { createSearchIndex } from '../src/search';
import type { CodedError } from '../src/shared/errors';
import { decryptString } from '../src/crypto';
import { newDraft } from '../src/vault/encrypt';
import { VaultState } from '../src/vault/state';
import { CipherType } from '../src/vault/types';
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
    server.sync = (await orgVault({ writable: true })).sync;
    const vault = new VaultState();
    const search = createSearchIndex();
    const { service, deps } = createTestService(vault, search, server);
    await service.login(LOGIN);
    return { server, vault, search, service, deps };
  }

  it('offers organizations with collections the user can add to', async () => {
    const { service } = await orgSetup();
    expect(service.saveTargets()).toEqual([
      {
        id: ORG_ID,
        name: 'Acme',
        collections: [
          { id: WRITABLE_COLLECTION_ID, name: 'Design', readOnly: false },
          { id: COLLECTION_ID, name: 'Engineering', readOnly: true },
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
