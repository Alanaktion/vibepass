import { KeyRound, Lock, Maximize2, RefreshCw, Search, Settings, Star, X } from 'lucide-preact';
import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { sendMessage } from '../../shared/messaging';
import type { ListView } from '../../storage/list-view';
import type { NewItemType } from '../../vault/draft';
import { displayHost } from '../../vault/uri';
import { CipherType, type ListSortKey, type SearchHit } from '../../vault/types';
import { copyField, fillItem, openFullView, signIn } from '../actions';
import { isFullView } from '../surface';
import { usePopup } from '../context';
import { canFillItem, hasMod, iconUrl, modLabel } from '../lib';
import { ItemIcon } from './Dialogs';
import { IconButton } from './IconButton';
import { categoryNoun, ListControls } from './ListControls';
import { NewItemMenu } from './NewItemMenu';

interface Props {
  onOpen: (id: string) => void;
  onSettings: () => void;
  /** Start a new item (only offered when editing is turned on). */
  onNew: (type: NewItemType) => void;
  onGenerator: () => void;
  /** Keeps the query when coming back from an item. */
  query: string;
  onQuery: (query: string) => void;
  /** The saved category filter and sort; null until loaded. */
  listView: ListView | null;
  onListView: (view: ListView) => void;
}

const TYPE_LABEL: Record<CipherType, string> = {
  [CipherType.Login]: 'Login',
  [CipherType.SecureNote]: 'Note',
  [CipherType.Card]: 'Card',
  [CipherType.Identity]: 'Identity',
  [CipherType.SshKey]: 'SSH key',
};

/**
 * Quick find. Type to search; items saved for the current site come first.
 * Up and Down move, Enter fills (or opens items that can't be filled), Shift+Enter or Right
 * opens the item, and Mod+C, Mod+Shift+C, Mod+Alt+C copy the username, password, and
 * one-time password.
 */
