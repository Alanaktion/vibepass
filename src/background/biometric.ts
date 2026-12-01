/**
 * Biometric unlock runs WebAuthn in an extension window, not the toolbar popup: the popup closes
 * as soon as the browser's passkey sheet takes focus. The worker opens the window, tells it what
 * to do over a port only that window can open, and gets back the passkey's PRF output.
 */
import browser, { type Runtime } from '../shared/browser';
import { log } from '../shared/log';
import { clearTrace, trace } from '../shared/trace';

/**
 * What the window should do: make a new platform passkey, use the saved one for its PRF output,
 * or (gate mode, for stores without PRF) just sign the worker's challenge with it.
 */
export type BiometricRequest =
  | { mode: 'enroll'; salt: string; rpId?: string }
  | { mode: 'unlock'; salt: string; credentialId: string; rpId?: string }
  | { mode: 'verify'; challenge: string; credentialId: string; rpId?: string };

/**
 * The relying party for the unlock passkey: the vault server's host name, when Vibepass has
 * host permission for it (Chrome 122+ and Firefox 150+ let extensions use those). A passkey for
 * a real domain can live in iCloud Keychain or Google Password Manager, which do PRF; a passkey
 * for the extension's own origin lands in Chrome's profile authenticator on macOS, which
 * doesn't. IP addresses can't be relying parties, so those servers get no RP id (extension
 * origin, Chrome only).
 */
export async function unlockRpId(serverUrl: string): Promise<string | undefined> {
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return undefined;
  }
  const host = url.hostname;
  const ip = /^\d+(\.\d+){3}$/.test(host) || host.includes(':') || host.startsWith('[');
  if (ip || (!host.includes('.') && host !== 'localhost')) return undefined;
  const granted = await browser.permissions
    .contains({ origins: [`${url.origin}/*`] })
    .catch(() => false);
  return granted ? host : undefined;
}

/**
 * The window's answer, all base64. `prf` is the 32-byte PRF output; it lives only in this
 * message. A store without PRF answers setup with the passkey's ES256 public key (SPKI) instead,
 * and gate-mode unlock with a signed assertion.
 */
export type BiometricResult =
  | { credentialId: string; prf: string }
  | { credentialId: string; publicKey: string }
  | { credentialId: string; assertion: BiometricAssertion };

export interface BiometricAssertion {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export const BIOMETRIC_PARAM = 'biometric';
const TIMEOUT_MS = 120_000;

function isResult(value: unknown): value is BiometricResult {
  const v = value as {
    credentialId?: unknown;
    prf?: unknown;
    publicKey?: unknown;
    assertion?: unknown;
  } | null;
  if (typeof v?.credentialId !== 'string') return false;
  if (typeof v.prf === 'string' || typeof v.publicKey === 'string') return true;
  const a = v.assertion as Partial<Record<keyof BiometricAssertion, unknown>> | undefined;
  return (
    typeof a?.authenticatorData === 'string' &&
    typeof a.clientDataJSON === 'string' &&
    typeof a.signature === 'string'
  );
}

/** ECDSA signatures arrive DER-encoded; Web Crypto wants the raw 64-byte r || s. */
function derToRaw(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30) throw new Error('Bad signature');
  let offset = 2;
  const out = new Uint8Array(64);
  for (let i = 0; i < 2; i++) {
    if (der[offset] !== 0x02) throw new Error('Bad signature');
    const length = der[offset + 1] ?? 0;
    let value = der.subarray(offset + 2, offset + 2 + length);
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw new Error('Bad signature');
    out.set(value, i * 32 + (32 - value.length));
    offset += 2 + length;
  }
  return out;
}

/**
 * Gate mode: check the window's assertion was made just now, by the saved passkey, for our
 * challenge and origin, with user verification (Touch ID, Windows Hello, or the device PIN).
 */
