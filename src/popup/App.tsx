import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import browser from '../shared/browser';
import { isStatusEvent, type VaultStatus } from '../shared/messages';
import { sendMessage } from '../shared/messaging';
import { DEFAULT_LIST_VIEW, listViewStore, type ListView } from '../storage/list-view';
import type { Settings } from '../storage/settings';
import { Ctx, type PageForms, type PopupContext } from './context';
import { Dialog, Toast, type DialogRequest } from './components/Dialogs';
import { EditView } from './components/EditView';
import { FoldersView } from './components/FoldersView';
import { GeneratorView } from './components/GeneratorView';
import { ItemView } from './components/ItemView';
import { LockScreen } from './components/LockScreen';
import { QuickFind } from './components/QuickFind';
import { SettingsView, type SettingsPage } from './components/SettingsView';
import { SetupScreen } from './components/SetupScreen';
import { TrashView } from './components/TrashView';
import type { NewItemType } from '../vault/draft';
import { CipherType } from '../vault/types';
import { activeTab, modLabel, type ActiveTab, type RepromptAnswer } from './lib';
import { FullVault } from './full/FullVault';
import { isFullView } from './surface';

type View =
  | { kind: 'list' }
  | { kind: 'item'; id: string }
  | { kind: 'settings'; page: SettingsPage | null }
  | { kind: 'edit'; id: string | null; type: NewItemType }
  | { kind: 'generator' }
  | { kind: 'folders' }
  | { kind: 'trash' };

