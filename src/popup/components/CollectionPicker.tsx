import { useState } from 'preact/hooks';
import { sendMessage } from '../../shared/messaging';
import type { CipherDetail, SaveCollection, SaveTarget } from '../../vault/types';
import { errorMessage } from '../lib';

/**
 * Checkboxes for an organization's collections: the ones the user can add items to, plus the
 * ones the item is already in. Those they can't take it out of are shown locked.
 */
export function CollectionChecks({
  collections,
  saved,
  selected,
  disabled = false,
  onChange,
}: {
  collections: SaveCollection[];
  /** The collections the item is in now. */
  saved: string[];
  selected: string[];
  disabled?: boolean;
  onChange: (collectionIds: string[]) => void;
}) {
  const shown = collections.filter((c) => !c.readOnly || saved.includes(c.id));
  return (
    <fieldset>
      <legend>Collections</legend>
      {shown.map((c) => (
        <label class="check" key={c.id}>
          <input
            type="checkbox"
            checked={selected.includes(c.id)}
            disabled={disabled || c.readOnly || (c.noRemove && saved.includes(c.id))}
            onChange={(e) => {
              onChange(
                e.currentTarget.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id),
              );
            }}
          />
          {c.name}
        </label>
      ))}
    </fieldset>
  );
}

/** Change an organization item's collections from the item view (issue #5). */
export function CollectionsDialog({
  item,
  target,
  toggled,
  onToggle,
  onClose,
  onSaved,
}: {
  item: CipherDetail;
  target: SaveTarget;
  /**
   * The collections the user has switched on or off. Kept by the item view and applied to the
   * item as it is now, so a sync while the dialog is open loses nothing on either side.
   */
  toggled: string[];
  onToggle: (collectionIds: string[]) => void;
  onClose: () => void;
  /** `visible` is false when the item is now only in collections the user can't see. */
  onSaved: (visible: boolean) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const selected = [
    ...item.collectionIds.filter((id) => !toggled.includes(id)),
    ...toggled.filter((id) => !item.collectionIds.includes(id)),
  ];

  async function save() {
    if (selected.length === 0) {
      setError('An organization item has to stay in at least one collection');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { visible } = await sendMessage('vault:set-collections', {
        id: item.id,
        collectionIds: selected,
      });
      onSaved(visible);
    } catch (e) {
      setError(errorMessage(e, 'Could not change the collections'));
      setBusy(false);
    }
  }

  return (
    <div class="dialog-backdrop">
      <div
        class="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Change collections"
        ref={(el) => {
          // Start on the first collection that can change, or on Cancel when none can.
          if (el && !el.contains(document.activeElement)) {
            el.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)')?.focus();
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            keepFocusInside(e, e.currentTarget);
            return;
          }
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          if (!busy) onClose();
        }}
      >
        <form
          class="stack form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <p>Everyone who can see a collection in {target.name} can see the items in it.</p>
          <div class="collection-list">
            <CollectionChecks
              collections={target.collections}
              saved={item.collectionIds}
              selected={selected}
              disabled={busy}
              onChange={(ids) => {
                onToggle([
                  ...item.collectionIds.filter((id) => !ids.includes(id)),
                  ...ids.filter((id) => !item.collectionIds.includes(id)),
                ]);
                setError(null);
              }}
            />
          </div>
          {error && (
            <p role="alert" class="error">
              {error}
            </p>
          )}
          <div class="row end">
            <button type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="primary" disabled={busy || toggled.length === 0}>
              Save
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Tab past the last control in a dialog goes to the first one, and the other way round. */
function keepFocusInside(e: KeyboardEvent, dialog: HTMLElement) {
  const controls = dialog.querySelectorAll<HTMLElement>(
    'input:not(:disabled), button:not(:disabled)',
  );
  const edge = e.shiftKey ? controls[0] : controls[controls.length - 1];
  const next = e.shiftKey ? controls[controls.length - 1] : controls[0];
  if (document.activeElement !== edge) return;
  e.preventDefault();
  next?.focus();
}
