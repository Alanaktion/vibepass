import browser from '../shared/browser';

/** Non-sensitive user settings in `storage.local`. Never put keys or vault data here. */
export interface Settings {
  /** Minutes without keyboard or mouse input before auto-lock. 0 turns idle lock off. */
  lockAfterMinutes: number;
  /** Lock when the computer locks or sleeps. */
  lockOnSystemLock: boolean;
  /** Seconds before a copied secret is cleared from the clipboard. 0 turns clearing off. */
  clipboardClearSeconds: number;
  /** Show website icons from your server's icon service (it sees which sites you have). */
  useServerIcons: boolean;
  /** After filling a login that has a one-time password, copy the code. */
  autoCopyTotp: boolean;
  /** Show autofill suggestions (the inline menu) under form fields on web pages. */
  inlineMenu: boolean;
  /** In the inline menu: matching logins and suggested passwords on login and sign-up forms. */
  inlineMenuLogins: boolean;
  /** In the inline menu: cards on payment forms. */
  inlineMenuCards: boolean;
  /** In the inline menu: identities on address forms. */
  inlineMenuIdentities: boolean;
  /**
   * Fill the best matching login when a page with a login form loads, without a click (Bitwarden's
   * "autofill on page load"). Off by default: a compromised page could read what is filled.
   */
  autofillOnPageLoad: boolean;
  /**
   * Let Vibepass change the vault: create, edit, organize, and delete items. Off by default
   * while write support is new (Phase 2 gate).
   */
  allowEdits: boolean;
  /** After signing in or changing a password on a site, offer to save or update the login. */
  offerToSave: boolean;
  /**
   * Offer passkeys saved in the vault when a site asks for one, and offer to save new passkeys
   * (saving also needs allowEdits).
   */
  passkeys: boolean;
  skipPasskeyVerification: boolean;
  /**
   * In a "Sign in with" chain Vibepass started, submit the provider's login form after filling
   * it. Off by default, and never outside such a chain (issue #11).
   */
  signInWithAutoSubmit: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  lockAfterMinutes: 15,
  lockOnSystemLock: true,
  clipboardClearSeconds: 30,
  useServerIcons: false,
  autoCopyTotp: true,
  inlineMenu: true,
  inlineMenuLogins: true,
  inlineMenuCards: true,
  inlineMenuIdentities: true,
  autofillOnPageLoad: false,
  allowEdits: false,
  offerToSave: true,
  passkeys: true,
  skipPasskeyVerification: false,
  signInWithAutoSubmit: false,
};

export const LOCK_AFTER_CHOICES = [1, 5, 15, 30, 60, 240, 0] as const;
export const CLIPBOARD_CLEAR_CHOICES = [10, 20, 30, 60, 120, 300, 0] as const;

const KEY = 'settings';

/** Drop unknown keys and wrong types, so a bad stored value can't break the worker. */
export function sanitizeSettings(input: unknown): Partial<Settings> {
  const value = (typeof input === 'object' && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const out: Partial<Settings> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const candidate = value[key];
    if (typeof candidate !== typeof DEFAULT_SETTINGS[key]) continue;
    if (typeof candidate === 'number' && (!Number.isFinite(candidate) || candidate < 0)) continue;
    (out as Record<string, unknown>)[key] = candidate;
  }
  return out;
}

/**
 * Settings saved by older versions: `inlineMenuCards` once covered identities too, so someone
 * who turned it off keeps identities off as well.
 */
function migrate(saved: Partial<Settings>): Partial<Settings> {
  if (saved.inlineMenuCards === false && saved.inlineMenuIdentities === undefined) {
    return { ...saved, inlineMenuIdentities: false };
  }
  return saved;
}

export async function loadSettings(): Promise<Settings> {
  const stored = (await browser.storage.local.get(KEY))[KEY];
  return { ...DEFAULT_SETTINGS, ...migrate(sanitizeSettings(stored)) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await loadSettings()), ...sanitizeSettings(patch) };
  await browser.storage.local.set({ [KEY]: next });
  return next;
}