export function QuickFind({
  onOpen,
  onSettings,
  onNew,
  onGenerator,
  query,
  onQuery,
  listView,
  onListView,
}: Props) {
  const ctx = usePopup();
  const { status, tab, settings, pageForms } = ctx;
  const [results, setResults] = useState<SearchHit[]>([]);
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Wait for the saved filter and sort, so the list doesn't load twice.
    if (!listView) return;
    let cancelled = false;
    const formTypes = [
      ...(pageForms?.card ? [CipherType.Card] : []),
      ...(pageForms?.identity ? [CipherType.Identity] : []),
    ];
    const request = {
      query,
      ...(tab?.url ? { url: tab.url } : {}),
      ...(formTypes.length ? { formTypes } : {}),
      ...(listView.type === null ? {} : { type: listView.type }),
      sort: listView.sort,
    };
    sendMessage('vault:search', request).then(
      (items) => {
        if (cancelled) return;
        setResults(items);
        setSelected(0);
      },
      () => {
        if (!cancelled) setResults([]);
      },
    );
    return () => {
      cancelled = true;
    };
    // Re-run when a sync changes the vault, not only when the query changes.
  }, [query, tab?.url, status.version, pageForms?.card, pageForms?.identity, listView]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const current = results[selected];

  // A "Sign in with" login can always sign in: it opens its site when the tab is elsewhere.
  const canFill = (item: SearchHit) =>
    item.providerOnly === true || canFillItem(item.type, tab, pageForms);

  function fill(item: SearchHit) {
    if (item.providerOnly) void signIn(ctx, item.id);
    else void fillItem(ctx, item.id);
  }

  function primary(item: SearchHit) {
    if (canFill(item)) fill(item);
    else onOpen(item.id);
  }

  function onKeyDown(e: KeyboardEvent) {
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && current) {
      e.preventDefault();
      if (e.shiftKey) onOpen(current.id);
      else primary(current);
    } else if (
      e.key === 'ArrowRight' &&
      current &&
      input.selectionStart === input.value.length &&
      input.selectionEnd === input.value.length
    ) {
      e.preventDefault();
      onOpen(current.id);
    } else if (e.code === 'KeyC' && hasMod(e) && current) {
      // Plain Mod+C still copies selected search text.
      const hasSelection = input.selectionStart !== input.selectionEnd;
      if (!e.shiftKey && !e.altKey && hasSelection) return;
      e.preventDefault();
      void copyField(ctx, current, e.altKey ? 'totp' : e.shiftKey ? 'password' : 'username');
    } else if (e.key === 'Escape' && query !== '') {
      e.preventDefault();
      onQuery('');
    }
  }

  const formCount = results.filter((r) => r.formMatch).length;
  const siteCount = results.filter((r) => r.siteMatch).length;
  const sharedCount = results.filter((r) => r.sharedSite).length;
  const host = tab?.url ? safeHost(tab.url) : null;
  const mod = modLabel();
  const sortBy = listView?.sort.by ?? 'title';
  const dateSort = sortBy === 'title' ? null : sortBy;
  const noun = categoryNoun(listView?.type ?? null);

  return (
    <main class="screen quick">
      <header class="row search-bar">
        <div class="search-field grow">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search vault"
            aria-label="Search vault"
            aria-controls="results"
            aria-activedescendant={current ? `item-${current.id}` : undefined}
            value={query}
            onInput={(e) => {
              onQuery(e.currentTarget.value);
            }}
            onKeyDown={onKeyDown}
            autoFocus
          />
          {query !== '' && (
            <button
              type="button"
              class="clear"
              aria-label="Clear search"
              title="Clear search (Esc)"
              tabIndex={-1}
              onClick={() => {
                onQuery('');
                searchRef.current?.focus();
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
        {settings?.allowEdits && <NewItemMenu onNew={onNew} />}
      </header>
      {listView && <ListControls view={listView} onChange={onListView} />}
      {status.syncError && (
        <p role="alert" class="banner error">
          Sync failed: {status.syncError}
        </p>
      )}
      <ul class="results" id="results" role="listbox" aria-label="Results" ref={listRef}>
        {results.map((item, index) => {
          const suggested = formCount + siteCount + sharedCount;
          const month = dateSort && index >= suggested ? monthOf(item, dateSort) : null;
          const previous = results[index - 1];
          const previousMonth =
            dateSort && previous && index > suggested ? monthOf(previous, dateSort) : null;
          const header =
            index === 0 && item.formMatch
              ? 'Suggested for this form'
              : index === formCount && item.siteMatch
                ? `Suggested for ${host ?? 'this site'}`
                : index === formCount + siteCount && item.sharedSite
                  ? `Saved for sites that share ${host ?? 'this site'}’s sign-in`
                  : month !== null
                    ? month !== previousMonth
                      ? month
                      : null
                    : index === suggested && suggested > 0
                      ? `All ${noun}`
                      : null;
          const itemHost = displayHost(item.uris);
          return (
            <Fragment key={item.id}>
              {header && (
                <li class="group" role="presentation">
                  {header}
                </li>
              )}
              <li
                id={`item-${item.id}`}
                role="option"
                aria-selected={index === selected}
                class={index === selected ? 'selected' : undefined}
                onMouseMove={() => {
                  if (index !== selected) setSelected(index);
                }}
                onClick={() => {
                  onOpen(item.id);
                }}
              >
                <ItemIcon
                  name={item.name}
                  src={settings?.useServerIcons ? iconUrl(status.serverUrl, itemHost) : null}
                />
                <span class="text">
                  <span class="name">
                    {item.name}
                    {item.favorite && (
                      <Star class="star" size={12} role="img" aria-label="Favorite" />
                    )}
                  </span>
                  <span class="muted">{item.subtitle ?? itemHost ?? TYPE_LABEL[item.type]}</span>
                </span>
                {canFill(item) && index === selected && (
                  <button
                    type="button"
                    class="fill"
                    onClick={(e) => {
                      e.stopPropagation();
                      fill(item);
                    }}
                  >
                    {item.providerOnly ? 'Sign in' : 'Fill'}
                  </button>
                )}
              </li>
            </Fragment>
          );
        })}
      </ul>
      {results.length === 0 && (
        <div class="empty">
          <p class="muted">
            {query
              ? `No ${noun} match “${query}”`
              : listView?.type
                ? `No ${noun} yet`
                : 'Your vault is empty'}
          </p>
          {settings?.allowEdits && (
            <div class="row center wrap">
              <button
                type="button"
                class="ghost"
                onClick={() => {
                  onNew(CipherType.Login);
                }}
              >
                New login
              </button>
              <button
                type="button"
                class="ghost"
                onClick={() => {
                  onNew(CipherType.SecureNote);
                }}
              >
                New note
              </button>
              <button
                type="button"
                class="ghost"
                onClick={() => {
                  onNew(CipherType.Card);
                }}
              >
                New card
              </button>
              <button
                type="button"
                class="ghost"
                onClick={() => {
                  onNew(CipherType.Identity);
                }}
              >
                New identity
              </button>
            </div>
          )}
        </div>
      )}
      <footer class="row bottombar">
        <IconButton icon={KeyRound} label="Password generator" onClick={onGenerator} />
        <IconButton
          icon={RefreshCw}
          label="Sync"
          title={
            status.lastSync
              ? `Sync · Last synced ${new Date(status.lastSync).toLocaleString()}`
              : 'Sync'
          }
          onClick={() => {
            sendMessage('vault:sync').then(ctx.onStatus, (e: unknown) => {
              ctx.toast(e instanceof Error ? e.message : 'Sync failed');
            });
          }}
        />
        <span
          class="grow hints muted"
          title={`Enter fills · Shift+Enter opens · ${mod}C copies the username · ${mod}Shift+C the password · ${mod}Alt+C the one-time password`}
        >
          ↵ fill · ⇧↵ open · {mod}C copy
        </span>
        {!isFullView() && (
          <IconButton
            icon={Maximize2}
            label="Open full view"
            onClick={() => {
              openFullView(ctx);
            }}
          />
        )}
        <IconButton icon={Settings} label="Settings" onClick={onSettings} />
        <IconButton
          icon={Lock}
          label="Lock"
          onClick={() => {
            void sendMessage('vault:lock').then(ctx.onStatus);
          }}
        />
      </footer>
    </main>
  );
}

const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

/** The month heading for an item in a date-sorted list, such as "November 2026". */
function monthOf(item: SearchHit, by: ListSortKey): string {
  const value = by === 'created' ? (item.creationDate ?? item.revisionDate) : item.revisionDate;
  const time = value ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? 'No date' : monthFormat.format(time);
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
