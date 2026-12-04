import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { fullViewQuery, parseFullView, type FullViewTarget } from '../../shared/full-view';
import type { BulkRequest } from '../../shared/messages';
import { sendMessage } from '../../shared/messaging';
import type { ListView } from '../../storage/list-view';
import type { Settings } from '../../storage/settings';
import type { NewItemType } from '../../vault/draft';
import { CipherType, type FolderSummary, type ScopeEntry, type SearchHit } from '../../vault/types';
import { EditView } from '../components/EditView';
import { FoldersView } from '../components/FoldersView';
import { GeneratorView } from '../components/GeneratorView';
import { ItemView } from '../components/ItemView';
import { SettingsView, type SettingsPage } from '../components/SettingsView';
import { TrashView } from '../components/TrashView';
import { usePopup } from '../context';
import { errorMessage } from '../lib';
import { guardUnload, hasUnsaved } from '../unsaved';
import { Sidebar, type Filter } from './Sidebar';
import { VaultList } from './VaultList';

/** What the right-hand pane shows. */
export type Detail =
  | { kind: 'none' }
  | { kind: 'item'; id: string }
  | { kind: 'edit'; id: string | null; type: NewItemType }
  | { kind: 'settings'; page: SettingsPage | null }
  | { kind: 'generator' }
  | { kind: 'folders' }
  | { kind: 'trash' };

/** The pane the URL names, read when the vault shows (after an unlock too). */
function initialDetail(): Detail {
  const target = parseFullView(location.search)?.target ?? { kind: 'list' };
  switch (target.kind) {
    case 'item':
      return { kind: 'item', id: target.id };
    case 'edit':
      return { kind: 'edit', id: target.id, type: CipherType.Login };
    case 'settings':
      return { kind: 'settings', page: null };
    case 'generator':
    case 'trash':
      return { kind: target.kind };
    case 'list':
      return { kind: 'none' };
  }
}

/** The URL for a pane, so a reload or bookmark comes back to it (a new item can't). */
function targetOf(detail: Detail): FullViewTarget {
  switch (detail.kind) {
    case 'item':
      return { kind: 'item', id: detail.id };
    case 'edit':
      return detail.id === null ? { kind: 'list' } : { kind: 'edit', id: detail.id };
    case 'settings':
    case 'folders':
      return { kind: 'settings' };
    case 'generator':
    case 'trash':
      return { kind: detail.kind };
    case 'none':
      return { kind: 'list' };
  }
}

function matches(filter: Filter, item: SearchHit): boolean {
  switch (filter.kind) {
    case 'all':
    case 'type':
      return true;
    case 'favorites':
      return item.favorite;
    case 'folder':
      return item.folderId === filter.id;
    case 'vault':
      return filter.id === 'personal'
        ? item.organizationId === null
        : `org:${item.organizationId ?? ''}` === filter.id;
  }
}

interface Props {
  listView: ListView | null;
  onListView: (view: ListView) => void;
  onSettings: (settings: Settings) => void;
}

/**
 * The full view's vault (issue #15): sidebar, list, and the open item side by side. A browse
 * and manage surface: no current-site suggestions and no fill. Selecting items with their
 * checkboxes offers bulk favorite, move, and trash.
 */
