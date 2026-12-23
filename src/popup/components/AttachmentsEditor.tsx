import { Plus, Trash2 } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachment-port';
import type { AttachmentChange } from '../../shared/messages';
import { sendMessage } from '../../shared/messaging';
import { UploadStoppedError } from '../../shared/upload';
import type { AttachmentSummary } from '../../vault/types';
import { openFullView, pw } from '../actions';
import { uploadAttachment, type UploadProgress } from '../attachments';
import { usePopup } from '../context';
import { errorMessage, withReprompt } from '../lib';
import { isFullView } from '../surface';
import { IconButton } from './IconButton';

interface Props {
  itemId: string;
  attachments: AttachmentSummary[];
  /** The revision the editor started from (or last saved against). */
  revisionDate: string | undefined;
  /** Whether the editor has unsaved changes. */
  isDirty: () => boolean;
  onChange: (change: AttachmentChange) => void;
  /** An attachment is being added or deleted: saving has to wait. */
  onBusy: (busy: boolean) => void;
}

/**
 * Add and delete an item's files. Unlike the rest of the editor, these apply right away: the
 * server keeps attachments apart from the item, so there is nothing to save afterwards.
 */
export function AttachmentsEditor({
  itemId,
  attachments,
  revisionDate,
  isDirty,
  onChange,
  onBusy,
}: Props) {
  const ctx = usePopup();
  const [upload, setUpload] = useState<{ name: string; progress: UploadProgress } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const busy = upload !== null || deleting;

  // Leaving the editor stops an upload; the worker then removes the unfinished file.
  useEffect(
    () => () => {
      controllerRef.current?.abort();
    },
    [],
  );

  async function pick() {
    if (isFullView()) {
      inputRef.current?.click();
      return;
    }
    // Most browsers close the popup when the file picker opens, so files are added in a tab.
    if (isDirty() && !(await ctx.confirm('Discard your changes and open a tab?', 'Discard'))) {
      return;
    }
    openFullView(ctx, { kind: 'edit', id: itemId });
  }

  async function add(file: File) {
    setError(null);
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setError('Files can be at most 500 MB');
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    const show = (progress: UploadProgress) => {
      if (!controller.signal.aborted) setUpload({ name: file.name, progress });
    };
    show({ phase: 'reading', loaded: 0, total: file.size });
    onBusy(true);
    try {
      const change = await withReprompt(ctx.askPassword, (answer) =>
        uploadAttachment(
          { id: itemId, revisionDate, ...pw(answer) },
          file,
          show,
          controller.signal,
        ),
      );
      if (!change) return;
      onChange(change);
      ctx.toast('File added');
    } catch (e) {
      if (!(e instanceof UploadStoppedError)) setError(errorMessage(e, 'Could not add the file'));
    } finally {
      controllerRef.current = null;
      setUpload(null);
      onBusy(false);
    }
  }

  async function remove(file: AttachmentSummary) {
    const ok = await ctx.confirm(
      `Delete “${file.fileName}” from this item? This can’t be undone.`,
      'Delete file',
    );
    if (!ok) return;
    setError(null);
    setDeleting(true);
    onBusy(true);
    try {
      const change = await withReprompt(ctx.askPassword, (answer) =>
        sendMessage('vault:delete-attachment', {
          id: itemId,
          attachmentId: file.id,
          ...(revisionDate === undefined ? {} : { revisionDate }),
          ...pw(answer),
        }),
      );
      if (!change) return;
      onChange(change);
      ctx.toast('File deleted');
    } catch (e) {
      setError(errorMessage(e, 'Could not delete the file'));
    } finally {
      setDeleting(false);
      onBusy(false);
    }
  }

  return (
    <fieldset class="attachments">
      <legend>Attachments</legend>
      {attachments.map((file) => (
        <div class="row input-row" key={file.id}>
          <span class="grow file-name">
            {file.fileName}
            {file.sizeName && <span class="muted"> · {file.sizeName}</span>}
          </span>
          <IconButton
            icon={Trash2}
            label={`Delete ${file.fileName}`}
            disabled={busy}
            onClick={() => void remove(file)}
          />
        </div>
      ))}
      {upload && (
        <div class="upload">
          <div class="row input-row">
            <span class="grow file-name">{upload.name}</span>
            <button
              type="button"
              class="small-button"
              onClick={() => {
                controllerRef.current?.abort();
              }}
            >
              Stop
            </button>
          </div>
          <Progress progress={upload.progress} />
        </div>
      )}
      {error && (
        <p role="alert" class="error small">
          {error}
        </p>
      )}
      <input
        ref={inputRef}
        type="file"
        hidden
        aria-label="File to attach"
        onChange={(e) => {
          const input = e.currentTarget;
          const file = input.files?.[0];
          // So picking the same file again after an error still counts as a change.
          input.value = '';
          if (file) void add(file);
        }}
      />
      {!upload && (
        <button type="button" class="ghost add" disabled={busy} onClick={() => void pick()}>
          <Plus size={14} aria-hidden="true" /> Add file
        </button>
      )}
      <p class="muted small">Files are added and deleted right away, without saving.</p>
    </fieldset>
  );
}

const PHASES: Record<UploadProgress['phase'], string> = {
  reading: 'Reading…',
  encrypting: 'Encrypting…',
  uploading: 'Uploading…',
};

function Progress({ progress: { phase, loaded, total } }: { progress: UploadProgress }) {
  const sending = phase === 'uploading' && total > 0;
  // All sent, but the server still has to store it and answer.
  const finishing = sending && loaded >= total;
  const percent = sending ? Math.floor((loaded / total) * 100) : null;
  return (
    <>
      <progress
        aria-label="Upload progress"
        max={100}
        {...(percent === null || finishing ? {} : { value: percent })}
      />
      <span class="muted small">
        {finishing
          ? 'Finishing…'
          : percent === null
            ? PHASES[phase]
            : `${PHASES[phase]} ${String(percent)}%`}
      </span>
    </>
  );
}
