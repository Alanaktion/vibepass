/**
 * Multipart uploads that report progress. `fetch` can't do that for a request body, so this uses
 * XMLHttpRequest: directly in Firefox's background page, and in the offscreen document in Chrome,
 * whose worker has no XMLHttpRequest (src/background/upload.ts).
 */

export interface UploadRequest {
  url: string;
  headers: Record<string, string>;
  /** Form field for the file, and the file name sent with it. */
  field: string;
  fileName: string;
  /** Already encrypted: uploads never carry plaintext. */
  data: Blob;
}

export interface UploadReply {
  /** HTTP status; 0 when the server could not be reached. */
  status: number;
  body: string;
}

export interface UploadHooks {
  onProgress?: ((loaded: number, total: number) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export type Uploader = (request: UploadRequest, hooks?: UploadHooks) => Promise<UploadReply>;

/** The user stopped an upload. */
export class UploadStoppedError extends Error {
  constructor() {
    super('Upload stopped');
    this.name = 'UploadStoppedError';
  }
}

export const xhrUpload: Uploader = (request, { onProgress, signal } = {}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadStoppedError());
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', request.url);
    for (const [name, value] of Object.entries(request.headers)) xhr.setRequestHeader(name, value);
    const form = new FormData();
    form.append(request.field, request.data, request.fileName);
    const stop = () => {
      xhr.abort();
    };
    signal?.addEventListener('abort', stop, { once: true });
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    };
    xhr.onabort = () => {
      reject(new UploadStoppedError());
    };
    xhr.onload = () => {
      // XMLHttpRequest can't refuse redirects, but the file didn't reach the address we meant.
      const redirected = xhr.responseURL !== '' && xhr.responseURL !== new URL(request.url).href;
      resolve(
        redirected ? { status: 0, body: '' } : { status: xhr.status, body: xhr.responseText },
      );
    };
    xhr.onerror = () => {
      resolve({ status: 0, body: '' });
    };
    xhr.onloadend = () => {
      signal?.removeEventListener('abort', stop);
    };
    xhr.send(form);
  });

/** Without progress, for places with neither XMLHttpRequest nor an offscreen document (tests). */
export function fetchUpload(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
): Uploader {
  return async (request, { signal } = {}) => {
    const form = new FormData();
    form.append(request.field, request.data, request.fileName);
    let response: Response;
    try {
      response = await fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: form,
        credentials: 'omit',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) throw new UploadStoppedError();
      return { status: 0, body: '' };
    }
    return { status: response.status, body: await response.text() };
  };
}

/**
 * Worker <-> offscreen document. Extension messages are JSON and capped at 64 MB, so the
 * encrypted file crosses on a BroadcastChannel, which only this extension's own pages can open.
 */
export const UPLOAD_CHANNEL = 'vibepass:upload';

export type UploadChannelMessage =
  | { type: 'start'; id: string; request: UploadRequest }
  | { type: 'stop'; id: string }
  | { type: 'progress'; id: string; loaded: number; total: number }
  | { type: 'done'; id: string; reply: UploadReply }
  | { type: 'stopped'; id: string };
