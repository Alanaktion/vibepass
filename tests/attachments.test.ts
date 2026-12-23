/** Adding, downloading, and deleting attachments (issue #6), in the worker. */
import type { Cipher } from '@bitwarden/sdk-internal';
import { describe, expect, it, vi } from 'vitest';
import type { Runtime } from 'webextension-polyfill';
import { ApiClient } from '../src/api';
import { listenForAttachments, serveAttachment } from '../src/background/attachments';
import { createSearchIndex } from '../src/search';
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_PORT,
  MAX_ATTACHMENT_BYTES,
  type AttachmentPageMessage,
  type AttachmentWorkerMessage,
} from '../src/shared/attachment-port';
import { fromBase64, toBase64 } from '../src/shared/base64';
import type { CodedError } from '../src/shared/errors';
import { fetchUpload, type Uploader } from '../src/shared/upload';
import { VaultState } from '../src/vault/state';
import { CipherType } from '../src/vault/types';
import { officialVaults } from './fixtures';
import { ORG_CIPHER_ID, orgVault } from './fixtures/org';
import { createTestService, fakeServer, memoryDeps } from './helpers';
import { officialClient, userKeyOf } from './official-client';

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com/',
  email: fixture.email,
  masterPassword: fixture.password,
};
const id = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!.id;
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function setup(wrap: (upload: Uploader) => Uploader = (u) => u, sync = fixture.sync) {
  const server = fakeServer(fixture);
  server.sync = structuredClone(sync);
  const vault = new VaultState();
  const deps = memoryDeps(server);
  deps.createApi = (serverUrl) =>
    new ApiClient({ baseUrl: serverUrl }, server.fetch, wrap(fetchUpload(server.fetch)));
  const { service } = createTestService(vault, createSearchIndex(), server, deps);
  await service.login(LOGIN);
  const add = (name: string, text: string, revisionDate?: string) => {
    const bytes = encode(text);
    return service.addAttachment({ id, fileName: name, size: bytes.length, revisionDate }, () =>
      Promise.resolve(bytes),
    );
  };
  return { server, vault, service, deps, add };
}

const stored = (server: ReturnType<typeof fakeServer>) =>
  server.sync.ciphers.find((c) => c.id === id)!;

