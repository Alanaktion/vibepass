import {
  Building2,
  Folder,
  FolderCog,
  FolderX,
  KeyRound,
  Lock,
  RefreshCw,
  Settings,
  Star,
  Trash2,
  UserRound,
} from 'lucide-preact';
import type { LucideIcon } from 'lucide-preact';
import type { ComponentChildren } from 'preact';
import { sendMessage } from '../../shared/messaging';
import type { CipherType, FolderSummary, ScopeEntry } from '../../vault/types';
import { IconButton } from '../components/IconButton';
import { CATEGORIES } from '../components/ListControls';
import { usePopup } from '../context';
import { errorMessage } from '../lib';
import type { Detail } from './FullVault';

/** Which items the list shows. Folder `null` is items in no folder. */
export type Filter =
  | { kind: 'all' }
  | { kind: 'favorites' }
  | { kind: 'type'; type: CipherType }
  | { kind: 'folder'; id: string | null }
  /** `personal` or `org:<id>`, as in vault scopes (src/vault/scope.ts). */
  | { kind: 'vault'; id: string };

/** The panes the sidebar opens on the right. */
type Pane = 'generator' | 'trash' | 'settings' | 'folders';

function same(a: Filter, b: Filter): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Describe the filter for headings and empty lists, such as "Favorites" or "Banking". */
export function filterLabel(
  filter: Filter,
  folders: FolderSummary[],
  vaults: ScopeEntry[],
): string {
  switch (filter.kind) {
    case 'all':
      return 'All items';
    case 'favorites':
      return 'Favorites';
    case 'type':
      return CATEGORIES.find((c) => c.type === filter.type)?.label ?? 'Items';
    case 'folder':
      return filter.id === null
        ? 'No folder'
        : (folders.find((f) => f.id === filter.id)?.name ?? 'Folder');
    case 'vault':
      return vaults.find((v) => v.id === filter.id)?.name ?? 'Vault';
  }
}

interface Props {
  filter: Filter;
  onFilter: (filter: Filter) => void;
  folders: FolderSummary[];
  /** The vaults shown in this browser; listed only when there is more than one. */
  vaults: ScopeEntry[];
  detail: Detail['kind'];
  onPane: (pane: Pane) => void;
}

/** The full view's sidebar: categories, folders, vaults, and the tools the popup's bars hold. */
export function Sidebar({ filter, onFilter, folders, vaults, detail, onPane }: Props) {
  const ctx = usePopup();

  function entry(target: Filter, label: string, Icon: LucideIcon) {
    const current = same(filter, target);
    return (
      <li key={JSON.stringify(target)}>
        <button
          type="button"
          class="ghost nav-item"
          aria-current={current ? 'true' : undefined}
          onClick={() => {
            onFilter(target);
          }}
        >
          <Icon size={14} aria-hidden="true" />
          <span class="grow">{label}</span>
        </button>
      </li>
    );
  }

  return (
    <nav class="full-sidebar" aria-label="Vault">
      <Section title="Categories">
        {CATEGORIES.map(({ type, label, icon }) =>
          entry(type === null ? { kind: 'all' } : { kind: 'type', type }, label, icon),
        )}
        {entry({ kind: 'favorites' }, 'Favorites', Star)}
      </Section>
      <Section
        title="Folders"
        action={
          ctx.settings?.allowEdits ? (
            <IconButton
              icon={FolderCog}
              label="Manage folders"
              onClick={() => {
                onPane('folders');
              }}
            />
          ) : null
        }
      >
        {folders.map((f) => entry({ kind: 'folder', id: f.id }, f.name, Folder))}
        {entry({ kind: 'folder', id: null }, 'No folder', FolderX)}
      </Section>
      {vaults.length > 1 && (
        <Section title="Vaults">
          {vaults.map((v) =>
            entry({ kind: 'vault', id: v.id }, v.name, v.id === 'personal' ? UserRound : Building2),
          )}
        </Section>
      )}
      <Section title="Tools">
        <li>
          <button
            type="button"
            class="ghost nav-item"
            aria-current={detail === 'trash' ? 'true' : undefined}
            onClick={() => {
              onPane('trash');
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span class="grow">Trash</span>
          </button>
        </li>
        <li>
          <button
            type="button"
            class="ghost nav-item"
            aria-current={detail === 'generator' ? 'true' : undefined}
            onClick={() => {
              onPane('generator');
            }}
          >
            <KeyRound size={14} aria-hidden="true" />
            <span class="grow">Password generator</span>
          </button>
        </li>
      </Section>
      <footer class="row full-sidebar-bar">
        <IconButton
          icon={RefreshCw}
          label="Sync"
          title={
            ctx.status.lastSync
              ? `Sync · Last synced ${new Date(ctx.status.lastSync).toLocaleString()}`
              : 'Sync'
          }
          onClick={() => {
            sendMessage('vault:sync').then(ctx.onStatus, (e: unknown) => {
              ctx.toast(errorMessage(e, 'Sync failed'));
            });
          }}
        />
        <span class="grow" />
        <IconButton
          icon={Settings}
          label="Settings"
          onClick={() => {
            onPane('settings');
          }}
        />
        <IconButton
          icon={Lock}
          label="Lock"
          onClick={() => {
            void sendMessage('vault:lock').then(ctx.onStatus);
          }}
        />
      </footer>
    </nav>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class="nav-section">
      <h2 class="row nav-heading">
        <span class="grow">{title}</span>
        {action}
      </h2>
      <ul>{children}</ul>
    </section>
  );
}
