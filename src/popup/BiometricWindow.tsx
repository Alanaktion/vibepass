import { useEffect, useRef, useState } from 'preact/hooks';
import browser from '../shared/browser';
import { readTrace, trace } from '../shared/trace';
import { fromBase64, toBase64 } from '../crypto/kdf';
import type { BiometricReply, BiometricRequest } from '../background/biometric';
import { biometricSupport } from './biometric';
import { WindowHeader } from './components/WindowHeader';

const TIMEOUT_MS = 60_000;

function bytes(view: BufferSource): Uint8Array {
  return view instanceof ArrayBuffer
    ? new Uint8Array(view)
    : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function random(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** Ask the saved platform passkey for its PRF output. */
async function evaluate(
  credentialId: Uint8Array,
  salt: Uint8Array,
  rpId: string | undefined,
): Promise<Uint8Array> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      ...(rpId === undefined ? {} : { rpId }),
      challenge: random(32),
      allowCredentials: [{ type: 'public-key', id: credentialId as Uint8Array<ArrayBuffer> }],
      userVerification: 'required',
      timeout: TIMEOUT_MS,
      extensions: { prf: { eval: { first: salt as Uint8Array<ArrayBuffer> } } },
    },
  })) as PublicKeyCredential | null;
  const first = credential?.getClientExtensionResults().prf?.results?.first;
  if (!first) throw new NoPrfError('This device didn’t return a key for Vibepass.');
  return bytes(first);
}

type Enrolled =
  | { credentialId: Uint8Array; prf: Uint8Array }
  | { credentialId: Uint8Array; publicKey: Uint8Array };

/**
 * Make a platform passkey for Vibepass, then get its PRF output (from create, or one more ask).
 * A store without PRF (Chrome's built-in store on macOS) falls back to gate mode: the worker
 * keeps the passkey's public key and checks its signatures instead.
 */
async function enroll(salt: Uint8Array, rpId: string | undefined): Promise<Enrolled> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      // The vault server's host when Vibepass may use it (see unlockRpId), so the passkey can
      // live in iCloud Keychain or Google Password Manager; otherwise the extension's origin.
      rp: { name: 'Vibepass', ...(rpId === undefined ? {} : { id: rpId }) },
      user: { id: random(16), name: 'Vibepass unlock', displayName: 'Vibepass unlock' },
      challenge: random(32),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'discouraged',
      },
      timeout: TIMEOUT_MS,
      extensions: { prf: { eval: { first: salt as Uint8Array<ArrayBuffer> } } },
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error('No passkey was made.');
  const credentialId = new Uint8Array(credential.rawId);
  const prf = credential.getClientExtensionResults().prf;
  const response = credential.response as AuthenticatorAttestationResponse;
  const gate = (): Enrolled | null => {
    const publicKey = response.getPublicKey();
    return response.getPublicKeyAlgorithm() === -7 && publicKey
      ? { credentialId, publicKey: new Uint8Array(publicKey) }
      : null;
  };
  const first = prf?.results?.first;
  if (first) return { credentialId, prf: bytes(first) };
  // Only a store that says it did PRF gets a second prompt for the output. Chrome's built-in
  // store may say nothing at all, and a second prompt there can hang out of sight.
  if (prf?.enabled !== true) {
    const fallback = gate();
    if (fallback) return fallback;
    await forget(credentialId, rpId);
    throw new Error(noPrfAdvice(storeOf(credential)));
  }
  try {
    return { credentialId, prf: await evaluate(credentialId, salt, rpId) };
  } catch (error) {
    const fallback = error instanceof NoPrfError ? gate() : null;
    if (fallback) return fallback;
    throw error;
  }
}

class NoPrfError extends Error {}

/** Gate mode: sign the worker's challenge with the saved passkey, with user verification. */
async function sign(
  credentialId: Uint8Array,
  challenge: Uint8Array,
  rpId: string | undefined,
): Promise<{ authenticatorData: string; clientDataJSON: string; signature: string }> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      ...(rpId === undefined ? {} : { rpId }),
      challenge: challenge as Uint8Array<ArrayBuffer>,
      allowCredentials: [{ type: 'public-key', id: credentialId as Uint8Array<ArrayBuffer> }],
      userVerification: 'required',
      timeout: TIMEOUT_MS,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error('No passkey answered.');
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: toBase64(new Uint8Array(response.authenticatorData)),
    clientDataJSON: toBase64(new Uint8Array(response.clientDataJSON)),
    signature: toBase64(new Uint8Array(response.signature)),
  };
}

