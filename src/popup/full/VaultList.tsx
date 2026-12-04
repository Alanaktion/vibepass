import { FolderInput, Search, Star, StarOff, Trash2, X } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BulkRequest } from '../../shared/messages';
import type { ListView } from '../../storage/list-view';
import type { NewItemType } from '../../vault/draft';
import { displayHost } from '../../vault/uri';
import { CipherType, type FolderSummary, type SearchHit } from '../../vault/types';
import { copyField } from '../actions';
import { ItemIcon } from '../components/Dialogs';
import { IconButton } from '../components/IconButton';
import { ListControls } from '../components/ListControls';
import { Menu } from '../components/Menu';
import { NewItemMenu } from '../components/NewItemMenu';
import { usePopup } from '../context';
import { hasMod, iconUrl } from '../lib';
import type { Filter } from './Sidebar';

const TYPE_LABEL: Record<CipherType, string> = {
  [CipherType.Login]: 'Login',
  [CipherType.SecureNote]: 'Note',
  [CipherType.Card]: 'Card',
  [CipherType.Identity]: 'Identity',
  [CipherType.SshKey]: 'SSH key',
};

interface Props {
  items: SearchHit[];
  query: string;
  onQuery: (query: string) => void;
  filter: Filter;
  listView: ListView | null;
  onListView: (view: ListView) => void;
  /** The item open in the detail pane, highlighted in the list. */
  openId: string | null;
  onOpen: (id: string) => void;
  /** Start a new item; null when editing is off. */
  onNew: ((type: NewItemType) => void) | null;
  /** The checked items, or null when editing is off (no bulk actions). */
  checked: ReadonlySet<string> | null;
  onChecked: (checked: ReadonlySet<string>) => void;
  folders: FolderSummary[];
  busy: boolean;
  onBulk: (request: BulkRequest, done: string) => void;
}

/**
 * The full view's item list. Type to search; Up and Down move, Enter opens the item beside the
 * list, and Mod+C, Mod+Shift+C, Mod+Alt+C copy as in quick find. Checkboxes (Shift+click for a
 * range) pick items for the bulk actions bar.
 */
