/**
 * Unsaved edits, for the full view (issue #15): a tab stays open, so switching items or closing
 * the tab must not drop an edit without asking. The open editor registers how to tell whether
 * it has changes; the full view checks before it leaves the editor, and the browser asks before
 * the tab closes.
 */

let current: (() => boolean) | null = null;

/** The editor is open; `dirty` says whether it has unsaved changes. Returns the cleanup. */
export function trackUnsaved(dirty: () => boolean): () => void {
  current = dirty;
  return () => {
    if (current === dirty) current = null;
  };
}

export function hasUnsaved(): boolean {
  return current?.() ?? false;
}

/** Ask the browser to confirm closing or reloading the tab while there are unsaved edits. */
export function guardUnload(): () => void {
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasUnsaved()) return;
    event.preventDefault();
    // Chrome before 119 (the minimum is 116) shows the prompt only when returnValue is set.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => {
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}
