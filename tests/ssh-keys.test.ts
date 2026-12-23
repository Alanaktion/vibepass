import { describe, expect, it, vi } from 'vitest';
import { PENDING_LIMIT, PendingSshKeys } from '../src/background/ssh-keys';
import { generateSshKey, importSshKey, SshImportError } from '../src/crypto';
import { createSearchIndex } from '../src/search';
import { isCodedError } from '../src/shared/errors';
import { newDraft } from '../src/vault/draft';
import { VaultState } from '../src/vault/state';
import { CipherType, type ItemDraft, type SshKeyDraft } from '../src/vault/types';
import { officialVaults } from './fixtures';
import { COLLECTION_ID, ORG_ID, WRITABLE_COLLECTION_ID, orgVault } from './fixtures/org';
import { LOCKED_KEY, OLD_FORMAT_KEY, PLAIN_KEY } from './fixtures/ssh';
import { createTestService, fakeServer } from './helpers';

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com/',
  email: fixture.email,
  masterPassword: fixture.password,
};

const problemOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof SshImportError ? e.problem : e),
  );

describe('SSH key pairs', () => {
  it('generates Ed25519 and RSA keys that import back to the same pair', async () => {
    const ed = await generateSshKey('ed25519');
    expect(ed.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    expect(ed.publicKey).toMatch(/^ssh-ed25519 /);
    expect(ed.keyFingerprint).toMatch(/^SHA256:/);
    expect(await importSshKey(ed.privateKey)).toEqual(ed);
    expect((await generateSshKey('ed25519')).publicKey).not.toBe(ed.publicKey);
    expect((await generateSshKey('rsa3072')).publicKey).toMatch(/^ssh-rsa /);
  });

  it('derives what ssh-keygen derives, however the key was pasted', async () => {
    const { publicKey, keyFingerprint } = PLAIN_KEY;
    for (const text of [
      PLAIN_KEY.privateKey,
      `\n  ${PLAIN_KEY.privateKey.trim()}`,
      PLAIN_KEY.privateKey.replace(/\n/g, '\r\n'),
    ]) {
      expect(await importSshKey(text)).toMatchObject({ publicKey, keyFingerprint });
    }
  });

  it('opens a key with its passphrase and drops the passphrase', async () => {
    expect(await problemOf(importSshKey(LOCKED_KEY.privateKey))).toBe('passphrase-needed');
    expect(await problemOf(importSshKey(LOCKED_KEY.privateKey, 'no'))).toBe('wrong-passphrase');
    const pair = await importSshKey(LOCKED_KEY.privateKey, 'pass');
    expect(pair.publicKey).toBe(LOCKED_KEY.publicKey);
    expect((await importSshKey(pair.privateKey)).keyFingerprint).toBe(LOCKED_KEY.keyFingerprint);
  });

  it('says why a key can’t be imported', async () => {
    expect(await problemOf(importSshKey('not a key'))).toBe('unreadable');
    expect(await problemOf(importSshKey(PLAIN_KEY.publicKey))).toBe('unreadable');
    expect(await problemOf(importSshKey(OLD_FORMAT_KEY))).toBe('type');
  });

  it('drops the oldest unsaved key past the limit', () => {
    const keys = new PendingSshKeys();
    const first = keys.add(PLAIN_KEY).pending!;
    const rest = Array.from({ length: PENDING_LIMIT }, () => keys.add(PLAIN_KEY).pending!);
    expect(() => keys.get(first)).toThrow(/Generate or import it again/);
    expect(keys.get(rest[0]!)).toBe(PLAIN_KEY);
  });
});

describe('saving SSH keys', () => {
  async function setup() {
    const server = fakeServer(fixture);
    server.sync = structuredClone(fixture.sync);
    const { service } = createTestService(new VaultState(), createSearchIndex(), server);
    await service.login(LOGIN);
    const save = (sshKey: SshKeyDraft, patch: Partial<ItemDraft> = {}) =>
      service.saveItem({
        id: null,
        draft: { ...newDraft(CipherType.SshKey), name: 'Server', sshKey, ...patch },
      });
    return { service, server, save };
  }

  it('keeps the private key in the worker until it is revealed', async () => {
    const { service, save } = await setup();
    const key = await service.importSshKey(PLAIN_KEY.privateKey);
    expect(key).toEqual({
      publicKey: PLAIN_KEY.publicKey,
      keyFingerprint: PLAIN_KEY.keyFingerprint,
      pending: expect.any(String) as string,
    });
    const id = await save(key);
    const edit = await service.editable(id);
    expect(edit.draft.sshKey).toEqual({ ...key, pending: null });
    for (const seen of [edit, await service.item(id)]) {
      expect(JSON.stringify(seen)).not.toContain('PRIVATE KEY');
    }
    const privateKey = await service.reveal(id, 'ssh.privateKey');
    expect((await importSshKey(privateKey)).publicKey).toBe(PLAIN_KEY.publicKey);
    // Saved once: the handle is spent.
    await expect(save(key)).rejects.toThrow(/Generate or import it again/);
  });

  it('keeps the key on an ordinary edit, ignoring what the editor says it is', async () => {
    const { service, server, save } = await setup();
    const id = await save(await service.importSshKey(PLAIN_KEY.privateKey));
    const stored = server.writes.at(-1)!.body!.sshKey;
    const { draft, revisionDate } = await service.editable(id);
    draft.name = 'Renamed';
    draft.sshKey = { publicKey: 'ssh-ed25519 forged', keyFingerprint: 'x', pending: null };
    await service.saveItem({ id, draft, revisionDate });
    expect(server.writes.at(-1)!.body!.sshKey).toEqual(stored);

    const next = await service.generateSshKey('ed25519');
    const again = await service.editable(id);
    again.draft.sshKey = next;
    await service.saveItem({ id, draft: again.draft, revisionDate: again.revisionDate });
    expect((await service.editable(id)).draft.sshKey).toEqual({ ...next, pending: null });
  });

  it('can try again after a failed save', async () => {
    const { service, server, save } = await setup();
    const key = await service.generateSshKey('ed25519');
    server.offline = true;
    await expect(save(key)).rejects.toThrow();
    server.offline = false;
    expect(await save(key)).toBeTruthy();
  });

  it('spends the handle when the saved item moves out of the user’s view', async () => {
    const server = fakeServer(fixture);
    server.sync = (await orgVault({ writable: true })).sync;
    for (const c of server.sync.collections ?? []) c.readOnly = false;
    const { service } = createTestService(new VaultState(), createSearchIndex(), server);
    await service.login(LOGIN);
    const id = await service.saveItem({
      id: null,
      draft: {
        ...newDraft(CipherType.SshKey),
        name: 'Server',
        sshKey: await service.generateSshKey('ed25519'),
      },
      owner: { organizationId: ORG_ID, collectionIds: [WRITABLE_COLLECTION_ID] },
    });
    const { draft, revisionDate } = await service.editable(id);
    const key = await service.generateSshKey('ed25519');
    server.routes.set(
      `/api/ciphers/${id}/collections_v2`,
      () => new Response(JSON.stringify({ unavailable: true }), { status: 200 }),
    );
    await service.saveItem({
      id,
      draft: { ...draft, sshKey: key },
      revisionDate,
      owner: { organizationId: ORG_ID, collectionIds: [COLLECTION_ID] },
    });
    await expect(
      service.saveItem({
        id: null,
        draft: { ...newDraft(CipherType.SshKey), name: 'Copy', sshKey: key },
      }),
    ).rejects.toThrow(/Generate or import it again/);
  });

  it('reports a save the server accepted as saved, whatever happens locally after', async () => {
    const server = fakeServer(fixture);
    server.sync = structuredClone(fixture.sync);
    const { service, deps } = createTestService(new VaultState(), createSearchIndex(), server);
    await service.login(LOGIN);
    const sshKey = await service.generateSshKey('ed25519');
    vi.spyOn(deps.cache, 'write').mockRejectedValueOnce(new Error('disk full'));
    const id = await service.saveItem({
      id: null,
      draft: { ...newDraft(CipherType.SshKey), name: 'Server', sshKey },
    });
    await service.sync();
    expect((await service.editable(id)).draft.sshKey).toEqual({ ...sshKey, pending: null });
  });

  it('needs a key for a new item, and forgets unsaved keys on lock', async () => {
    const { service, save, server } = await setup();
    await expect(save({ publicKey: 'x', keyFingerprint: 'y', pending: null })).rejects.toThrow(
      'Generate or import a key first',
    );
    const key = await service.generateSshKey('ed25519');
    await service.lock();
    await expect(service.generateSshKey('ed25519')).rejects.toThrow(/locked/);
    await service.unlock(fixture.password);
    await expect(save(key)).rejects.toThrow(/Generate or import it again/);
    expect(server.writes).toEqual([]);
  });

  it('won’t show or replace a key the organization hides from the user', async () => {
    const { service, server, save } = await setup();
    const id = await save(await service.generateSshKey('ed25519'));
    server.sync.ciphers.find((c) => c.id === id)!.viewPassword = false;
    await service.sync();
    await expect(service.reveal(id, 'ssh.privateKey')).rejects.toThrow(/organization hides/);
    const fields = (await service.item(id)).sections.flatMap((s) => s.fields);
    expect(fields.find((f) => f.id === 'ssh.privateKey')).toMatchObject({
      value: null,
      canReveal: false,
    });
    expect(fields.find((f) => f.id === 'ssh.publicKey')?.value).toMatch(/^ssh-ed25519 /);
    const { draft, revisionDate } = await service.editable(id);
    draft.sshKey = await service.generateSshKey('ed25519');
    await expect(service.saveItem({ id, draft, revisionDate })).rejects.toThrow(/organization/);
  });

  it('asks for a passphrase with a code the editor reacts to', async () => {
    const { service } = await setup();
    const error = await service.importSshKey(LOCKED_KEY.privateKey).catch((e: unknown) => e);
    expect(isCodedError(error, 'ssh-passphrase')).toBe(true);
    expect((await service.importSshKey(LOCKED_KEY.privateKey, 'pass')).publicKey).toBe(
      LOCKED_KEY.publicKey,
    );
  });
});