/** Passkey stores by AAGUID, to say where the browser put the passkey. */
const STORES: Record<string, string> = {
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'chrome-profile',
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'icloud',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'icloud',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'gpm',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'windows-hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'windows-hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'windows-hello',
};

function storeOf(credential: PublicKeyCredential): string | undefined {
  try {
    const response = credential.response as AuthenticatorAttestationResponse;
    const data = new Uint8Array(response.getAuthenticatorData());
    const hex = [...data.slice(37, 53)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const aaguid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    return STORES[aaguid];
  } catch {
    return undefined;
  }
}

/** Say where the passkey went and how to get it somewhere that does PRF. */
function noPrfAdvice(store: string | undefined): string {
  const mac = /mac/i.test(navigator.platform);
  const where =
    store === 'chrome-profile'
      ? 'Chrome saved the passkey in its built-in store on this computer, which can’t unlock Vibepass.'
      : store === 'windows-hello'
        ? 'Windows Hello on this computer can’t unlock Vibepass yet (it needs the February 2026 Windows update).'
        : 'The passkey was saved somewhere that can’t unlock Vibepass.';
  const fix = mac
    ? ' In Chrome, open chrome://password-manager/settings and turn on “Use passkeys across your Apple devices” (iCloud Keychain must be on in System Settings), then try again. Or press Cancel on the Touch ID prompt and choose iCloud Keychain.'
    : ' Try again and save it to Google Password Manager.';
  return where + fix;
}

/** Ask the password manager to delete a passkey we can't use (Chrome 132+, best effort). */
async function forget(credentialId: Uint8Array, rpId: string | undefined): Promise<void> {
  const signal = (
    PublicKeyCredential as unknown as {
      signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void>;
    }
  ).signalUnknownCredential;
  if (!rpId || !signal) return;
  const id = toBase64(credentialId).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await signal.call(PublicKeyCredential, { rpId, credentialId: id }).catch(() => undefined);
}

function failure(error: unknown): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return 'Cancelled or timed out.';
  }
  return error instanceof Error ? error.message : 'That didn’t work.';
}

