import browser from '../shared/browser';
import type { TwoFactorDetails } from '../api/client';
import type { TwoFactorProvider } from '../api/types';
import type { KdfConfig } from '../crypto/types';

/**
 * How a login that is waiting for a second step proves who it is when it asks again. Base64
 * strings, so it can sit in `storage.session`.
 */
export type PendingCredential =
  | {
      kind: 'password';
      /** Sent as the password; never the password itself. */
      masterPasswordHash: string;
      /** Unwraps the user key from the token response, and the remember-me token. */
      stretchedMasterKey: string;
      kdf: KdfConfig;
      salt: string;
    }
  | {
      kind: 'device';
      authRequestId: string;
      accessCode: string;
      /** The request's RSA private key (PKCS#8), until another device answers. */
      privateKey: string;
      /** The user key from the approving device, once it answered. */
      userKey: string | null;
      fingerprint: string;
      kdf: KdfConfig;
      salt: string;
    };

/** A WebAuthn or Duo step running in a tab that Vibepass opened. */
export interface BrowserFlow {
  provider: TwoFactorProvider;
  tabId: number;
  remember: boolean;
}

/**
 * A login between steps: after the password (or a device request) and before the second step.
 * The worker keeps it, not the popup, because the popup closes whenever the user goes to look
 * for a code, a security key prompt, or Duo, and Chrome may restart the worker meanwhile.
 */
export interface PendingLogin {
  serverUrl: string;
  email: string;
  /** Epoch ms; a pending login is dropped after PENDING_LOGIN_TTL_MS. */
  createdAt: number;
  step: 'two-factor' | 'new-device' | 'device-approval';
  credential: PendingCredential;
  twoFactor?: { details: TwoFactorDetails; params: Record<string, unknown> } | null;
  flow?: BrowserFlow | null;
  /** Why the last try from a tab failed, shown when the popup opens again. */
  error?: string | null;
}

/** Bitwarden's auth requests expire after 15 minutes; two-step logins get the same. */
export const PENDING_LOGIN_TTL_MS = 15 * 60_000;

const KEY = 'pendingLogin';

/**
 * In `storage.session` like the unlocked user key: memory only, gone when the browser closes,
 * and (in Chrome) hidden from content scripts.
 */
export const pendingLoginStore = {
  async load(): Promise<PendingLogin | null> {
    const stored = (await browser.storage.session.get(KEY))[KEY] as PendingLogin | undefined;
    return stored ?? null;
  },
  async save(login: PendingLogin): Promise<void> {
    await browser.storage.session.set({ [KEY]: login });
  },
  async clear(): Promise<void> {
    await browser.storage.session.remove(KEY);
  },
};
