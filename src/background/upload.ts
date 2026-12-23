/**
 * Attachment uploads from Chrome's worker, through the offscreen document (which has
 * XMLHttpRequest, so the upload can report progress).
 */
import {
  UPLOAD_CHANNEL,
  UploadStoppedError,
  type UploadChannelMessage,
  type UploadReply,
  type Uploader,
} from '../shared/upload';
import { ensureOffscreen } from './offscreen';

export const offscreenUpload: Uploader = async (request, { onProgress, signal } = {}) => {
  await ensureOffscreen();
  if (signal?.aborted) throw new UploadStoppedError();
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(UPLOAD_CHANNEL);
  const post = (message: UploadChannelMessage) => {
    channel.postMessage(message);
  };
  const stop = () => {
    post({ type: 'stop', id });
  };
  try {
    return await new Promise<UploadReply>((resolve, reject) => {
      channel.onmessage = (event: MessageEvent<UploadChannelMessage>) => {
        const message = event.data;
        if (message.id !== id) return;
        if (message.type === 'progress') onProgress?.(message.loaded, message.total);
        else if (message.type === 'done') resolve(message.reply);
        else if (message.type === 'stopped') reject(new UploadStoppedError());
      };
      signal?.addEventListener('abort', stop, { once: true });
      post({ type: 'start', id, request });
    });
  } finally {
    signal?.removeEventListener('abort', stop);
    channel.close();
  }
};
