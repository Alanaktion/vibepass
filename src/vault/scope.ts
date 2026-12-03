/**
 * Vault scopes (issue #13): which parts of the account this browser profile shows and fills
 * from, like 1Password's vault toggles in its extension. A visibility filter, not a lock: sync
 * still pulls everything and the decrypted vault stays in the worker.
 *
 * v1 knows two kinds of scope: the user's own vault, and each organization. Scope ids are
 * strings with a kind prefix so finer kinds (a collection, a folder) can be added later without
 * changing what is stored: an item is in scope when any scope it belongs to is enabled.
 */

/** The user's own vault: items with no organization. */
export const PERSONAL_SCOPE = 'personal';

/** One scope: `personal`, or `org:<organizationId>`. */
export type ScopeId = typeof PERSONAL_SCOPE | `org:${string}`;

export function orgScope(organizationId: string): ScopeId {
  return `org:${organizationId}`;
}

/** The organization a scope id names, or null for the personal vault or an unknown kind. */
export function scopeOrganization(id: string): string | null {
  return id.startsWith('org:') && id.length > 4 ? id.slice(4) : null;
}

export function isScopeId(value: unknown): value is ScopeId {
  return (
    typeof value === 'string' && (value === PERSONAL_SCOPE || scopeOrganization(value) !== null)
  );
}

/** What the filter needs to know about an item. */
export interface ScopedItem {
  organizationId: string | null;
}

/** The scopes an item belongs to. One today; collections or folders would add more. */
export function scopesOf(item: ScopedItem): ScopeId[] {
  return [item.organizationId ? orgScope(item.organizationId) : PERSONAL_SCOPE];
}

/**
 * The single filter every vault query in the worker goes through. `null` means no filter (the
 * setting hasn't loaded yet for this account, which only happens before the first decrypt).
 */
export function isCipherInScope(item: ScopedItem, enabled: ReadonlySet<string> | null): boolean {
  if (!enabled) return true;
  return scopesOf(item).some((scope) => enabled.has(scope));
}

/**
 * The saved choice for one account, in `storage.local` (see src/storage/scopes.ts). Per browser
 * profile on purpose: a work profile and a personal profile can show different vaults of the
 * same account, and the choice never reaches the server or other devices.
 */
export interface ScopeRecord {
  /** The account this choice belongs to; another account starts fresh. */
  userId: string;
  /** Scopes shown. Anything not listed is hidden, so unknown scopes fail closed. */
  enabled: ScopeId[];
  /** Every scope this profile has seen, so a new organization can be told apart. */
  known: ScopeId[];
  /** Scopes that appeared since the user last looked at the setting (they start hidden). */
  fresh: ScopeId[];
}

/**
 * Bring the record up to date with the scopes the vault has now. The first time, everything is
 * shown (today's behaviour). After that, a scope never seen before starts hidden and is marked
 * fresh, so a new work organization doesn't appear in a personal profile on its own.
 * Returns the same object when nothing changed.
 */
export function reconcileScopes(
  record: ScopeRecord | null,
  userId: string,
  current: readonly ScopeId[],
): ScopeRecord {
  if (!record || record.userId !== userId) {
    return { userId, enabled: [...current], known: [...current], fresh: [] };
  }
  const known = new Set(record.known);
  const added = current.filter((scope) => !known.has(scope));
  if (added.length === 0) return record;
  return {
    ...record,
    known: [...record.known, ...added],
    fresh: [...record.fresh, ...added.filter((scope) => !record.fresh.includes(scope))],
  };
}

/** Drop anything malformed from a stored record, so a bad value can't break the worker. */
export function sanitizeScopeRecord(input: unknown): ScopeRecord | null {
  if (typeof input !== 'object' || input === null) return null;
  const value = input as Record<string, unknown>;
  if (typeof value.userId !== 'string') return null;
  const list = (v: unknown): ScopeId[] =>
    Array.isArray(v) ? [...new Set(v.filter(isScopeId))] : [];
  return {
    userId: value.userId,
    enabled: list(value.enabled),
    known: list(value.known),
    fresh: list(value.fresh),
  };
}
