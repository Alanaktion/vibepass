import browser from '../shared/browser';
import type { EncString } from '../crypto/types';

interface BiometricBase {
  userId: string;
  /** The platform passkey's credential id, base64. */
  credentialId: string;
  /** The passkey's relying party (the vault server's host), or none for the extension origin. */
  rpId?: string;
}

/**
 * Biometric unlock (Touch ID, Windows Hello), in `storage.local`. The user key is wrapped with a
 * key from a platform passkey's PRF output, which never leaves the device's secure hardware
 * without a fingerprint or face check, so the wrapped key is safe to keep on disk.
 */
export interface PrfBiometric extends BiometricBase {
  mode?: 'prf';
  /** The PRF input, base64. Random per setup. */
  salt: string;
  /** The user key, wrapped with the PRF-derived key. */
  protectedUserKey: EncString;
  /** A known string encrypted with the user key, to notice a rotated account key. */
  check: EncString;
}

/**
 * Gate mode, for passkey stores without PRF (Chrome's built-in store on macOS): the passkey
 * only proves the user is there. The key it guards is in memory (`storage.session`), set after
 * each unlock by other means, so it is gone after a browser restart. Nothing on disk unlocks.
 */
export interface GateBiometric extends BiometricBase {
  mode: 'gate';
  /** The passkey's ES256 public key (SPKI), base64, to check its signatures. */
  publicKey: string;
}

export type BiometricRecord = PrfBiometric | GateBiometric;

/** Gate mode's memory-only key: a random key, and the user key wrapped with it. */
export interface BiometricGate {
  key: string;
  protectedUserKey: EncString;
}

const GATE_KEY = 'biometricGate';

const KEY = 'biometric';

export const biometricStore = {
  async load(): Promise<BiometricRecord | null> {
    const stored = (await browser.storage.local.get(KEY))[KEY] as BiometricRecord | undefined;
    return stored ?? null;
  },
  async save(record: BiometricRecord): Promise<void> {
    await browser.storage.local.set({ [KEY]: record });
  },
  async clear(): Promise<void> {
    await browser.storage.local.remove(KEY);
    await browser.storage.session.remove(GATE_KEY);
  },
  async loadGate(): Promise<BiometricGate | null> {
    const stored = (await browser.storage.session.get(GATE_KEY))[GATE_KEY] as
      BiometricGate | undefined;
    return stored ?? null;
  },
  async saveGate(gate: BiometricGate): Promise<void> {
    await browser.storage.session.set({ [GATE_KEY]: gate });
  },
};

export type BiometricDeps = typeof biometricStore;