export async function verifyAssertion(
  assertion: BiometricAssertion,
  publicKey: Uint8Array,
  challenge: Uint8Array,
  origin: string,
): Promise<boolean> {
  try {
    const clientDataBytes = fromB64(assertion.clientDataJSON);
    const clientData = JSON.parse(new TextDecoder().decode(clientDataBytes)) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };
    if (clientData.type !== 'webauthn.get' || clientData.origin !== origin) return false;
    if (clientData.challenge !== toB64Url(challenge)) return false;
    const authData = fromB64(assertion.authenticatorData);
    const flags = authData[32] ?? 0;
    // UP (0x01) and UV (0x04): someone was there, and the device verified who.
    if ((flags & 0x05) !== 0x05) return false;
    const key = await crypto.subtle.importKey(
      'spki',
      publicKey as Uint8Array<ArrayBuffer>,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const clientHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', clientDataBytes as Uint8Array<ArrayBuffer>),
    );
    const signed = new Uint8Array(authData.length + clientHash.length);
    signed.set(authData);
    signed.set(clientHash, authData.length);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      derToRaw(fromB64(assertion.signature)) as Uint8Array<ArrayBuffer>,
      signed,
    );
  } catch {
    return false;
  }
}

function fromB64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function toB64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The window's answer, sent with runtime.sendMessage so the worker's reply comes straight back. */
export interface BiometricAnswer {
  biometricAnswer: string;
  result: unknown;
}

export type BiometricReply = { done: true } | { error: string };

type Finish = (result: BiometricResult, step: (step: string) => void) => Promise<void>;

/** Finishes a request from its saved copy, when the worker that asked has since restarted. */
export type ResumeBiometric = (
  request: BiometricRequest,
  result: BiometricResult,
  step: (step: string) => void,
) => Promise<void>;

/**
 * The request in flight, in `storage.session`. Chrome can stop and restart the worker while the
 * Touch ID sheet is up (seen on macOS); the restarted worker finishes the request from this copy.
 * It holds no secrets: a PRF salt, or a single-use gate challenge.
 */
interface Pending {
  id: string;
  url: string;
  request: BiometricRequest;
}
const PENDING_KEY = 'biometricPending';
const startedAt = Date.now();
const upSeconds = () => String(Math.round((Date.now() - startedAt) / 1000));

/** Answer handlers of requests this worker instance started, by window id. */
const live = new Map<
  string,
  (result: unknown, step: (step: string) => void) => Promise<BiometricReply>
>();
/** Ports of the windows this worker instance talks to, for step reports. */
const ports = new Map<string, Runtime.Port>();

async function clearPending(id: string): Promise<void> {
  const stored = (await browser.storage.session.get(PENDING_KEY))[PENDING_KEY] as
    Pending | undefined;
  if (stored?.id === id) await browser.storage.session.remove(PENDING_KEY);
}

function isAnswer(message: unknown): message is BiometricAnswer {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as Partial<BiometricAnswer>).biometricAnswer === 'string'
  );
}

function stepFor(id: string): (step: string) => void {
  return (name) => {
    try {
      ports.get(id)?.postMessage({ step: name });
    } catch {
      // The window is gone.
    }
  };
}

async function settle(result: unknown, finish: Finish, step: (s: string) => void) {
  if (!isResult(result)) {
    log.warn('biometric window sent an unexpected answer');
    const keys =
      typeof result === 'object' && result !== null ? Object.keys(result).join(',') : typeof result;
    return { error: `Vibepass couldn’t read that answer (${keys}). Try again.` };
  }
  step('received');
  trace('worker', 'answer received, finishing');
  try {
    await finish(result, (name) => {
      trace('worker', `step: ${name}`);
      step(name);
    });
    trace('worker', 'finished');
  } catch (error) {
    trace('worker', `finish failed: ${error instanceof Error ? error.message : 'unknown'}`);
    log.warn('biometric answer not accepted');
    return { error: error instanceof Error ? error.message : 'That didn’t work. Try again.' };
  }
  return { done: true } as const;
}

/**
 * Take the biometric window's answers. Register at the top level of the worker, so a worker
 * that Chrome restarted mid-request still hears the answer and finishes it with `resume`.
 */
export function listenForBiometricAnswers(resume: ResumeBiometric, done?: () => void): void {
  browser.runtime.onMessage.addListener(
    (message: unknown, sender: Runtime.MessageSender): Promise<BiometricReply> | undefined => {
      if (!isAnswer(message)) return undefined;
      const id = message.biometricAnswer;
      trace(
        'worker',
        `answer message (${live.has(id) ? 'live' : 'no live request'}, up ${upSeconds()}s)`,
      );
      if (sender.id !== browser.runtime.id) return Promise.resolve({ error: 'Untrusted sender' });
      const handle = live.get(id);
      if (handle) {
        const expected = `${browser.runtime.getURL('popup/index.html')}?${BIOMETRIC_PARAM}=${id}`;
        if (sender.url !== expected) return Promise.resolve({ error: 'Untrusted sender' });
        return handle(message.result, stepFor(id));
      }
      return resumePending(id, message.result, sender, resume, done);
    },
  );
}

