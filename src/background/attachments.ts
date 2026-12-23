/** The worker's side of attachment transfers (see src/shared/attachment-port.ts). */
import { fromBase64, toBase64 } from '../crypto';
import type { Runtime } from '../shared/browser';
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_PORT,
  type AttachmentPageMessage,
  type AttachmentWorkerMessage,
} from '../shared/attachment-port';
import { UploadStoppedError } from '../shared/upload';
import { errorEnvelope } from './router';
import type { VaultService } from './service';

type Port = Pick<Runtime.Port, 'postMessage' | 'onMessage' | 'onDisconnect'>;

/** Answer attachment ports from the extension's own pages; content scripts are refused. */
export function listenForAttachments(
  onConnect: { addListener(listener: (port: Runtime.Port) => void): void },
  service: Pick<VaultService, 'addAttachment' | 'attachment'>,
  extensionId: string,
  extensionUrl: string,
): void {
  onConnect.addListener((port) => {
    if (port.name !== ATTACHMENT_PORT) return;
    const { sender } = port;
    if (sender?.id !== extensionId || sender.url?.startsWith(extensionUrl) !== true) {
      port.disconnect();
      return;
    }
    serveAttachment(port, service);
  });
}

export function serveAttachment(
  port: Port,
  service: Pick<VaultService, 'addAttachment' | 'attachment'>,
): void {
  const controller = new AbortController();
  const { signal } = controller;
  let started = false;
  let waiting: { resolve: (m: AttachmentPageMessage) => void; reject: (e: Error) => void } | null =
    null;

  const post = (message: AttachmentWorkerMessage) => {
    if (!signal.aborted) port.postMessage(message);
  };
  /** The page's next message. Transfers take turns, so there is at most one to wait for. */
  const reply = () =>
    new Promise<AttachmentPageMessage>((resolve, reject) => {
      if (signal.aborted) reject(new UploadStoppedError());
      else waiting = { resolve, reject };
    });

  const read = async (size: number): Promise<Uint8Array> => {
    const bytes = new Uint8Array(size);
    for (let offset = 0; offset < size;) {
      post({ type: 'progress', phase: 'reading', loaded: offset, total: size });
      const length = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
      const answer = reply();
      post({ type: 'pull', offset, length });
      const message = await answer;
      const chunk = message.type === 'chunk' ? fromBase64(message.base64) : null;
      if (chunk?.length !== length) throw new Error('Could not read that file');
      bytes.set(chunk, offset);
      offset += length;
    }
    post({ type: 'progress', phase: 'encrypting', loaded: 0, total: size });
    return bytes;
  };

  const run = async (request: AttachmentPageMessage) => {
    if (request.type === 'add') {
      const { type: _type, id, fileName, size, revisionDate, ...auth } = request;
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Could not read that file');
      const onProgress = (loaded: number, total: number) => {
        post({ type: 'progress', phase: 'uploading', loaded, total });
      };
      return service.addAttachment(
        { id, fileName, size, revisionDate },
        () => read(size),
        { signal, onProgress },
        auth,
      );
    }
    if (request.type === 'download') {
      const { type: _type, id, attachmentId, ...auth } = request;
      const { fileName, bytes } = await service.attachment(id, attachmentId, auth);
      for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
        const next = reply();
        post({
          type: 'chunk',
          base64: toBase64(bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES)),
        });
        await next;
      }
      return { fileName };
    }
    throw new Error('Unknown attachment request');
  };

  port.onMessage.addListener((value) => {
    const message = value as AttachmentPageMessage;
    if (started) {
      const current = waiting;
      waiting = null;
      current?.resolve(message);
      return;
    }
    started = true;
    void run(message)
      .then((data) => ({ ok: true as const, data }), errorEnvelope)
      .then((result) => {
        post({ type: 'done', result });
      });
  });
  port.onDisconnect.addListener(() => {
    controller.abort();
    waiting?.reject(new UploadStoppedError());
    waiting = null;
  });
}
