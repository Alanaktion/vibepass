import { useEffect, useRef, useState } from 'preact/hooks';
import browser, { type Runtime } from '../shared/browser';
import { WindowHeader } from './components/WindowHeader';

/** The site as people know it. Anything but https keeps its scheme, because that's unusual. */
function siteName(origin: string): string {
  return origin.replace(/^https:\/\//, '');
}

/** The extension window that asks for the master password before a passkey is used or saved. */
export function PasskeyVerification({ id }: { id: string }) {
  const [origin, setOrigin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [port, setPort] = useState<Runtime.Port | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const connection = browser.runtime.connect({ name: id });
    connection.onMessage.addListener((value: unknown) => {
      const message = value as { origin?: string; error?: string };
      if (message.origin) setOrigin(message.origin);
      setError(message.error ?? '');
      setBusy(false);
      field.current?.focus();
    });
    connection.onDisconnect.addListener(() => {
      window.close();
    });
    setPort(connection);
    return () => {
      connection.disconnect();
    };
  }, [id]);
  return (
    <form
      class="screen window"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !port) return;
        const input = event.currentTarget.elements.namedItem('password') as HTMLInputElement;
        setError('');
        setBusy(true);
        port.postMessage(input.value);
        input.value = '';
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') window.close();
      }}
    >
      <WindowHeader title="Confirm it’s you">
        {origin ? (
          <>
            To use a passkey on <strong class="site">{siteName(origin)}</strong>
          </>
        ) : (
          'To use a passkey'
        )}
      </WindowHeader>
      <label>
        Master password
        <input
          ref={field}
          type="password"
          name="password"
          autocomplete="current-password"
          readOnly={busy}
          required
          autoFocus
        />
      </label>
      {error && (
        <p role="alert" class="error">
          {error}
        </p>
      )}
      <div class="row end window-actions">
        <button
          type="button"
          class="secondary"
          onClick={() => {
            window.close();
          }}
        >
          Cancel
        </button>
        <button type="submit" class="primary" disabled={!origin || busy}>
          {busy ? 'Verifying…' : 'Verify'}
        </button>
      </div>
    </form>
  );
}
