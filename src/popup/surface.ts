/**
 * Which surface this page is: the toolbar popup, or the full view in a tab (issue #15). The
 * popup acts on the tab it opened over and closes when done. The full view stays open and has
 * no current-site context: it never fills, and offers copy and open instead.
 */
import { parseFullView, type FullViewParams } from '../shared/full-view';

/** The full view's params, or null in the popup and the other extension windows. */
export const fullView: FullViewParams | null = parseFullView(location.search);

export function isFullView(): boolean {
  return fullView !== null;
}

/** Close the popup after an action; the full view stays open. */
export function closePopup(): void {
  if (!fullView) window.close();
}