export function FullVault({ listView, onListView, onSettings }: Props) {
  const ctx = usePopup();
  const { status, settings } = ctx;
  const [filter, setFilter] = useState<Filter>({ kind: 'all' });
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchHit[]>([]);
  const [detail, setDetail] = useState<Detail>(initialDetail);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [folders, setFolders] = useState<FolderSummary[]>([]);
  const [vaults, setVaults] = useState<ScopeEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const editing = settings?.allowEdits === true;

  useEffect(guardUnload, []);

  useEffect(() => {
    if (!listView) return;
    let cancelled = false;
    sendMessage('vault:search', {
      query,
      ...(filter.kind === 'type' ? { type: filter.type } : {}),
      sort: listView.sort,
    }).then(
      (items) => {
        if (!cancelled) setResults(items);
      },
      () => {
        if (!cancelled) setResults([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [query, filter, listView, status.version]);

  useEffect(() => {
    sendMessage('vault:folders').then(setFolders, () => undefined);
    sendMessage('vault:scopes').then(
      (view) => {
        setVaults(view.scopes.filter((s) => s.enabled));
      },
      () => undefined,
    );
  }, [status.version]);

  const shown = useMemo(() => results.filter((item) => matches(filter, item)), [results, filter]);

  // Selection is of what's shown: items filtered out or gone from the vault drop out of it.
  useEffect(() => {
    setChecked((previous) => {
      if (previous.size === 0) return previous;
      const ids = new Set(shown.map((i) => i.id));
      const next = new Set([...previous].filter((id) => ids.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [shown]);

  /** Show something else in the detail pane, after asking about unsaved edits. */
  const go = useCallback(
    async (next: Detail): Promise<boolean> => {
      if (hasUnsaved() && !(await ctx.confirm('Discard your changes?', 'Discard'))) return false;
      setDetail(next);
      history.replaceState(null, '', fullViewQuery({ target: targetOf(next) }));
      return true;
    },
    [ctx],
  );

  const close = useCallback(() => void go({ kind: 'none' }), [go]);
  const open = useCallback((id: string) => void go({ kind: 'item', id }), [go]);
  const edit = useCallback(
    (id: string) => void go({ kind: 'edit', id, type: CipherType.Login }),
    [go],
  );

  async function bulk(request: BulkRequest, done: string) {
    const count = request.ids.length;
    const items = count === 1 ? '1 item' : `${String(count)} items`;
    if (
      request.action === 'trash' &&
      !(await ctx.confirm(`Move ${items} to the trash?`, 'Move to trash'))
    ) {
      return;
    }
    setBusy(true);
    try {
      const result = await sendMessage('vault:bulk', request);
      // Keep the ones that failed selected, so trying again is one click.
      setChecked(new Set(result.failed.map((f) => f.id)));
      const first = result.failed[0];
      if (first) {
        ctx.toast(
          `${String(result.done.length)} of ${String(count)} changed. ${String(result.failed.length)} could not be: ${first.error}`,
        );
      } else {
        ctx.toast(`${done} ${items}`);
      }
      if (request.action === 'trash' && detail.kind === 'item' && result.done.includes(detail.id)) {
        setDetail({ kind: 'none' });
        history.replaceState(null, '', fullViewQuery());
      }
    } catch (error) {
      ctx.toast(errorMessage(error, 'Could not change the items'));
    } finally {
      setBusy(false);
    }
  }

  let pane;
  switch (detail.kind) {
    case 'none':
      pane = (
        <div class="full-empty muted">
          <p>
            {shown.length === 1 ? '1 item' : `${String(shown.length)} items`}. Choose one to see it
            here.
          </p>
        </div>
      );
      break;
    case 'item':
      pane = <ItemView id={detail.id} onBack={close} onEdit={edit} onOpen={open} embedded />;
      break;
    case 'edit': {
      const id = detail.id;
      pane = (
        <EditView
          key={id ?? `new-${String(detail.type)}`}
          id={id}
          type={detail.type}
          onSaved={open}
          onCancel={() => {
            if (id) open(id);
            else close();
          }}
        />
      );
      break;
    }
    case 'settings':
      pane = (
        <SettingsView
          page={detail.page}
          onPage={(page) => void go({ kind: 'settings', page })}
          onBack={close}
          onSettings={onSettings}
          onOpen={(kind) => void go({ kind })}
        />
      );
      break;
    case 'generator':
      pane = <GeneratorView onBack={close} />;
      break;
    case 'folders':
      pane = <FoldersView onBack={close} />;
      break;
    case 'trash':
      pane = <TrashView onBack={close} onOpen={open} />;
      break;
  }

  return (
    <div class="full-layout">
      <Sidebar
        filter={filter}
        onFilter={(next) => {
          setFilter(next);
          setChecked(new Set());
        }}
        folders={folders}
        vaults={vaults}
        detail={detail.kind}
        onPane={(kind) => void go(kind === 'settings' ? { kind, page: null } : { kind })}
      />
      <VaultList
        items={shown}
        query={query}
        onQuery={setQuery}
        filter={filter}
        listView={listView}
        onListView={onListView}
        openId={detail.kind === 'item' || detail.kind === 'edit' ? detail.id : null}
        onOpen={open}
        onNew={editing ? (type: NewItemType) => void go({ kind: 'edit', id: null, type }) : null}
        checked={editing ? checked : null}
        onChecked={setChecked}
        folders={folders}
        busy={busy}
        onBulk={(request, done) => void bulk(request, done)}
      />
      <div class="full-detail">{pane}</div>
    </div>
  );
}
