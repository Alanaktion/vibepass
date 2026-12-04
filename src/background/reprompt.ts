/**
 * Master password re-prompt, once per popup session.
 *
 * Items with "master password re-prompt" ask for the password before their secrets are used.
 * Asking again for every reveal, copy, and edit in one sitting is tiring and teaches people to
 * turn the protection off, so once the user enters the password in an open popup, that popup may
 * use protected items until it closes or the vault locks.
 *
 * The popup holds a random session id and keeps a port to the worker open while it is showing;
 * the grant lives only in worker memory and only while that port is connected. The popup never
 * keeps the master password itself.
 *
 * A full-view tab (issue #15) can stay open for days, so its grant also ends 5 minutes after the
 * password was entered (Alan, 2026-12-04); then the next protected item asks again.
 */
import type { Runtime } from '../shared/browser';
import { FULL_VIEW_PORT_PREFIX, POPUP_PORT_PREFIX } from '../shared/messages';

const SESSION_ID = /^[0-9a-f]{32}$/;

/** How long a full-view tab may use protected items after the password was entered. */
export const FULL_VIEW_GRANT_MS = 5 * 60_000;

export class RepromptGrants {
  /** Sessions with a connected port, and how long a grant lasts (null: until it closes). */
  private readonly open = new Map<string, number | null>();
  /** Open sessions that passed the re-prompt, and when that grant ends. Keys ⊆ `open`. */
  private readonly verified = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A popup or full view connected; `ttlMs` limits each grant (full views). Returns false for
   * an id that is malformed or already in use.
   */
  connect(session: string, ttlMs: number | null = null): boolean {
    if (!SESSION_ID.test(session) || this.open.has(session)) return false;
    this.open.set(session, ttlMs);
    return true;
  }

  /** The popup closed (or the worker lost it): its grant goes with it. */
  disconnect(session: string): void {
    this.open.delete(session);
    this.verified.delete(session);
  }

  /** True when this popup session already entered the master password. */
  has(session: string | undefined): boolean {
    if (session === undefined) return false;
    const until = this.verified.get(session);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.verified.delete(session);
    return false;
  }

  /** Remember a correct master password for this session, if it is still open. */
  grant(session: string | undefined): void {
    if (session === undefined) return;
    const ttl = this.open.get(session);
    if (ttl === undefined) return;
    this.verified.set(session, ttl === null ? Infinity : this.now() + ttl);
  }

  /** Locking the vault ends every grant; open popups ask again after the next unlock. */
  revokeAll(): void {
    this.verified.clear();
  }
}

/**
 * Track popup ports. Only the extension's own pages may open a session, so a content script
 * (and the page it runs in) can never hold a grant.
 */
export function listenForPopups(
  onConnect: { addListener(listener: (port: Runtime.Port) => void): void },
  grants: RepromptGrants,
  extensionId: string,
  extensionUrl: string,
): void {
  onConnect.addListener((port) => {
    const full = port.name.startsWith(FULL_VIEW_PORT_PREFIX);
    if (!full && !port.name.startsWith(POPUP_PORT_PREFIX)) return;
    const sender = port.sender;
    const fromExtensionPage =
      sender?.id === extensionId && sender.url?.startsWith(extensionUrl) === true;
    const session = port.name.slice((full ? FULL_VIEW_PORT_PREFIX : POPUP_PORT_PREFIX).length);
    // Whatever the port's name says, a page in a tab is a full view and gets the short grant.
    const ttl = full || sender?.tab !== undefined ? FULL_VIEW_GRANT_MS : null;
    if (!fromExtensionPage || !grants.connect(session, ttl)) {
      port.disconnect();
      return;
    }
    port.onDisconnect.addListener(() => {
      grants.disconnect(session);
    });
    // The popup pings so Chrome keeps the worker (and the grant) alive; nothing to answer.
    port.onMessage.addListener(() => undefined);
  });
}