describe('attachments', () => {
  it('uploads a file the official client decrypts, and downloads it again', async () => {
    const { server, service, add } = await setup();
    const { attachments } = await add('Täx 2026.pdf', 'the content');
    expect(attachments).toMatchObject([{ fileName: 'Täx 2026.pdf' }]);

    // Nothing readable left the worker, and the size is the encrypted file's.
    const file = server.files.get(attachments[0]!.id)!;
    const encrypted = new Uint8Array(await file.arrayBuffer());
    const reserve = server.writes.find((w) => w.path.endsWith('/attachment/v2'))!;
    expect(reserve.body).toMatchObject({ fileSize: encrypted.length });
    expect(JSON.stringify(reserve.body)).not.toContain('2026.pdf');
    expect(decode(encrypted)).not.toContain('the content');

    // Bitwarden's own code reads the name and the content.
    const client = await officialClient(fixture, await userKeyOf(fixture));
    const raw = stored(server) as unknown as Cipher;
    const view = await client.vault().ciphers().decrypt(raw);
    expect(view.attachments?.[0]?.fileName).toBe('Täx 2026.pdf');
    const plain = client
      .vault()
      .attachments()
      .decrypt_buffer(raw, view.attachments![0]!, encrypted);
    expect(decode(plain)).toBe('the content');

    const opened = await service.attachment(id, attachments[0]!.id);
    expect(opened.fileName).toBe('Täx 2026.pdf');
    expect(decode(opened.bytes)).toBe('the content');
    expect((await service.item(id)).attachments).toHaveLength(1);
  });

  it('encrypts for the organization on an organization item', async () => {
    const { server, service } = await setup(undefined, (await orgVault()).sync);
    const before = (await service.item(ORG_CIPHER_ID)).collections;
    expect(before).not.toEqual([]);
    const { attachments } = await service.addAttachment(
      { id: ORG_CIPHER_ID, fileName: 'shared.txt', size: 4 },
      () => Promise.resolve(encode('team')),
    );
    expect(decode((await service.attachment(ORG_CIPHER_ID, attachments[0]!.id)).bytes)).toBe(
      'team',
    );
    expect(server.files.size).toBe(1);
    expect((await service.item(ORG_CIPHER_ID)).collections).toEqual(before);
  });

  it('deletes a file, and an open editor can still save', async () => {
    const { server, service, add } = await setup();
    const editor = await service.editable(id);
    const added = await add('a.txt', 'a', editor.revisionDate);
    const deleted = await service.deleteAttachment({
      id,
      attachmentId: added.attachments[0]!.id,
      revisionDate: added.revisionDate!,
    });
    expect(deleted.attachments).toEqual([]);
    expect(server.files.size).toBe(0);
    editor.draft.name = 'Saved after';
    await service.saveItem({ id, draft: editor.draft, revisionDate: deleted.revisionDate! });
    expect((await service.item(id)).name).toBe('Saved after');
  });

  it('adds to an item another device changed, but still reports the conflict on save', async () => {
    const { server, service, add } = await setup();
    const editor = await service.editable(id);
    server.sync = structuredClone(server.sync);
    stored(server).revisionDate = '2026-11-25T11:00:00.000Z';
    server.revision++;
    const { attachments, revisionDate } = await add('a.txt', 'a', editor.revisionDate);
    expect(attachments).toHaveLength(1);
    expect(revisionDate).toBe(editor.revisionDate);
    await expect(
      service.saveItem({ id, draft: editor.draft, revisionDate: revisionDate! }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('shows the server’s reason and leaves nothing behind when the upload is refused', async () => {
    const message = 'You must have premium status to use attachments.';
    const { server, service, add } = await setup(
      () => () => Promise.resolve({ status: 400, body: JSON.stringify({ message }) }),
    );
    await expect(add('a.txt', 'a')).rejects.toThrow(message);
    expect(stored(server).attachments).toEqual([]);
    // The item can still be edited: its new revision was picked up.
    const editor = await service.editable(id);
    await service.saveItem({ id, draft: editor.draft, revisionDate: editor.revisionDate });
  });

  it('explains a proxy that refuses the size', async () => {
    const { add } = await setup(
      () => () => Promise.resolve({ status: 413, body: '<html>413</html>' }),
    );
    await expect(add('a.txt', 'a')).rejects.toThrow(/refused a file this large.*proxy/);
  });

  it('refuses too large a file, and writes while editing is off, before reading the file', async () => {
    const { service, deps, server } = await setup();
    const read = vi.fn(() => Promise.resolve(new Uint8Array()));
    await expect(
      service.addAttachment({ id, fileName: 'big', size: MAX_ATTACHMENT_BYTES + 1 }, read),
    ).rejects.toThrow('at most 500 MB');
    deps.stored.writes = false;
    for (const attempt of [
      service.addAttachment({ id, fileName: 'a', size: 1 }, read),
      service.deleteAttachment({ id, attachmentId: 'x' }),
    ]) {
      const error = await attempt.catch((e: unknown) => e as CodedError);
      expect(error).toMatchObject({ code: 'writes-off' });
    }
    expect(read).not.toHaveBeenCalled();
    expect(server.writes).toEqual([]);
  });

  it('asks for the master password on a re-prompt item, before reading or deleting', async () => {
    const { server, service } = await setup();
    stored(server).reprompt = 1;
    await service.sync();
    const read = vi.fn(() => Promise.resolve(encode('a')));
    const request = { id, fileName: 'a.txt', size: 1 };
    const masterPassword = fixture.password;
    await expect(service.addAttachment(request, read)).rejects.toMatchObject({
      code: 'reprompt-required',
    });
    await expect(
      service.addAttachment(request, read, {}, { masterPassword: 'wrong' }),
    ).rejects.toThrow('Incorrect master password');
    expect(read).not.toHaveBeenCalled();
    const { attachments } = await service.addAttachment(request, read, {}, { masterPassword });
    const target = { id, attachmentId: attachments[0]!.id };
    await expect(service.deleteAttachment(target)).rejects.toMatchObject({
      code: 'reprompt-required',
    });
    expect(stored(server).attachments).toHaveLength(1);
    expect((await service.deleteAttachment(target, { masterPassword })).attachments).toEqual([]);
  });

  it('reports success when only reading the item back fails', async () => {
    const { server, service, add } = await setup();
    const { revisionDate } = await service.editable(id);
    server.detailsDown = true;
    const added = await add('a.txt', 'abc', revisionDate);
    expect(added).toMatchObject({ attachments: [{ fileName: 'a.txt' }], revisionDate });
    const attachmentId = added.attachments[0]!.id;
    expect(decode((await service.attachment(id, attachmentId)).bytes)).toBe('abc');
    const deleted = await service.deleteAttachment({ id, attachmentId });
    expect(deleted.attachments).toEqual([]);
    // The follow-up sync brings the server's copy, so the item is not stuck on an old revision.
    await vi.waitFor(async () => {
      expect((await service.editable(id)).revisionDate).toBe(stored(server).revisionDate);
    });
    expect(server.writes.map((w) => w.method)).toEqual(['POST', 'POST', 'DELETE']);
  });

  it('refuses servers that store attachments elsewhere, and gives up the place', async () => {
    const { server, add } = await setup();
    server.fileUploadType = 1;
    await expect(add('a.txt', 'a')).rejects.toThrow('stores attachments elsewhere');
    expect(server.files.size).toBe(0);
    expect(stored(server).attachments).toEqual([]);
  });

  it('takes an empty file, but not one without a name', async () => {
    const { service, server, add } = await setup();
    await expect(add('  ', 'a')).rejects.toThrow('has no name');
    expect(server.writes).toEqual([]);
    const { attachments } = await add('empty', '');
    expect((await service.attachment(id, attachments[0]!.id)).bytes).toHaveLength(0);
  });

  it('refuses an item the user can’t edit', async () => {
    const { server, service, add } = await setup();
    stored(server).edit = false;
    await service.sync();
    await expect(add('a.txt', 'a')).rejects.toThrow('can’t edit');
  });
});

/** Both ends of a port, delivering like the browser does: later, and as JSON. */
function portPair(service: Parameters<typeof serveAttachment>[1]) {
  const toWorker: ((m: unknown) => void)[] = [];
  const closed: (() => void)[] = [];
  const received: AttachmentWorkerMessage[] = [];
  let onPage: (m: AttachmentWorkerMessage) => void = () => undefined;
  serveAttachment(
    {
      postMessage: (m: AttachmentWorkerMessage) => {
        received.push(m);
        queueMicrotask(() => {
          onPage(m);
        });
      },
      onMessage: { addListener: (fn: (m: unknown) => void) => toWorker.push(fn) },
      onDisconnect: { addListener: (fn: () => void) => closed.push(fn) },
    } as unknown as Runtime.Port,
    service,
  );
  return {
    received,
    send: (m: AttachmentPageMessage) => {
      for (const fn of toWorker) fn(m);
    },
    onPage: (fn: typeof onPage) => {
      onPage = fn;
    },
    close: () => {
      for (const fn of closed) fn();
    },
  };
}

describe('attachment port', () => {
  it('moves a file larger than one piece both ways', async () => {
    const file = new Uint8Array(ATTACHMENT_CHUNK_BYTES + 1000).map((_, i) => i % 251);
    let got: Uint8Array | null = null;
    const service = {
      addAttachment: async (_: unknown, read: () => Promise<Uint8Array>) => {
        got = await read();
        return { attachments: [], revisionDate: 'r2' };
      },
      attachment: () => Promise.resolve({ fileName: 'f', bytes: file }),
    } as unknown as Parameters<typeof serveAttachment>[1];

    const up = portPair(service);
    const uploaded = new Promise((resolve) => {
      up.onPage((m) => {
        if (m.type === 'pull') {
          const piece = file.subarray(m.offset, m.offset + m.length);
          up.send({ type: 'chunk', base64: toBase64(piece) });
        } else if (m.type === 'done') resolve(m.result);
      });
    });
    up.send({ type: 'add', id, fileName: 'f', size: file.length });
    expect(await uploaded).toEqual({ ok: true, data: { attachments: [], revisionDate: 'r2' } });
    expect(Buffer.compare(got!, file)).toBe(0);
    expect(up.received.filter((m) => m.type === 'pull')).toHaveLength(2);

    const down = portPair(service);
    const pieces: Uint8Array[] = [];
    const finished = new Promise((resolve) => {
      down.onPage((m) => {
        if (m.type === 'chunk') {
          pieces.push(fromBase64(m.base64));
          down.send({ type: 'next' });
        } else if (m.type === 'done') resolve(m.result);
      });
    });
    down.send({ type: 'download', id, attachmentId: 'x' });
    expect(await finished).toEqual({ ok: true, data: { fileName: 'f' } });
    expect(Buffer.compare(Buffer.concat(pieces), file)).toBe(0);
  });

  it('removes the unfinished attachment when the page goes away mid-upload', async () => {
    const { server, service } = await setup(() => (_request, hooks) => {
      return new Promise((_resolve, reject) => {
        hooks?.signal?.addEventListener('abort', () => {
          reject(new Error('stopped'));
        });
        port.close();
      });
    });
    const port = portPair(service);
    port.onPage((m) => {
      if (m.type === 'pull') port.send({ type: 'chunk', base64: toBase64(encode('abc')) });
    });
    port.send({ type: 'add', id, fileName: 'f', size: 3 });
    await vi.waitFor(() => {
      expect(server.writes.map((w) => w.method)).toEqual(['POST', 'DELETE']);
    });
    expect(stored(server).attachments).toEqual([]);
  });

  it('refuses ports from content scripts', () => {
    let listener: ((port: Runtime.Port) => void) | undefined;
    const url = 'chrome-extension://test-extension-id/';
    listenForAttachments(
      { addListener: (fn) => (listener = fn) },
      {} as never,
      'test-extension-id',
      url,
    );
    const port = {
      name: ATTACHMENT_PORT,
      sender: { id: 'test-extension-id', url: 'https://evil.example/' },
      disconnect: vi.fn(),
      onMessage: { addListener: vi.fn() },
    };
    listener!(port as unknown as Runtime.Port);
    expect(port.disconnect).toHaveBeenCalled();
    expect(port.onMessage.addListener).not.toHaveBeenCalled();
  });
});
