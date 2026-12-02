import browser from '../shared/browser';
import { CipherType, type ListSort } from '../vault/types';

/**
 * How the popup's vault list is filtered and sorted, kept in `storage.local` so it survives the
 * popup closing. Holds no vault data.
 */
export interface ListView {
  /** Only items of this type, or every item when null. */
  type: CipherType | null;
  sort: ListSort;
}

export const DEFAULT_LIST_VIEW: ListView = { type: null, sort: { by: 'title', descending: false } };

const KEY = 'listView';
const TYPES = new Set<unknown>(Object.values(CipherType).filter((v) => typeof v === 'number'));
const SORT_KEYS = new Set<unknown>(['title', 'created', 'modified']);

/** Fall back to the default for anything unknown, so an old or bad value can't break the list. */
export function sanitizeListView(input: unknown): ListView {
  const value = (typeof input === 'object' && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const sort = (typeof value.sort === 'object' && value.sort !== null ? value.sort : {}) as Record<
    string,
    unknown
  >;
  return {
    type: TYPES.has(value.type) ? (value.type as CipherType) : null,
    sort: SORT_KEYS.has(sort.by)
      ? { by: sort.by as ListSort['by'], descending: sort.descending === true }
      : DEFAULT_LIST_VIEW.sort,
  };
}

export const listViewStore = {
  async load(): Promise<ListView> {
    return sanitizeListView((await browser.storage.local.get(KEY))[KEY]);
  },
  async save(view: ListView): Promise<void> {
    await browser.storage.local.set({ [KEY]: view });
  },
};
