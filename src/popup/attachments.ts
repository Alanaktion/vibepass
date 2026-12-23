/** The page's side of attachment transfers (see src/shared/attachment-port.ts). */
import browser from '../shared/browser';
import { fromBase64, toBase64 } from '../shared/base64';
import { CodedError } from '../shared/errors';
import type { AttachmentChange, Envelope, RepromptFields } from '../shared/messages';
import {
  ATTACHMENT_PORT,
  type AttachmentPageMessage,
  type AttachmentTransfer,
  type AttachmentWorkerMessage,
  type UploadPhase,
} from '../shared/attachment-port';
import { UploadStoppedError } from '../shared/upload';

export interface UploadProgress {
  phase: UploadPhase;
  loaded: number;
  total: number;
}

function transfer<T extends AttachmentChange | { fileName: string }>(
  request: AttachmentTransfer,
  onMessage: (
    message: Exclude<AttachmentWorkerMessage, { type: 'done' }>,
    post: (message: AttachmentPageMessage) => void,
  ) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadStoppedError());
      return;
    }
    const port = browser.runtime.connect({ name: ATTACHMENT_PORT });
    const finish = (settle: () => void) => {
      signal?.removeEventListener('abort', stop);
      port.disconnect();
      settle();
    };
    const fail = (error: unknown) => {
      finish(() => {
        reject(error instanceof Error ? error : new Error('The transfer failed'));
      });
    };
    const stop = () => {
      fail(new UploadStoppedError());
    };
    signal?.addEventListener('abort', stop, { once: true });
    port.onDisconnect.addListener(() => {
      fail(new Error('Vibepass was interrupted. Try again.'));
    });
    const post = (message: AttachmentPageMessage) => {
      port.postMessage(message);
    };
    port.onMessage.addListener((value) => {
      const message = value as AttachmentWorkerMessage;
      if (message.type !== 'done') {
        Promise.resolve(onMessage(message, post)).catch(fail);
        return;
      }
      const result = message.result as Envelope<T>;
      if (result.ok) {
        finish(() => {
          resolve(result.data);
        });
      } else {
        fail(
          result.code
            ? new CodedError(result.error, result.code, result.details)
            : new Error(result.error),
        );
      }
    });
    post(request);
  });
}

/** Add a file to an item. The worker asks for the file piece by piece, then encrypts it. */
export function uploadAttachment(
  request: { id: string; revisionDate: string | undefined } & RepromptFields,
  file: File,
  onProgress: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<AttachmentChange> {
  const { id, revisionDate, ...auth } = request;
  return transfer<AttachmentChange>(
    {
      type: 'add',
      id,
      fileName: file.name,
      size: file.size,
      ...auth,
      ...(revisionDate === undefined ? {} : { revisionDate }),
    },
    async (message, post) => {
      if (message.type === 'progress') {
        onProgress({ phase: message.phase, loaded: message.loaded, total: message.total });
      } else if (message.type === 'pull') {
        const piece = file.slice(message.offset, message.offset + message.length);
        const bytes = await piece.arrayBuffer().catch(() => {
          throw new Error('Could not read that file');
        });
        post({ type: 'chunk', base64: toBase64(new Uint8Array(bytes)) });
      }
    },
    signal,
  );
}

/** Download and decrypt an attachment. */
export async function downloadAttachment(
  request: { id: string; attachmentId: string } & RepromptFields,
): Promise<{ fileName: string; data: Blob }> {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  const { fileName } = await transfer<{ fileName: string }>(
    { type: 'download', ...request },
    (message, post) => {
      if (message.type !== 'chunk') return;
      pieces.push(fromBase64(message.base64));
      post({ type: 'next' });
    },
  );
  return { fileName, data: new Blob(pieces) };
}
