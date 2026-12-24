import {
  ArrowLeft,
  Keyboard,
  Lock,
  LogOut,
  ShieldCheck,
  TextCursorInput,
  Vault,
} from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import browser from '../../shared/browser';
import { sendMessage } from '../../shared/messaging';
import type { Settings } from '../../storage/settings';
import { usePopup } from '../context';
import { errorMessage, withReprompt } from '../lib';
import { IconButton } from './IconButton';
import { AutofillSettings } from './AutofillSettings';
import { SecuritySettings, lockSummary } from './SecuritySettings';
import { VaultSettings } from './VaultSettings';
import { ShortcutSettings, useShortcuts } from './ShortcutSettings';
import { NavRow, SettingsGroup } from './SettingsControls';
import { scopeSummary, useScopes } from './ScopeSettings';

export type SettingsPage = 'autofill' | 'security' | 'vault' | 'shortcuts';

const TITLES: Record<SettingsPage, string> = {
  autofill: 'Autofill',
  security: 'Lock and unlock',
  vault: 'Vault',
  shortcuts: 'Keyboard shortcuts',
};

interface Props {
  /** The settings page to show; null for the list of pages. */
  page: SettingsPage | null;
  onPage: (page: SettingsPage | null) => void;
  onBack: () => void;
  onSettings: (settings: Settings) => void;
  onOpen: (view: 'folders' | 'trash') => void;
}

/** Saves a settings change in the worker and hands back the saved settings. */
export type SaveSettings = (patch: Partial<Settings>) => void;

export function SettingsView({ page, onPage, onBack, onSettings, onOpen }: Props) {
  const ctx = usePopup();
  const settings = ctx.settings;
  // The page we just came back from, so focus lands on its row again.
  const cameFromRef = useRef<SettingsPage | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // The page as of the last key press, so two quick Escapes leave the page and then settings.
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('.dialog')) return;
      e.preventDefault();
      const current = pageRef.current;
      if (current) {
        cameFromRef.current = current;
        pageRef.current = null;
        onPage(null);
      } else onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [onPage, onBack]);

  // Keyboard users land on the back button of a page, and on a page's row when coming back.
  useEffect(() => {
    const from = cameFromRef.current;
    cameFromRef.current = null;
    const target =
      !page && from
        ? listRef.current?.querySelector<HTMLElement>(`[data-page="${from}"]`)
        : document.querySelector<HTMLElement>('.settings > header button');
    target?.focus();
  }, [page]);

  const save: SaveSettings = (patch) => {
    withReprompt(ctx.askMasterPassword, (answer) =>
      sendMessage('settings:set', { ...patch, ...answer }),
    ).then(
      (saved) => {
        if (saved) onSettings(saved);
      },
      (e: unknown) => {
        ctx.toast(errorMessage(e, 'Could not save'));
      },
    );
  };

  const back = () => {
    if (page) {
      cameFromRef.current = page;
      onPage(null);
    } else onBack();
  };

  return (
    <main class="screen settings">
      <header class="row item-header">
        <IconButton icon={ArrowLeft} label={page ? 'Back to settings' : 'Back'} onClick={back} />
        <h1 class="grow title">{page ? TITLES[page] : 'Settings'}</h1>
      </header>
      {settings &&
        (page === 'autofill' ? (
          <AutofillSettings settings={settings} save={save} />
        ) : page === 'security' ? (
          <SecuritySettings settings={settings} save={save} />
        ) : page === 'vault' ? (
          <VaultSettings settings={settings} save={save} onOpen={onOpen} />
        ) : page === 'shortcuts' ? (
          <ShortcutSettings />
        ) : (
          <div ref={listRef}>
            <AccountCard />
            <SettingsGroup>
              <NavRow
                icon={TextCursorInput}
                label="Autofill"
                page="autofill"
                summary={autofillSummary(settings)}
                onClick={() => {
                  onPage('autofill');
                }}
              />
              <NavRow
                icon={ShieldCheck}
                label="Lock and unlock"
                page="security"
                summary={lockSummary(settings, ctx.status)}
                onClick={() => {
                  onPage('security');
                }}
              />
              <VaultRow
                settings={settings}
                onClick={() => {
                  onPage('vault');
                }}
              />
              <ShortcutsRow
                onClick={() => {
                  onPage('shortcuts');
                }}
              />
            </SettingsGroup>
            <p class="version muted">Vibepass {browser.runtime.getManifest().version}</p>
          </div>
        ))}
    </main>
  );
}