/** The extension window where Touch ID or Windows Hello runs (see src/background/biometric.ts). */
export function BiometricWindow({ id }: { id: string }) {
  const [label, setLabel] = useState('biometrics');
  const [request, setRequest] = useState<BiometricRequest | null>(null);
  const [busy, setBusy] = useState(false);
  /** The browser's prompt is done and Vibepass is finishing up. */
  const [finishing, setFinishing] = useState(false);
  /** The worker's last reported step, shown while finishing so a stall says where it is. */
  const [step, setStepState] = useState('');
  const stepRef = useRef('');
  const setStep = (value: string) => {
    stepRef.current = value;
    setStepState(value);
  };
  const [error, setError] = useState('');
  /** Temporary: the biometric trace (src/shared/trace.ts), shown after a failure. */
  const [details, setDetails] = useState<string[]>([]);
  const requestRef = useRef<BiometricRequest | null>(null);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Answers to the keep-alive pings: proof the worker still hears this window. */
  const pongsRef = useRef(0);
  // The port listener is set up once; it calls the latest run().
  const runRef = useRef<(req: BiometricRequest) => Promise<void>>(() => Promise.resolve());

  /**
   * Send the answer to the worker and wait for its reply: done (the worker closes this window)
   * or an error to show. A one-shot message, not the port: see askBiometric.
   */
  async function answer(result: object) {
    setStep('');
    setFinishing(true);
    clearTimeout(watchdogRef.current);
    // finish() can take a while on a slow KDF; past this, say where it stopped.
    watchdogRef.current = setTimeout(() => {
      setError(
        `Vibepass didn’t finish${stepRef.current ? ` (stopped at: ${stepRef.current})` : ' (no answer)'}. Try again. [pongs ${String(pongsRef.current)}]`,
      );
      setBusy(false);
      setFinishing(false);
    }, 30_000);
    let reply: BiometricReply | undefined;
    trace('window', 'sending answer');
    try {
      reply = await browser.runtime.sendMessage<object, BiometricReply | undefined>({
        biometricAnswer: id,
        result,
      });
    } catch (e) {
      clearTimeout(watchdogRef.current);
      trace('window', `send failed: ${e instanceof Error ? e.message : 'unknown'}`);
      throw new Error(
        `Vibepass didn’t get the answer (${e instanceof Error ? e.message : 'no reply'}). Close this window and try again.`,
        { cause: e },
      );
    }
    clearTimeout(watchdogRef.current);
    trace(
      'window',
      `reply: ${reply === undefined ? 'none' : 'done' in reply ? 'done' : `error ${reply.error}`}`,
    );
    if (reply && 'done' in reply) {
      window.close();
      return;
    }
    throw new Error(
      reply?.error ??
        'Vibepass restarted in the background. Close this window and try again from Settings.',
    );
  }

  async function run(req: BiometricRequest) {
    trace('window', `starting ${req.mode}, asking the browser`);
    setBusy(true);
    setFinishing(false);
    setError('');
    try {
      if (req.mode === 'verify') {
        const assertion = await sign(
          fromBase64(req.credentialId),
          fromBase64(req.challenge),
          req.rpId,
        );
        await answer({ credentialId: req.credentialId, assertion });
        return;
      }
      const salt = fromBase64(req.salt);
      const result: Enrolled =
        req.mode === 'enroll'
          ? await enroll(salt, req.rpId)
          : {
              credentialId: fromBase64(req.credentialId),
              prf: await evaluate(fromBase64(req.credentialId), salt, req.rpId),
            };
      if ('prf' in result) {
        const prf = toBase64(result.prf);
        result.prf.fill(0);
        await answer({ credentialId: toBase64(result.credentialId), prf });
      } else {
        await answer({
          credentialId: toBase64(result.credentialId),
          publicKey: toBase64(result.publicKey),
        });
      }
    } catch (e) {
      trace('window', `failed: ${failure(e)}`);
      setFinishing(false);
      setError(failure(e));
      setBusy(false);
    }
  }

  useEffect(() => {
    runRef.current = run;
  });

  useEffect(() => {
    if (!error) return;
    // Let the last trace lines land first.
    const timer = setTimeout(() => {
      void readTrace().then(setDetails);
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [error]);

  useEffect(() => {
    void biometricSupport().then((s) => {
      setLabel(s.label);
    });
    trace('window', 'opened, connecting');
    const connection = browser.runtime.connect({ name: id });
    // Chrome stops a worker that hears nothing for 30 seconds, which would drop this request
    // while the user is still at the Touch ID prompt.
    const ping = setInterval(() => {
      try {
        connection.postMessage('ping');
      } catch {
        // Disconnected; onDisconnect handles it.
      }
    }, 10_000);
    connection.onMessage.addListener((value: unknown) => {
      if (value === 'pong') {
        trace('window', 'pong');
        pongsRef.current++;
        return;
      }
      const message = value as {
        request?: BiometricRequest;
        error?: string;
        done?: boolean;
        step?: string;
      };
      if (message.step) {
        setStep(message.step);
        return;
      }
      if (message.done) {
        clearTimeout(watchdogRef.current);
        window.close();
        return;
      }
      if (message.request) {
        trace('window', 'request received');
        requestRef.current = message.request;
        setRequest(message.request);
        void runRef.current(message.request);
      }
      if (message.error) {
        clearTimeout(watchdogRef.current);
        setFinishing(false);
        setError(message.error);
        setBusy(false);
      }
    });
    connection.onDisconnect.addListener(() => {
      trace('window', 'port closed by the worker side');
      // Chrome stopped the worker. The request is saved, so a restarted worker still takes
      // the answer; only a window that never got its request has nothing to do.
      clearInterval(ping);
      if (!requestRef.current) {
        setError('Vibepass restarted in the background. Close this window and try again.');
      }
    });
    return () => {
      clearInterval(ping);
      connection.disconnect();
    };
  }, [id]);

  const action = request?.mode === 'enroll' ? `Set up ${label}` : `Unlock with ${label}`;
  return (
    <main class="screen window">
      <WindowHeader title={action}>
        {finishing
          ? `Finishing… ${step ? `(${step})` : '(sent to Vibepass)'}`
          : busy
            ? `Follow your browser’s prompt to use ${label}.`
            : 'Vibepass needs you to confirm.'}
      </WindowHeader>
      {error && (
        <p role="alert" class="error">
          {error}
        </p>
      )}
      {error && details.length > 0 && (
        <details>
          <summary>Details for Vibepass support</summary>
          <pre class="trace">{details.join('\n')}</pre>
        </details>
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
        <button
          type="button"
          class="primary"
          disabled={busy || !request}
          autoFocus
          onClick={() => {
            if (request) void run(request);
          }}
        >
          Try again
        </button>
      </div>
    </main>
  );
}