/** One surface: setup, unlock, quick find, item, or settings, depending on vault state. */
export function App() {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const [pageForms, setPageForms] = useState<PageForms | null>(null);
  const [view, setView] = useState<View>({ kind: 'list' });
  const [showTour, setShowTour] = useState(false);
  const [query, setQuery] = useState('');
  const [listView, setListView] = useState<ListView | null>(null);
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [toast, setToast] = useState<{ message: string; at: number } | null>(null);

  useEffect(() => {
    sendMessage('vault:status').then(setStatus, (e: unknown) => {
      setError(e instanceof Error ? e.message : 'Could not reach the background worker');
    });
    sendMessage('settings:get').then(setSettings, () => undefined);
    listViewStore.load().then(setListView, () => {
      setListView(DEFAULT_LIST_VIEW);
    });
    void activeTab().then(setTab);
    // The worker broadcasts status changes (auto-lock, background sync) to open popups.
    const listener = (message: unknown) => {
      if (isStatusEvent(message)) setStatus(message.payload);
      return undefined;
    };
    browser.runtime.onMessage.addListener(listener);
    return () => {
      browser.runtime.onMessage.removeListener(listener);
    };
  }, []);

  // Ask the page once it's unlocked whether it has a card or address form to suggest items for.
  const unlocked = status?.state === 'unlocked';
  useEffect(() => {
    if (!unlocked || !tab?.url) return;
    let cancelled = false;
    sendMessage('autofill:inspect', { tabId: tab.id }).then(
      ({ card, identity }) => {
        if (!cancelled) setPageForms({ card, identity });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [unlocked, tab]);

  useEffect(() => {
    if (status && status.state !== 'unlocked') {
      setView({ kind: 'list' });
      setDialog(null);
    }
  }, [status]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => {
      setToast(null);
    }, 2500);
    return () => {
      clearTimeout(timer);
    };
  }, [toast]);

  const showToast = useCallback((message: string) => {
    setToast({ message, at: Date.now() });
  }, []);

  const askPassword = useCallback(
    (error?: string) =>
      new Promise<RepromptAnswer | null>((resolve) => {
        setDialog({ kind: 'password', resolve, ...(error === undefined ? {} : { error }) });
      }),
    [],
  );

  const askMasterPassword = useCallback(
    (error?: string) =>
      new Promise<{ masterPassword: string } | null>((resolve) => {
        setDialog({ kind: 'master-password', resolve, ...(error === undefined ? {} : { error }) });
      }),
    [],
  );

  const ctx = useMemo<PopupContext | null>(
    () =>
      status && {
        status,
        onStatus: setStatus,
        settings,
        tab,
        pageForms,
        toast: showToast,
        askPassword,
        askMasterPassword,
        confirm: (message, confirmLabel) =>
          new Promise<boolean>((resolve) => {
            setDialog({ kind: 'confirm', message, confirmLabel, resolve });
          }),
      },
    [status, settings, tab, pageForms, showToast, askPassword, askMasterPassword],
  );

  const back = useCallback(() => {
    setView({ kind: 'list' });
  }, []);
  const toSettings = useCallback(() => {
    setView({ kind: 'settings', page: null });
  }, []);
  const toVaultSettings = useCallback(() => {
    setView({ kind: 'settings', page: 'vault' });
  }, []);
  const toSettingsPage = useCallback((page: SettingsPage | null) => {
    setView({ kind: 'settings', page });
  }, []);
  const open = useCallback((id: string) => {
    setView({ kind: 'item', id });
  }, []);
  const edit = useCallback((id: string) => {
    setView({ kind: 'edit', id, type: CipherType.Login });
  }, []);

  if (error)
    return (
      <main class="screen">
        <p role="alert" class="error">
          {error}
        </p>
      </main>
    );
  if (!status || !ctx) return <main class="screen" aria-busy="true" />;

  let screen;
  switch (status.state) {
    case 'logged-out':
      screen = (
        <SetupScreen
          onStatus={(next) => {
            setShowTour(next.state === 'unlocked');
            setStatus(next);
          }}
        />
      );
      break;
    case 'locked':
      screen = <LockScreen status={status} onStatus={setStatus} />;
      break;
    case 'unlocked':
      // The full view lays out list and item side by side (issue #15).
      if (isFullView()) {
        screen = (
          <FullVault
            listView={listView}
            onListView={(next) => {
              setListView(next);
              void listViewStore.save(next).catch(() => undefined);
            }}
            onSettings={setSettings}
          />
        );
        break;
      }
      switch (view.kind) {
        case 'item':
          screen = <ItemView id={view.id} onBack={back} onEdit={edit} onOpen={open} />;
          break;
        case 'edit':
          screen = (
            <EditView
              id={view.id}
              type={view.type}
              onSaved={open}
              onCancel={() => {
                if (view.id) open(view.id);
                else back();
              }}
            />
          );
          break;
        case 'settings':
          screen = (
            <SettingsView
              page={view.page}
              onPage={toSettingsPage}
              onBack={back}
              onSettings={setSettings}
              onOpen={(kind) => {
                setView({ kind });
              }}
            />
          );
          break;
        case 'generator':
          screen = <GeneratorView onBack={back} />;
          break;
        case 'folders':
          screen = <FoldersView onBack={toVaultSettings} />;
          break;
        case 'trash':
          screen = <TrashView onBack={toVaultSettings} onOpen={open} />;
          break;
        case 'list':
          screen = (
            <QuickFind
              query={query}
              onQuery={setQuery}
              listView={listView}
              onListView={(next) => {
                setListView(next);
                void listViewStore.save(next).catch(() => undefined);
              }}
              onOpen={open}
              onSettings={toSettings}
              onNew={(type) => {
                setView({ kind: 'edit', id: null, type });
              }}
              onGenerator={() => {
                setView({ kind: 'generator' });
              }}
            />
          );
      }
  }

  return (
    <Ctx.Provider value={ctx}>
      {showTour && status.state === 'unlocked' && view.kind === 'list' && (
        <aside class="banner" aria-label="Getting started">
          <strong>Your vault is ready</strong>
          <p>
            Open quick find with {modLabel()}Shift+Space or the toolbar icon. On a login field, use
            the arrow keys to choose a saved login and Enter to fill it.
          </p>
          <button
            type="button"
            class="link"
            onClick={() => {
              setShowTour(false);
            }}
          >
            Got it
          </button>
        </aside>
      )}
      {screen}
      {dialog && (
        <Dialog
          request={dialog}
          pinReprompt={status.pin.reprompt}
          onDone={() => {
            setDialog(null);
          }}
        />
      )}
      <Toast message={toast?.message ?? null} />
    </Ctx.Provider>
  );
}
