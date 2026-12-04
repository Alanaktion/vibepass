/**
 * The full view (issue #15): the popup's page opened as a tab, for managing the vault. It is
 * `popup/index.html?full=1`, optionally with a view to start on (`view=item&id=…`). It is a
 * browse and manage surface with no current-site context: the tab it was opened from changes
 * nothing, and it never fills (Alan, 2026-12-04).
 */

export const FULL_VIEW_PAGE = 'popup/index.html';

/** Where a full view starts. */
export type FullViewTarget =
  | { kind: 'list' }
  | { kind: 'item'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'settings' }
  | { kind: 'generator' }
  | { kind: 'trash' };

export interface FullViewParams {
  target: FullViewTarget;
}

/** Cipher ids are UUIDs; anything else in the URL is ignored rather than passed on. */
const ID = /^[0-9a-zA-Z-]{1,64}$/;

/** The page's query string for these params, starting with `?`. */
export function fullViewQuery(params: Partial<FullViewParams> = {}): string {
  const search = new URLSearchParams({ full: '1' });
  const target = params.target ?? { kind: 'list' };
  if (target.kind !== 'list') search.set('view', target.kind);
  if ('id' in target) search.set('id', target.id);
  return '?' + search.toString();
}

/** Read a full view's params from its query string, or null when the page is not a full view. */
export function parseFullView(query: string): FullViewParams | null {
  const search = new URLSearchParams(query);
  if (search.get('full') !== '1') return null;
  return { target: parseTarget(search) };
}

function parseTarget(search: URLSearchParams): FullViewTarget {
  const view = search.get('view');
  const id = search.get('id');
  switch (view) {
    case 'item':
    case 'edit':
      return id !== null && ID.test(id) ? { kind: view, id } : { kind: 'list' };
    case 'settings':
    case 'generator':
    case 'trash':
      return { kind: view };
    default:
      return { kind: 'list' };
  }
}