function VaultRow({ settings, onClick }: { settings: Settings; onClick: () => void }) {
  const [scopes] = useScopes();
  const editing = settings.allowEdits ? 'Editing on · Folders · Trash' : 'Editing off · Icons';
  const hidden = scopeSummary(scopes);
  return (
    <NavRow
      icon={Vault}
      label="Vault"
      page="vault"
      summary={hidden ? `${hidden} · Editing ${settings.allowEdits ? 'on' : 'off'}` : editing}
      onClick={onClick}
    />
  );
}

function ShortcutsRow({ onClick }: { onClick: () => void }) {
  const shortcuts = useShortcuts();
  const set = shortcuts?.filter((s) => s.shortcut).length;
  return (
    <NavRow
      icon={Keyboard}
      label="Keyboard shortcuts"
      page="shortcuts"
      summary={
        shortcuts === null
          ? 'Open Vibepass and fill from the keyboard'
          : `${String(set)} of ${String(shortcuts.length)} set · Keys inside Vibepass`
      }
      onClick={onClick}
    />
  );
}

function autofillSummary(settings: Settings): string {
  const kinds = [
    settings.inlineMenuLogins && 'passwords',
    settings.inlineMenuCards && 'cards',
    settings.inlineMenuIdentities && 'identities',
  ].filter((k): k is string => Boolean(k));
  const menu =
    settings.inlineMenu && kinds.length > 0
      ? kinds.join(', ').replace(/^./, (c) => c.toUpperCase())
      : 'No suggestions';
  return settings.autofillOnPageLoad ? `${menu} · Fills on page load` : menu;
}

/** Who is signed in where, when the vault last synced, and lock or log out. */
function AccountCard() {
  const ctx = usePopup();
  const { email, serverUrl, lastSync, liveSync } = ctx.status;
  const [busy, setBusy] = useState(false);

  async function logOut() {
    const ok = await ctx.confirm(
      `Log out of ${email ?? 'this account'}? Vibepass forgets this vault on this browser until you log in again with your master password.`,
      'Log out',
    );
    if (!ok) return;
    setBusy(true);
    sendMessage('vault:logout').then(ctx.onStatus, (e: unknown) => {
      setBusy(false);
      ctx.toast(errorMessage(e, 'Could not log out'));
    });
  }

  return (
    <section class="account-card">
      <div class="account-id">
        <span class="avatar" aria-hidden="true">
          {(email ?? '?').charAt(0).toUpperCase()}
        </span>
        <div class="text">
          <span class="name">{email}</span>
          <span class="muted small">{serverUrl ? hostOf(serverUrl) : ''}</span>
        </div>
      </div>
      {lastSync && (
        <p class="muted small" title={new Date(lastSync).toLocaleString()}>
          Synced {relativeTime(lastSync)}
          {liveSync && ' · Live updates on'}
        </p>
      )}
      <div class="row">
        <button
          type="button"
          class="secondary"
          onClick={() => {
            void sendMessage('vault:lock').then(ctx.onStatus);
          }}
        >
          <Lock size={14} aria-hidden="true" />
          Lock now
        </button>
        <button type="button" class="secondary" disabled={busy} onClick={() => void logOut()}>
          <LogOut size={14} aria-hidden="true" />
          Log out
        </button>
      </div>
    </section>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function relativeTime(iso: string, now = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86400), 'day');
}