export function VaultList({
  items,
  query,
  onQuery,
  filter,
  listView,
  onListView,
  openId,
  onOpen,
  onNew,
  checked,
  onChecked,
  folders,
  busy,
  onBulk,
}: Props) {
  const ctx = usePopup();
  const { status, settings } = ctx;
  const [cursor, setCursor] = useState(0);
  const [anchor, setAnchor] = useState<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCursor(0);
    setAnchor(null);
  }, [query, filter]);

  useEffect(() => {
    listRef.current?.querySelector('[data-cursor="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const current = items[Math.min(cursor, items.length - 1)];

  function onKeyDown(e: KeyboardEvent) {
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((i) => Math.min(i + 1, items.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && current) {
      e.preventDefault();
      onOpen(current.id);
    } else if (e.code === 'KeyC' && hasMod(e) && current) {
      const hasSelection = input.selectionStart !== input.selectionEnd;
      if (!e.shiftKey && !e.altKey && hasSelection) return;
      e.preventDefault();
      void copyField(ctx, current, e.altKey ? 'totp' : e.shiftKey ? 'password' : 'username');
    } else if (e.key === 'Escape' && query !== '') {
      e.preventDefault();
      onQuery('');
    }
  }

  function toggle(index: number, range: boolean) {
    if (!checked) return;
    const item = items[index];
    if (!item) return;
    const next = new Set(checked);
    const on = !checked.has(item.id);
    if (range && anchor !== null) {
      const [from, to] = anchor < index ? [anchor, index] : [index, anchor];
      for (const i of items.slice(from, to + 1)) {
        if (on) next.add(i.id);
        else next.delete(i.id);
      }
    } else if (on) {
      next.add(item.id);
    } else {
      next.delete(item.id);
    }
    setAnchor(index);
    onChecked(next);
  }

  const ids = checked ? [...checked] : [];
  const allChecked = checked !== null && items.length > 0 && checked.size === items.length;
  const someChecked = checked !== null && checked.size > 0 && !allChecked;

  return (
    <section class="full-list" aria-label="Items">
      <header class="row search-bar">
        <div class="search-field grow">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search vault"
            aria-label="Search vault"
            aria-controls="full-results"
            aria-activedescendant={current ? `full-item-${current.id}` : undefined}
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
        {onNew && <NewItemMenu onNew={onNew} />}
      </header>
      <div class="row list-controls">
        {checked && (
          <input
            type="checkbox"
            class="check-all"
            aria-label={allChecked ? 'Clear selection' : 'Select all shown items'}
            title={allChecked ? 'Clear selection' : 'Select all shown items'}
            checked={allChecked}
            indeterminate={someChecked}
            disabled={items.length === 0}
            onChange={() => {
              onChecked(allChecked ? new Set() : new Set(items.map((i) => i.id)));
            }}
          />
        )}
        <span class="grow muted count">
          {checked && checked.size > 0
            ? `${String(checked.size)} selected`
            : items.length === 1
              ? '1 item'
              : `${String(items.length)} items`}
        </span>
        {listView && <ListControls view={listView} onChange={onListView} sortOnly />}
      </div>
      {checked && checked.size > 0 && (
        <div class="row bulk-bar" role="toolbar" aria-label="Selected items">
          <IconButton
            icon={Star}
            label="Add to favorites"
            disabled={busy}
            onClick={() => {
              onBulk({ action: 'favorite', ids }, 'Added to favorites:');
            }}
          />
          <IconButton
            icon={StarOff}
            label="Remove from favorites"
            disabled={busy}
            onClick={() => {
              onBulk({ action: 'unfavorite', ids }, 'Removed from favorites:');
            }}
          />
          <Menu
            label="Move to folder"
            align="start"
            trigger={(props) => (
              <IconButton icon={FolderInput} label="Move to folder" disabled={busy} {...props} />
            )}
          >
            {[{ id: null, name: 'No folder' }, ...folders].map((f) => (
              <button
                key={f.id ?? ''}
                type="button"
                role="menuitem"
                class="ghost"
                onClick={() => {
                  onBulk({ action: 'move', ids, folderId: f.id }, `Moved to ${f.name}:`);
                }}
              >
                {f.name}
              </button>
            ))}
          </Menu>
          <IconButton
            icon={Trash2}
            label="Move to trash"
            disabled={busy}
            onClick={() => {
              onBulk({ action: 'trash', ids }, 'Moved to the trash:');
            }}
          />
          <span class="grow" />
          <button
            type="button"
            class="link"
            onClick={() => {
              onChecked(new Set());
            }}
          >
            Clear
          </button>
        </div>
      )}
      {status.syncError && (
        <p role="alert" class="banner error">
          Sync failed: {status.syncError}
        </p>
      )}
      <ul class="results" id="full-results" role="listbox" aria-label="Results" ref={listRef}>
        {items.map((item, index) => {
          const host = displayHost(item.uris);
          const isOpen = item.id === openId;
          return (
            <li
              key={item.id}
              id={`full-item-${item.id}`}
              role="option"
              aria-selected={isOpen}
              data-cursor={item === current ? 'true' : undefined}
              class={item === current ? 'cursor' : undefined}
              onClick={() => {
                onOpen(item.id);
              }}
            >
              {checked && (
                <input
                  type="checkbox"
                  aria-label={`Select ${item.name}`}
                  checked={checked.has(item.id)}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(index, e.shiftKey);
                  }}
                  onKeyDown={(e) => {
                    // Space toggles natively; keep Enter from opening the row behind it.
                    e.stopPropagation();
                  }}
                />
              )}
              <ItemIcon
                name={item.name}
                src={settings?.useServerIcons ? iconUrl(status.serverUrl, host) : null}
              />
              <span class="text">
                <span class="name">
                  {item.name}
                  {item.favorite && (
                    <Star class="star" size={12} role="img" aria-label="Favorite" />
                  )}
                </span>
                <span class="muted">{item.subtitle ?? host ?? TYPE_LABEL[item.type]}</span>
              </span>
            </li>
          );
        })}
      </ul>
      {items.length === 0 && (
        <div class="empty">
          <p class="muted">{query ? `Nothing matches “${query}”` : 'Nothing here yet'}</p>
        </div>
      )}
    </section>
  );
}
