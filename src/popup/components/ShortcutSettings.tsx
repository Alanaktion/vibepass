import { ExternalLink } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import browser from '../../shared/browser';
import { usePopup } from '../context';
import { errorMessage, isMac } from '../lib';
import { closePopup } from '../surface';
import { Keys, SettingsGroup } from './SettingsControls';

export interface BrowserShortcut {
  name: string;
  label: string;
  /** Empty when the user removed it or another extension took it. */
  shortcut: string;
}

/** What each manifest command is called here. */
const COMMAND_LABELS: Record<string, string> = {
  _execute_action: 'Open Vibepass',
  _execute_browser_action: 'Open Vibepass',
  'fill-login': 'Fill the best login for this page',
};

/** The browser-wide shortcuts, as the browser has them now; null until it answers. */
export function useShortcuts(): BrowserShortcut[] | null {
  const [shortcuts, setShortcuts] = useState<BrowserShortcut[] | null>(null);
  useEffect(() => {
    let live = true;
    browser.commands.getAll().then(
      (commands) => {
        if (!live) return;
        setShortcuts(
          commands.map((c) => {
            const name = c.name ?? '';
            return {
              name,
              label: COMMAND_LABELS[name] ?? c.description ?? name,
              shortcut: c.shortcut ?? '',
            };
          }),
        );
      },
      () => {
        if (live) setShortcuts([]);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return shortcuts;
}

/** Opens the browser's page for changing extension shortcuts. */
async function openShortcutSettings(): Promise<void> {
  if (__BROWSER__ === 'firefox') {
    await browser.commands.openShortcutSettings();
  } else {
    // Edge and other Chromium browsers map chrome:// to their own pages.
    await browser.tabs.create({ url: 'chrome://extensions/shortcuts' });
  }
  closePopup();
}

interface KeyHint {
  keys: string;
  what: string;
}

function popupKeys(): { title: string; keys: KeyHint[] }[] {
  const mac = isMac();
  const mod = mac ? 'Command' : 'Ctrl';
  const alt = mac ? 'Option' : 'Alt';
  return [
    {
      title: 'Quick find',
      keys: [
        { keys: 'Enter', what: 'Fill the selected item' },
        { keys: 'Shift+Enter', what: 'Open the selected item' },
        { keys: '↑ / ↓', what: 'Move through results' },
        { keys: `${mod}+C`, what: 'Copy the username' },
        { keys: `${mod}+Shift+C`, what: 'Copy the password' },
        { keys: `${mod}+${alt}+C`, what: 'Copy the one-time password' },
        { keys: 'Esc', what: 'Clear the search' },
      ],
    },
    {
      title: 'Items',
      keys: [
        { keys: 'E', what: 'Edit the item' },
        { keys: `${mod}+S`, what: 'Save changes' },
        { keys: 'Esc', what: 'Go back' },
      ],
    },
    {
      title: 'On web pages',
      keys: [
        { keys: '↓', what: 'Show suggestions under a field' },
        { keys: 'Enter', what: 'Fill the highlighted suggestion' },
        { keys: `${alt}+↓`, what: 'Search the suggestions' },
        { keys: 'Esc', what: 'Close suggestions' },
      ],
    },
  ];
}

/** Browser-wide shortcuts (changeable in the browser) and the keys inside Vibepass. */
export function ShortcutSettings() {
  const ctx = usePopup();
  const shortcuts = useShortcuts();

  return (
    <div class="settings-page">
      <SettingsGroup title="Anywhere in the browser">
        {shortcuts?.map((s) => (
          <div class="setting" key={s.name}>
            <div class="setting-main">
              <span class="setting-label">{s.label}</span>
              {s.shortcut ? <Keys shortcut={s.shortcut} /> : <span class="muted">Not set</span>}
            </div>
          </div>
        ))}
        <div class="setting">
          <button
            type="button"
            class="secondary"
            onClick={() => {
              openShortcutSettings().catch((e: unknown) => {
                ctx.toast(errorMessage(e, 'Open your browser’s extension shortcut settings'));
              });
            }}
          >
            <ExternalLink size={14} aria-hidden="true" />
            Change shortcuts
          </button>
        </div>
      </SettingsGroup>

      {popupKeys().map((group) => (
        <SettingsGroup key={group.title} title={group.title}>
          <dl class="key-list">
            {group.keys.map((k) => (
              <div key={k.what} class="key-row">
                <dt>{k.what}</dt>
                <dd>
                  <Keys shortcut={k.keys} />
                </dd>
              </div>
            ))}
          </dl>
        </SettingsGroup>
      ))}
    </div>
  );
}
