/**
 * Moves attachments between an extension page and the worker over a port. Extension messages are
 * capped at 64 MB and answer only once, so files cross in pieces, each asked for by the side
 * that receives it, and uploads can report progress. Disconnecting stops the transfer.
 *
 * The page starts with an `AttachmentRequest`. For an upload the worker sends `pull` and the page
 * answers with `chunk`; for a download the page sends `next` and the worker answers with `chunk`.
 * The worker ends with `done`.
 */
import type { AttachmentChange, Envelope, RepromptFields } from './messages';

export const ATTACHMENT_PORT = 'vibepass:attachment';

/** Raw bytes per piece; base64 and JSON keep it well under the message limit. */
export const ATTACHMENT_CHUNK_BYTES = 8 * 1024 * 1024;

/** The most the official clients and Bitwarden's server take for one attachment. */
export const MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024;

export type AttachmentTransfer =
  | ({
      type: 'add';
      id: string;
      fileName: string;
      size: number;
      revisionDate?: string;
    } & RepromptFields)
  | ({ type: 'download'; id: string; attachmentId: string } & RepromptFields);

export type AttachmentPageMessage =
  AttachmentTransfer | { type: 'chunk'; base64: string } | { type: 'next' };

export type UploadPhase = 'reading' | 'encrypting' | 'uploading';

export type AttachmentWorkerMessage =
  | { type: 'pull'; offset: number; length: number }
  | { type: 'progress'; phase: UploadPhase; loaded: number; total: number }
  | { type: 'chunk'; base64: string }
  | { type: 'done'; result: Envelope<AttachmentChange | { fileName: string }> };
