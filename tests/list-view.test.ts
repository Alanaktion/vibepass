import { describe, expect, it } from 'vitest';
import { DEFAULT_LIST_VIEW, listViewStore, sanitizeListView } from '../src/storage/list-view';
import { CipherType } from '../src/vault/types';

describe('list view', () => {
  it('keeps a valid filter and sort', () => {
    const view = { type: CipherType.Card, sort: { by: 'modified', descending: true } };
    expect(sanitizeListView(view)).toEqual(view);
  });

  it('falls back to the default for unknown values', () => {
    expect(sanitizeListView(undefined)).toEqual(DEFAULT_LIST_VIEW);
    expect(sanitizeListView({ type: 42, sort: { by: 'size', descending: true } })).toEqual(
      DEFAULT_LIST_VIEW,
    );
    expect(sanitizeListView({ type: '1', sort: { by: 'created', descending: 'yes' } })).toEqual({
      type: null,
      sort: { by: 'created', descending: false },
    });
  });

  it('round-trips through storage', async () => {
    const view = { type: CipherType.Login, sort: { by: 'created' as const, descending: false } };
    await listViewStore.save(view);
    expect(await listViewStore.load()).toEqual(view);
  });
});
