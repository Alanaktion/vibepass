/**
 * Chrome offscreen document. MV3 service workers have no DOM, so the worker asks this page to
 * write the clipboard (to clear a copied secret, or copy a TOTP after a fill) and to upload
 * encrypted attachments with progress.
 */
import browser, { type Runtime } from '../shared/browser';
import { writeClipboardText } from '../shared/clipboard';
import { isOffscreenRequest } from '../shared/messages';
import {
  UPLOAD_CHANNEL,
  UploadStoppedError,
  xhrUpload,
  type UploadChannelMessage,
} from '../shared/upload';

browser.runtime.onMessage.addListener((message: unknown, sender: Runtime.MessageSender) => {
  if (!isOffscreenRequest(message) || sender.id !== browser.runtime.id) return undefined;
  return writeClipboardText(message.text).then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : 'failed' }),
  );
});

// Only pages of this extension can open the channel (content scripts run on the site's origin),
// so messages on it are trusted like the worker's own. The worker is the only sender of `start`.
const uploads = new BroadcastChannel(UPLOAD_CHANNEL);
const running = new Map<string, AbortController>();
const reply = (message: UploadChannelMessage) => {
  uploads.postMessage(message);
};
uploads.onmessage = (event: MessageEvent<UploadChannelMessage>) => {
  const message = event.data;
  const { id } = message;
  if (message.type === 'stop') running.get(id)?.abort();
  if (message.type !== 'start') return;
  const controller = new AbortController();
  running.set(id, controller);
  xhrUpload(message.request, {
    signal: controller.signal,
    onProgress: (loaded, total) => {
      reply({ type: 'progress', id, loaded, total });
    },
  })
    .then(
      (answer) => {
        reply({ type: 'done', id, reply: answer });
      },
      (error: unknown) => {
        if (error instanceof UploadStoppedError) reply({ type: 'stopped', id });
        else reply({ type: 'done', id, reply: { status: 0, body: '' } });
      },
    )
    .finally(() => {
      running.delete(id);
    });
};
