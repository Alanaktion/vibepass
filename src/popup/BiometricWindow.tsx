import { useEffect, useRef, useState } from 'preact/hooks';
import browser, { type Runtime } from '../shared/browser';
import { fromBase64, toBase64 } from '../crypto/kdf';
import type { BiometricRequest } from '../background/biometric';
import { biometricSupport } from './biometric';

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
  if (!first) throw new Error('This device didn’t return a key for Vibepass.');
  return bytes(first);
}

/** Make a platform passkey for Vibepass, then get its PRF output (from create, or one more ask). */
async function enroll(
  salt: Uint8Array,
  rpId: string | undefined,
): Promise<{ credentialId: Uint8Array; prf: Uint8Array }> {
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
  if (prf?.enabled === false) {
    await forget(credentialId, rpId);
    throw new Error(noPrfAdvice(storeOf(credential)));
  }
  const first = prf?.results?.first;
  return { credentialId, prf: first ? bytes(first) : await evaluate(credentialId, salt, rpId) };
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
  const [error, setError] = useState('');
  const portRef = useRef<Runtime.Port | null>(null);

  async function run(req: BiometricRequest) {
    setBusy(true);
    setError('');
    try {
      const salt = fromBase64(req.salt);
      const result =
        req.mode === 'enroll'
          ? await enroll(salt, req.rpId)
          : {
              credentialId: fromBase64(req.credentialId),
              prf: await evaluate(fromBase64(req.credentialId), salt, req.rpId),
            };
      portRef.current?.postMessage({
        credentialId: toBase64(result.credentialId),
        prf: toBase64(result.prf),
      });
      result.prf.fill(0);
    } catch (e) {
      setError(failure(e));
      setBusy(false);
    }
  }

  useEffect(() => {
    void biometricSupport().then((s) => {
      setLabel(s.label);
    });
    const connection = browser.runtime.connect({ name: id });
    connection.onMessage.addListener((value: unknown) => {
      const message = value as { request?: BiometricRequest; error?: string };
      if (message.request) {
        setRequest(message.request);
        void run(message.request);
      }
      if (message.error) {
        setError(message.error);
        setBusy(false);
      }
    });
    connection.onDisconnect.addListener(() => {
      window.close();
    });
    portRef.current = connection;
    return () => {
      connection.disconnect();
    };
  }, [id]);

  const action = request?.mode === 'enroll' ? `Set up ${label}` : `Unlock with ${label}`;
  return (
    <main class="screen stack">
      <h1>{action}</h1>
      <p class="muted">
        {busy ? `Follow your browser’s prompt to use ${label}.` : 'Vibepass needs you to confirm.'}
      </p>
      {error && (
        <p role="alert" class="error">
          {error}
        </p>
      )}
      <div class="row end">
        <button
          type="button"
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
