import { useEffect, useState } from 'preact/hooks';
import { sendMessage } from '../../shared/messaging';
import type { ScopeView } from '../../vault/types';
import { usePopup } from '../context';
import { errorMessage } from '../lib';
import { SettingsGroup, Toggle } from './SettingsControls';

/** Loads which vaults this browser shows; null until loaded or when it can't be read. */
export function useScopes(): [ScopeView | null, (view: ScopeView) => void] {
  const [view, setView] = useState<ScopeView | null>(null);
  useEffect(() => {
    let cancelled = false;
    sendMessage('vault:scopes').then(
      (next) => {
        if (!cancelled) setView(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return [view, setView];
}

/** For the Vault row in Settings: what is hidden, and whether a new organization is waiting. */
export function scopeSummary(view: ScopeView | null): string | null {
  if (!view || view.scopes.length < 2) return null;
  const fresh = view.scopes.filter((s) => s.isNew);
  if (fresh.length > 0) {
    return fresh.length === 1 ? `New: ${fresh[0]?.name ?? ''} is hidden` : 'New vaults are hidden';
  }
  const hidden = view.scopes.filter((s) => !s.enabled).length;
  return hidden > 0 ? `${String(hidden)} hidden` : null;
}

/**
 * Which vaults this browser profile shows and fills from (issue #13), like 1Password's vault
 * toggles. Hidden only for people with no organizations, who have just one vault.
 */
export function ScopeSettings() {
  const ctx = usePopup();
  const [view, setView] = useScopes();
  const hasNew = view?.scopes.some((s) => s.isNew) ?? false;

  // Seeing the list counts as noticing a new organization: the notice goes when the page closes.
  useEffect(() => {
    if (!hasNew) return;
    return () => {
      void sendMessage('vault:dismiss-new-scopes').catch(() => undefined);
    };
  }, [hasNew]);

  if (!view || view.scopes.length < 2) return null;
  const onCount = view.scopes.filter((s) => s.enabled).length;

  function toggle(id: string, on: boolean) {
    if (!view) return;
    const enabled = view.scopes.filter((s) => (s.id === id ? on : s.enabled)).map((s) => s.id);
    sendMessage('vault:set-scopes', { enabled }).then(
      (next) => {
        // Keep the "new" marks while the page is open, so the user sees what changed.
        setView({
          scopes: next.scopes.map((s) => ({
            ...s,
            isNew: view.scopes.some((old) => old.id === s.id && old.isNew),
          })),
        });
      },
      (e: unknown) => {
        ctx.toast(errorMessage(e, 'Could not change vaults'));
      },
    );
  }

  return (
    <SettingsGroup
      title="Vaults in this browser"
      note="Turned-off vaults are hidden from search and never filled on websites in this browser profile. They still sync, and other browsers and devices keep their own choice. This isn’t a lock: anyone who unlocks Vibepass can turn them back on."
    >
      {view.scopes.map((scope) => (
        <Toggle
          key={scope.id}
          label={scope.name}
          description={
            scope.isNew
              ? 'New organization. It stays hidden until you turn it on.'
              : scope.enabled && onCount === 1
                ? 'At least one vault stays on.'
                : undefined
          }
          checked={scope.enabled}
          disabled={scope.enabled && onCount === 1}
          onChange={(on) => {
            toggle(scope.id, on);
          }}
        />
      ))}
    </SettingsGroup>
  );
}
