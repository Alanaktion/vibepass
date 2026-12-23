import { useEffect, useState } from 'preact/hooks';
import { TwoFactorProvider } from '../../api/types';
import type { TwoFactorDetails } from '../../api/client';
import browser from '../../shared/browser';
import { isCodedError } from '../../shared/errors';
import type { VaultStatus } from '../../shared/messages';
import { sendMessage } from '../../shared/messaging';
import { setupDraftStore, serverOrigin } from '../../storage/setup-draft';
import { errorMessage } from '../lib';

interface Props {
  onStatus: (status: VaultStatus) => void;
}

/** Providers that take a code typed into the popup. */
const CODE_PROVIDERS = [
  TwoFactorProvider.Authenticator,
  TwoFactorProvider.Email,
  TwoFactorProvider.YubiKey,
];
/** Providers that finish in a tab: the server's security key page, or Duo. */
const TAB_PROVIDERS = [
  TwoFactorProvider.WebAuthn,
  TwoFactorProvider.Duo,
  TwoFactorProvider.OrganizationDuo,
];
/** Bitwarden's default order: the strongest method the account has comes first. */
const PRIORITY = [
  TwoFactorProvider.OrganizationDuo,
  TwoFactorProvider.WebAuthn,
  TwoFactorProvider.YubiKey,
  TwoFactorProvider.Duo,
  TwoFactorProvider.Authenticator,
  TwoFactorProvider.Email,
];

const PROVIDER_LABEL: Partial<Record<TwoFactorProvider, string>> = {
  [TwoFactorProvider.Authenticator]: 'authenticator app',
  [TwoFactorProvider.Email]: 'email',
  [TwoFactorProvider.YubiKey]: 'YubiKey OTP',
  [TwoFactorProvider.WebAuthn]: 'security key or passkey',
  [TwoFactorProvider.Duo]: 'Duo',
  [TwoFactorProvider.OrganizationDuo]: 'Duo (organization)',
};

/** How often the popup asks whether the other device approved a device login. */
const DEVICE_POLL_MS = 3000;

/**
 * The warning for a server address that isn't https: the login and all vault traffic would be
 * plain text on the network. Loopback is fine — it never leaves the machine.
 */
function plaintextWarning(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = parsed.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return null;
  return 'This address uses plain http, so your login and vault traffic aren’t encrypted. Use https if your server supports it.';
}

function usableProviders(details: TwoFactorDetails): TwoFactorProvider[] {
  return PRIORITY.filter(
    (p) =>
      details.providers.includes(p) && (CODE_PROVIDERS.includes(p) || TAB_PROVIDERS.includes(p)),
  );
}

type Step =
  | { kind: 'server' }
  | { kind: 'credentials' }
  | { kind: 'two-factor'; details: TwoFactorDetails; provider: TwoFactorProvider | null }
  | { kind: 'new-device' }
  | { kind: 'device'; fingerprint: string | null };

/**
 * First run in two steps. First the server address, and the browser's prompt for access to it;
 * then email and master password, a full login and first sync. If the account uses two-step login
 * (or Bitwarden wants to verify a new device), another step asks for the code and logs in again.
 * Instead of the master password, the user can ask another logged-in device to approve.
 *
 * The address and email are kept in a session draft because Chrome closes the popup while it
 * shows the permission prompt: on reopening, the user lands on the credentials step. A login
 * waiting for its second step lives in the worker, so reopening the popup lands on that step,
 * and a security key or Duo can finish it in a tab with the popup closed.
 */
