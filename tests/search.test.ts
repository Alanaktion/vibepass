import { describe, expect, it } from 'vitest';
import { createSearchIndex } from '../src/search';
import { CipherType, type CipherSummary } from '../src/vault/types';

const item = (
  id: string,
  name: string,
  uri: string,
  extra: Partial<CipherSummary> = {},
): CipherSummary => ({
  id,
  type: CipherType.Login,
  name,
  subtitle: null,
  uris: uri ? [{ uri, match: null }] : [],
  favorite: false,
  folderId: null,
  organizationId: null,
  collectionIds: [],
  hasTotp: false,
  reprompt: false,
  ...extra,
});

describe('quick find', () => {
  const items = [
    item('1', 'GitHub', 'https://github.com', { subtitle: 'octocat' }),
    item('2', 'Bank of Example', 'https://bank.example.com'),
    item('3', 'Example Mail', 'https://mail.example.com', { subtitle: 'me@example.com' }),
    item('4', 'Wi-Fi', '', { type: CipherType.SecureNote, favorite: true }),
  ];

  it('puts cards first for a payment form, with no query, and lists them by type', () => {
    const index = createSearchIndex();
    index.replaceAll([
      ...items,
      item('5', 'Work card', '', { type: CipherType.Card }),
      item('6', 'Home card', '', { type: CipherType.Card, favorite: true }),
      item('7', 'Me', '', { type: CipherType.Identity }),
    ]);
    const hits = index.search('', { url: 'https://github.com/', formTypes: [CipherType.Card] });
    expect(hits.slice(0, 3).map((i) => [i.id, Boolean(i.formMatch), i.siteMatch])).toEqual([
      ['6', true, false],
      ['5', true, false],
      ['1', false, true],
    ]);
    // Typing searches as usual.
    expect(index.search('work', { formTypes: [CipherType.Card] })[0]?.formMatch).toBeUndefined();
    expect(index.ofType(CipherType.Card).map((i) => i.id)).toEqual(['6', '5']);
    expect(index.ofType(CipherType.Identity).map((i) => i.id)).toEqual(['7']);
  });

  describe('category filter and sort', () => {
    const dated = [
      item('a', 'beta', 'https://beta.test', {
        creationDate: '2026-01-05T00:00:00Z',
        revisionDate: '2026-11-20T00:00:00Z',
      }),
      item('b', 'Alpha', 'https://alpha.test', {
        creationDate: '2025-06-01T00:00:00Z',
        revisionDate: '2026-02-01T00:00:00Z',
      }),
      item('c', 'item 10', '', {
        type: CipherType.SecureNote,
        creationDate: '2026-03-01T00:00:00Z',
        revisionDate: '2026-03-01T00:00:00Z',
      }),
      item('d', 'item 9', '', {
        type: CipherType.SecureNote,
        revisionDate: '2024-01-01T00:00:00Z',
      }),
      item('e', 'Gamma card', '', { type: CipherType.Card, favorite: true }),
    ];
    const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

    it('lists favorites, then by name, A to Z or Z to A', () => {
      const index = createSearchIndex();
      index.replaceAll(dated);
      expect(ids(index.search(''))).toEqual(['e', 'b', 'a', 'd', 'c']);
      expect(ids(index.search('', { sort: { by: 'title', descending: true } }))).toEqual([
        'e',
        'c',
        'd',
        'a',
        'b',
      ]);
    });

    it('shows only one type, for browsing and searching', () => {
      const index = createSearchIndex();
      index.replaceAll(dated);
      expect(ids(index.search('', { type: CipherType.SecureNote }))).toEqual(['d', 'c']);
      expect(ids(index.search('item', { type: CipherType.Login }))).toEqual([]);
      expect(ids(index.search('', { type: CipherType.Card }))).toEqual(['e']);
    });

    it('sorts by date modified or created, newest or oldest first, undated items as oldest', () => {
      const index = createSearchIndex();
      index.replaceAll(dated);
      expect(ids(index.search('', { sort: { by: 'modified', descending: true } }))).toEqual([
        'a',
        'c',
        'b',
        'd',
        'e',
      ]);
      // Created falls back to modified when the server didn't send it.
      expect(ids(index.search('', { sort: { by: 'created', descending: false } }))).toEqual([
        'e',
        'd',
        'b',
        'a',
        'c',
      ]);
      // A date sort orders search results too.
      expect(ids(index.search('item', { sort: { by: 'modified', descending: true } }))).toEqual([
        'c',
        'd',
      ]);
    });

    it('keeps items for the current site first in any order', () => {
      const index = createSearchIndex();
      index.replaceAll(dated);
      const hits = index.search('', {
        url: 'https://alpha.test/',
        sort: { by: 'modified', descending: true },
      });
      expect(ids(hits)).toEqual(['b', 'a', 'c', 'd', 'e']);
      expect(hits[0]?.siteMatch).toBe(true);
    });
  });

  describe('vault, folder, and favorites filters', () => {
    // 60 personal items sort before the org's, so the org's are past the first page of all items.
    const personal = Array.from({ length: 60 }, (_, i) =>
      item(`p${String(i)}`, `Aardvark ${String(i)}`, '', i === 59 ? { folderId: 'f1' } : {}),
    );
    const org = [
      item('o1', 'Zebra', 'https://zebra.test', { organizationId: 'org1', collectionIds: ['c1'] }),
      item('o2', 'Zulu', '', { organizationId: 'org1', favorite: true }),
    ];
    const index = createSearchIndex();
    index.replaceAll([...personal, ...org]);
    const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

    it('lists an organization past the first page of all items', () => {
      expect(ids(index.search('')).some((id) => id.startsWith('o'))).toBe(true); // favorite o2
      expect(ids(index.search('')).includes('o1')).toBe(false);
      expect(ids(index.search('', { vault: 'org:org1' }))).toEqual(['o2', 'o1']);
      expect(ids(index.search('ze', { vault: 'org:org1' }))).toEqual(['o1']);
      expect(index.search('', { vault: 'org:other' })).toEqual([]);
      const mine = index.search('', { vault: 'personal' });
      expect(mine.every((h) => h.organizationId === null)).toBe(true);
    });

    it('lists a folder or favorites past the first page', () => {
      expect(ids(index.search('', { folderId: 'f1' }))).toEqual(['p59']);
      expect(index.search('', { folderId: null }).some((h) => h.id === 'p59')).toBe(false);
      expect(ids(index.search('', { favorites: true }))).toEqual(['o2']);
    });
  });

  it('matches name, username, and website by prefix, case-insensitively', () => {
    const index = createSearchIndex();
    index.replaceAll(items);
    expect(index.search('git').map((i) => i.id)).toEqual(['1']);
    expect(index.search('OCTO').map((i) => i.id)).toEqual(['1']);
    expect(index.search('bank.example').map((i) => i.id)).toEqual(['2']);
  });

  it('tolerates typos in longer terms', () => {
    const index = createSearchIndex();
    index.replaceAll(items);
    expect(index.search('githib').map((i) => i.id)).toContain('1');
  });

  it('searches notes without returning them', () => {
    const index = createSearchIndex();
    index.replaceAll(items, new Map([['4', 'router password on the fridge']]));
    const hits = index.search('fridge');
    expect(hits.map((i) => i.id)).toEqual(['4']);
    expect(JSON.stringify(hits)).not.toContain('fridge');
  });

  it('puts items for the current site first', () => {
    const index = createSearchIndex();
    index.replaceAll(items);
    const all = index.search('', { url: 'https://mail.example.com/inbox' });
    // Exact host first, then same domain, then the rest (favorites first).
    expect(all.map((i) => i.id)).toEqual(['3', '2', '4', '1']);
    expect(all.map((i) => i.siteMatch)).toEqual([true, true, false, false]);

    const typed = index.search('example', { url: 'https://bank.example.com/' });
    expect(typed[0]!.id).toBe('2');
  });

  it('ranks the most specific domain match first', () => {
    const index = createSearchIndex();
    index.replaceAll([
      item('jkl', 'Jkl', 'https://jkl.example.com'),
      item('root', 'Root', 'https://example.com'),
      item('asdf', 'Asdf', 'https://asdf.example.com'),
      item('deep', 'Deep', 'https://x.asdf.example.com'),
      item('other', 'Other', 'https://other.test'),
    ]);
    const url = 'https://asdf.example.com/login';
    expect(index.search('', { url }).map((i) => i.id)).toEqual([
      'asdf',
      'root',
      'deep',
      'jkl',
      'other',
    ]);
    expect(index.matchesFor(url).map((i) => i.id)).toEqual(['asdf', 'root', 'deep', 'jkl']);
  });

  it('finds autofill matches for a page, best first', () => {
    const index = createSearchIndex();
    index.replaceAll(items);
    expect(index.matchesFor('https://mail.example.com/').map((i) => i.id)).toEqual(['3', '2']);
    expect(index.matchesFor('https://evil.test/')).toEqual([]);
  });

  it('forgets everything on clear', () => {
    const index = createSearchIndex();
    index.replaceAll(items);
    index.clear();
    expect(index.search('')).toEqual([]);
  });

  it('answers in under 100 ms on a 5,000-item vault', () => {
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];
    const big: CipherSummary[] = [];
    for (let i = 0; i < 5000; i++) {
      const word = words[i % words.length]!;
      big.push(
        item(
          String(i),
          `${word} account ${String(i)}`,
          `https://${word}${String(i % 700)}.example${String(i % 13)}.com/login`,
          {
            subtitle: `user${String(i)}@${word}.test`,
          },
        ),
      );
    }
    const index = createSearchIndex();
    const built = performance.now();
    index.replaceAll(big);
    const buildMs = performance.now() - built;

    const queries = ['', 'a', 'al', 'alpha', 'charli', 'user12', 'delta 4', 'example3', 'xyz'];
    const url = 'https://alpha14.example1.com/login';
    // Warm up once, as the popup's first keystroke would after unlock.
    index.search('warm', { url });
    let worst = 0;
    for (const query of queries) {
      const start = performance.now();
      index.search(query, { url });
      worst = Math.max(worst, performance.now() - start);
    }
    console.info(
      `search benchmark: build ${buildMs.toFixed(0)} ms, worst query ${worst.toFixed(1)} ms`,
    );
    expect(worst).toBeLessThan(100);
    expect(buildMs).toBeLessThan(2000);
  });
});