async function resumePending(
  id: string,
  result: unknown,
  sender: Runtime.MessageSender,
  resume: ResumeBiometric,
  done?: () => void,
): Promise<BiometricReply> {
  const pending = (await browser.storage.session.get(PENDING_KEY))[PENDING_KEY] as
    Pending | undefined;
  trace(
    'worker',
    pending ? `saved request ${pending.id === id ? 'matches' : 'is another'}` : 'no saved request',
  );
  if (pending?.id !== id) {
    const uptime = Math.round((Date.now() - startedAt) / 1000);
    return {
      error: `Vibepass restarted in the background and lost this request (up ${String(uptime)}s). Close this window and try again from Settings.`,
    };
  }
  if (sender.url !== pending.url) return { error: 'Untrusted sender' };
  log.warn('finishing a biometric request after a worker restart');
  const reply = await settle(result, (r, step) => resume(pending.request, r, step), stepFor(id));
  if ('done' in reply) {
    await clearPending(id);
    done?.();
  }
  return reply;
}

/**
 * Open the biometric window and hand each answer to `finish` until one succeeds. A failure
 * (wrong passkey, or the worker can't use the answer) is shown in the window, which can retry.
 *
 * The request goes out over a port only that window can open. The answer comes back as a
 * one-shot message with a direct reply (see listenForBiometricAnswers), which also reaches a
 * worker that Chrome restarted while the Touch ID sheet was up.
 */
export async function askBiometric(request: BiometricRequest, finish: Finish): Promise<void> {
  const id = crypto.randomUUID();
  const url = `${browser.runtime.getURL('popup/index.html')}?${BIOMETRIC_PARAM}=${id}`;
  let windowId: number | undefined;
  let finished = false;
  let listener: ((port: Runtime.Port) => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const pending: Pending = { id, url, request };
  clearTrace('worker');
  clearTrace('window');
  trace('worker', `asking: ${request.mode} (worker up ${upSeconds()}s)`);
  await browser.storage.session.set({ [PENDING_KEY]: pending });
  try {
    await new Promise<void>((resolve, reject) => {
      const cancel = (why: string) => () => {
        trace('worker', `cancelled: ${why}`);
        reject(new Error('Biometric unlock was cancelled'));
      };
      timeout = setTimeout(cancel('timeout'), TIMEOUT_MS);
      live.set(id, async (result, step) => {
        const reply = await settle(result, finish, step);
        if ('done' in reply) {
          await clearPending(id);
          resolve();
        }
        return reply;
      });
      listener = (port) => {
        if (port.name !== id || port.sender?.url !== url || port.sender.id !== browser.runtime.id)
          return;
        ports.set(id, port);
        trace('worker', 'window connected, sending request');
        port.onDisconnect.addListener(cancel('window port closed'));
        port.postMessage({ request });
        port.onMessage.addListener((message: unknown) => {
          // The window pings while the browser's prompt is up, so Chrome keeps this worker
          // (and this request) alive however long Touch ID takes.
          if (message === 'ping') {
            trace('worker', 'ping');
            try {
              port.postMessage('pong');
            } catch {
              // The window is gone.
            }
          }
        });
      };
      browser.runtime.onConnect.addListener(listener);
      void browser.windows.create({ type: 'popup', url, width: 420, height: 360 }).then((win) => {
        windowId = win.id;
        if (finished && windowId !== undefined)
          void browser.windows.remove(windowId).catch(() => undefined);
      }, cancel('window not created'));
    });
  } finally {
    trace('worker', 'request closed');
    finished = true;
    clearTimeout(timeout);
    live.delete(id);
    ports.delete(id);
    if (listener) browser.runtime.onConnect.removeListener(listener);
    const stored = (await browser.storage.session.get(PENDING_KEY))[PENDING_KEY] as
      Pending | undefined;
    if (stored?.id === id) await browser.storage.session.remove(PENDING_KEY);
    // Let the window's reply go out before the window goes.
    await new Promise((r) => setTimeout(r, 100));
    if (windowId !== undefined) await browser.windows.remove(windowId).catch(() => undefined);
  }
}
