import browser from '../shared/browser';
import { sanitizeScopeRecord, type ScopeRecord } from '../vault/scope';

/**
 * Which vaults this browser profile shows (issue #13), in `storage.local`. Scope ids and the
 * account id only: no names, no vault data. Never synced, so each profile chooses for itself.
 */
const KEY = 'vaultScopes';

export const scopeStore = {
  async load(): Promise<ScopeRecord | null> {
    return sanitizeScopeRecord((await browser.storage.local.get(KEY))[KEY]);
  },
  async save(record: ScopeRecord): Promise<void> {
    await browser.storage.local.set({ [KEY]: record });
  },
};
