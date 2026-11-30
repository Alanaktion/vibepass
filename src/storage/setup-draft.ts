import browser from '../shared/browser';

/**
 * What the user typed on the first-run screen, so it survives the popup closing. Chrome closes
 * the popup when it shows the host permission prompt, and the user may click away to look up a
 * password. Kept in `storage.session` (memory-only, cleared when the browser closes) and never
 * holds the master password.
 */
export interface SetupDraft {
  serverUrl: string;
  email: string;
}

const KEY = 'setupDraft';

export const setupDraftStore = {
  async load(): Promise<SetupDraft | null> {
    const stored = (await browser.storage.session.get(KEY))[KEY] as Partial<SetupDraft> | undefined;
    if (!stored || typeof stored.serverUrl !== 'string') return null;
    return {
      serverUrl: stored.serverUrl,
      email: typeof stored.email === 'string' ? stored.email : '',
    };
  },
  async save(draft: SetupDraft): Promise<void> {
    await browser.storage.session.set({ [KEY]: draft });
  },
  async clear(): Promise<void> {
    await browser.storage.session.remove(KEY);
  },
};

/** The permission pattern for a server address, or null if it isn't a full http(s) URL. */
export function serverOrigin(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}