export function SetupScreen({ onStatus }: Props) {
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [remember, setRemember] = useState(true);
  const [step, setStep] = useState<Step | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Log in with device works only where this browser logged in to the account before. */
  const [knownDevice, setKnownDevice] = useState(false);

  useEffect(() => {
    const closed = new AbortController();
    const aborted = () => closed.signal.aborted;
    void (async () => {
      const pending = await sendMessage('vault:pending-login').catch(() => null);
      if (aborted()) return;
      if (pending) {
        setServerUrl(pending.serverUrl);
        setEmail(pending.email);
        setError(pending.error);
        if (pending.step === 'device-approval') {
          setStep({ kind: 'device', fingerprint: pending.fingerprint });
        } else if (pending.step === 'new-device' || !pending.details) {
          setStep({ kind: 'new-device' });
        } else {
          const details = pending.details;
          setStep({
            kind: 'two-factor',
            details,
            provider: pending.flowProvider ?? usableProviders(details)[0] ?? null,
          });
        }
        return;
      }
      const draft = await setupDraftStore.load().catch(() => null);
      const origin = draft ? serverOrigin(draft.serverUrl) : null;
      const granted = origin
        ? await browser.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false)
        : false;
      if (aborted()) return;
      if (draft) {
        setServerUrl(draft.serverUrl);
        setEmail(draft.email);
      }
      setStep({ kind: granted ? 'credentials' : 'server' });
    })();
    return () => {
      closed.abort();
    };
  }, []);

  // Offer "log in with another device" once the email belongs to an account this browser knows.
  const onCredentials = step?.kind === 'credentials';
  useEffect(() => {
    setKnownDevice(false);
    if (!onCredentials || !/^[^@\s]+@[^@\s]+$/.test(email.trim())) return;
    let current = true;
    const timer = setTimeout(() => {
      void sendMessage('vault:known-device', { serverUrl, email }).then(
        (known) => {
          if (current) setKnownDevice(known);
        },
        () => undefined,
      );
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [onCredentials, serverUrl, email]);

  // Log in with device: ask the worker every few seconds whether the other device answered.
  const waitingForDevice = step?.kind === 'device' && step.fingerprint !== null && !error;
  useEffect(() => {
    if (!waitingForDevice) return;
    let stopped = false;
    const timer = setInterval(() => {
      void sendMessage('vault:device-login-check').then(
        (status) => {
          if (stopped || !status) return;
          stopped = true;
          void setupDraftStore.clear().catch(() => undefined);
          onStatus(status);
        },
        (err: unknown) => {
          if (stopped) return;
          if (isCodedError(err, 'two-factor-required')) {
            stopped = true;
            const details = err.details as TwoFactorDetails;
            chooseProvider(details, usableProviders(details)[0] ?? null);
            return;
          }
          setError(errorMessage(err, 'Could not check the request'));
        },
      );
    }, DEVICE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // chooseProvider and onStatus only read state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingForDevice]);

  function saveDraft(next: { serverUrl?: string; email?: string }) {
    void setupDraftStore
      .save({ serverUrl: next.serverUrl ?? serverUrl, email: next.email ?? email })
      .catch(() => undefined);
  }

  async function connect(e: Event) {
    e.preventDefault();
    setError(null);
    const origin = serverOrigin(serverUrl);
    if (!origin) {
      setError('Enter the full server address, like https://vault.example.com');
      return;
    }
    setBusy(true);
    // Not awaited: the permission request must be the first await, because browsers only show
    // the prompt during the click that asked. The draft write is already on its way if Chrome
    // closes the popup for the prompt.
    saveDraft({});
    const granted = await browser.permissions
      .request({ origins: [`${origin}/*`] })
      .catch(() => false);
    setBusy(false);
    if (!granted) {
      setError('Vibepass needs access to your server to log in. Allow it when your browser asks.');
      return;
    }
    setStep({ kind: 'credentials' });
  }

  function startOver() {
    void sendMessage('vault:cancel-login').catch(() => undefined);
    setStep({ kind: 'credentials' });
    setPassword('');
    setCode('');
    setNotice(null);
    setError(null);
  }

  async function sendEmail() {
    setNotice(null);
    setError(null);
    try {
      await sendMessage('vault:send-login-email');
      setNotice('Code sent. Check your email.');
    } catch (err) {
      setError(errorMessage(err, 'Could not send the code'));
    }
  }

  function chooseProvider(details: TwoFactorDetails, provider: TwoFactorProvider | null) {
    setCode('');
    setNotice(null);
    setStep({ kind: 'two-factor', details, provider });
    if (provider === TwoFactorProvider.Email) void sendEmail();
  }

  async function openTab(provider: TwoFactorProvider) {
    setError(null);
    setBusy(true);
    try {
      // The popup usually closes here; the tab finishes the login and opens it again.
      await sendMessage('vault:two-factor-tab', { provider, remember });
      setNotice('Finish in the tab that just opened. Vibepass logs you in when you’re done.');
    } catch (err) {
      setError(errorMessage(err, 'Could not open the page'));
    } finally {
      setBusy(false);
    }
  }

  async function startDeviceLogin() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const fingerprint = await sendMessage('vault:device-login', { serverUrl, email });
      setPassword('');
      setStep({ kind: 'device', fingerprint });
    } catch (err) {
      setError(errorMessage(err, 'Could not send the request'));
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: Event) {
    e.preventDefault();
    setError(null);
    if (!step) return;
    setBusy(true);
    try {
      let status: VaultStatus;
      if (step.kind === 'credentials') {
        status = await sendMessage('vault:login', { serverUrl, email, masterPassword: password });
      } else if (step.kind === 'two-factor' && step.provider !== null) {
        status = await sendMessage('vault:login-continue', {
          challenge: { twoFactor: { provider: step.provider, token: code, remember } },
        });
      } else {
        status = await sendMessage('vault:login-continue', { challenge: { newDeviceOtp: code } });
      }
      setPassword('');
      void setupDraftStore.clear().catch(() => undefined);
      onStatus(status);
    } catch (err) {
      if (isCodedError(err, 'two-factor-required')) {
        const details = err.details as TwoFactorDetails;
        if (step.kind === 'two-factor') {
          setError('That code didn’t work. Try again.');
        } else {
          chooseProvider(details, usableProviders(details)[0] ?? null);
        }
      } else if (isCodedError(err, 'new-device-verification')) {
        if (step.kind === 'new-device') setError('That code didn’t work. Try again.');
        else {
          setCode('');
          setStep({ kind: 'new-device' });
        }
      } else {
        setError(errorMessage(err, 'Login failed'));
        if (step.kind === 'credentials') setPassword('');
      }
    } finally {
      setBusy(false);
    }
  }

  if (!step) return <main class="screen" aria-busy="true" />;

  if (step.kind === 'server') {
    const warning = plaintextWarning(serverUrl);
    return (
      <main class="screen">
        <h1>Vibepass</h1>
        <p class="muted">
          Enter your Bitwarden or Vaultwarden server address. Your browser will then ask for access
          to that server so Vibepass can sign in and sync your vault.
        </p>
        <form class="stack" onSubmit={(e) => void connect(e)}>
          <label>
            Server URL
            <input
              type="url"
              name="serverUrl"
              placeholder="https://vault.example.com"
              value={serverUrl}
              onInput={(e) => {
                setServerUrl(e.currentTarget.value);
                saveDraft({ serverUrl: e.currentTarget.value });
              }}
              required
              autoFocus
            />
          </label>
          {warning && (
            <p role="alert" class="warning">
              {warning}
            </p>
          )}
          {error && (
            <p role="alert" class="error">
              {error}
            </p>
          )}
          <button type="submit" class="primary" disabled={busy || serverUrl.trim() === ''}>
            {busy ? 'Waiting for access…' : 'Continue'}
          </button>
        </form>
      </main>
    );
  }

  const alerts = (
    <>
      {notice && <p class="muted">{notice}</p>}
      {error && (
        <p role="alert" class="error">
          {error}
        </p>
      )}
    </>
  );

  if (step.kind === 'device') {
    return (
      <main class="screen">
        <h1>Approve on another device</h1>
        <p class="muted">
          Open Bitwarden where you’re already logged in (the app on your phone or computer, or the
          web vault) and approve the login request. Approve it only if it shows this phrase:
        </p>
        <p class="fingerprint" aria-label="Fingerprint phrase">
          {step.fingerprint}
        </p>
        {!error && (
          <p class="muted" aria-live="polite">
            Waiting for approval…
          </p>
        )}
        {alerts}
        <div class="row wrap">
          <button
            type="button"
            class="link"
            disabled={busy}
            onClick={() => void startDeviceLogin()}
          >
            Send a new request
          </button>
          <button type="button" class="link" onClick={startOver}>
            Use master password instead
          </button>
        </div>
      </main>
    );
  }

  if (step.kind !== 'credentials') {
    const isTwoFactor = step.kind === 'two-factor';
    const usable = isTwoFactor ? usableProviders(step.details) : [];
    const provider = isTwoFactor ? step.provider : null;
    const unsupportedOnly = isTwoFactor && usable.length === 0;
    const inTab = provider !== null && TAB_PROVIDERS.includes(provider);
    const isDuo =
      provider === TwoFactorProvider.Duo || provider === TwoFactorProvider.OrganizationDuo;
    return (
      <main class="screen">
        <h1>{isTwoFactor ? 'Two-step login' : 'Verify this device'}</h1>
        <p class="muted">
          {!isTwoFactor && 'Bitwarden emailed a verification code to confirm this new device.'}
          {provider === TwoFactorProvider.Authenticator &&
            'Enter the 6-digit code from your authenticator app.'}
          {provider === TwoFactorProvider.Email &&
            `Enter the code emailed to ${step.kind === 'two-factor' ? (step.details.emailHint ?? 'you') : 'you'}.`}
          {provider === TwoFactorProvider.YubiKey && 'Insert your YubiKey and touch it.'}
          {provider === TwoFactorProvider.WebAuthn &&
            'Use your security key or passkey. Vibepass opens a page on your server to read it, then finishes logging in.'}
          {isDuo &&
            'Approve the login with Duo. Vibepass opens Duo in a new tab and finishes logging in when you’re done.'}
          {unsupportedOnly &&
            'This account only has two-step methods Vibepass can’t use. Add an authenticator app, email, security key, or Duo in your web vault.'}
        </p>
        {inTab && (
          <div class="stack">
            {isDuo && (
              <label class="check">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => {
                    setRemember(e.currentTarget.checked);
                  }}
                />
                Remember this browser
              </label>
            )}
            {alerts}
            <button
              type="button"
              class="primary"
              disabled={busy}
              onClick={() => void openTab(provider)}
              autoFocus
            >
              {isDuo ? 'Open Duo' : 'Use security key'}
            </button>
          </div>
        )}
        {!unsupportedOnly && !inTab && (
          <form class="stack" onSubmit={(e) => void submit(e)}>
            <label>
              {isTwoFactor ? 'Code' : 'Verification code'}
              <input
                type="text"
                inputMode={provider === TwoFactorProvider.YubiKey ? 'text' : 'numeric'}
                autocomplete="one-time-code"
                value={code}
                onInput={(e) => {
                  setCode(e.currentTarget.value);
                }}
                autoFocus
                required
              />
            </label>
            {isTwoFactor && (
              <label class="check">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => {
                    setRemember(e.currentTarget.checked);
                  }}
                />
                Remember this browser
              </label>
            )}
            {alerts}
            <button type="submit" class="primary" disabled={busy || code.trim() === ''}>
              {busy ? 'Verifying…' : 'Continue'}
            </button>
          </form>
        )}
        <div class="row wrap">
          {isTwoFactor &&
            usable
              .filter((p) => p !== provider)
              .map((p) => (
                <button
                  type="button"
                  class="link"
                  key={p}
                  onClick={() => {
                    setError(null);
                    chooseProvider(step.details, p);
                  }}
                >
                  Use {PROVIDER_LABEL[p]}
                </button>
              ))}
          {(provider === TwoFactorProvider.Email || !isTwoFactor) && (
            <button
              type="button"
              class="link"
              onClick={() => {
                if (isTwoFactor) void sendEmail();
                else
                  void sendMessage('vault:resend-device-code').then(
                    () => {
                      setNotice('Code sent. Check your email.');
                    },
                    (err: unknown) => {
                      setError(errorMessage(err));
                    },
                  );
              }}
            >
              Send the code again
            </button>
          )}
          <button type="button" class="link" onClick={startOver}>
            Start over
          </button>
        </div>
      </main>
    );
  }

  return (
    <main class="screen">
      <h1>Vibepass</h1>
      <p class="muted">
        Log in to <strong>{serverOrigin(serverUrl) ?? serverUrl}</strong>.{' '}
        <button
          type="button"
          class="link"
          onClick={() => {
            setError(null);
            setPassword('');
            setStep({ kind: 'server' });
          }}
        >
          Change server
        </button>
      </p>
      <form class="stack" onSubmit={(e) => void submit(e)}>
        <label>
          Email
          <input
            type="email"
            name="email"
            autocomplete="username"
            value={email}
            onInput={(e) => {
              setEmail(e.currentTarget.value);
              saveDraft({ email: e.currentTarget.value });
            }}
            required
            autoFocus={email === ''}
          />
        </label>
        <label>
          Master password
          <input
            type="password"
            name="masterPassword"
            autocomplete="current-password"
            value={password}
            onInput={(e) => {
              setPassword(e.currentTarget.value);
            }}
            required
            autoFocus={email !== ''}
          />
        </label>
        {error && (
          <p role="alert" class="error">
            {error}
          </p>
        )}
        <button type="submit" class="primary" disabled={busy || !email || !password}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
      </form>
      {knownDevice && (
        <div class="row wrap">
          <button
            type="button"
            class="link"
            disabled={busy}
            onClick={() => void startDeviceLogin()}
          >
            Log in with another device
          </button>
        </div>
      )}
    </main>
  );
}
