/**
 * Live sync: listens to the server's notifications hub while the vault is unlocked, so changes
 * made on other devices show up in seconds instead of at the next 5-minute poll.
 *
 * The hub only says that something changed; the worker then runs its normal sync, so this adds
 * no new way for vault data to arrive. Polling stays on as the fallback: an MV3 worker can be
 * stopped at any time, and the sync alarm that wakes it also reconnects the hub.
 */
import {
  HANDSHAKE_REQUEST,
  MessageType,
  PING_FRAME,
  parseHandshake,
  parseMessages,
  type HubMessage,
} from '../api/signalr';
import { log } from '../shared/log';
import type { VaultStatus } from '../shared/messages';

/** Bitwarden's push notification types (NotificationType in the server), the ones we use. */
export const PushType = {
  SyncCipherUpdate: 0,
  SyncCipherCreate: 1,
  SyncLoginDelete: 2,
  SyncFolderDelete: 3,
  SyncCiphers: 4,
  SyncVault: 5,
  SyncOrgKeys: 6,
  SyncFolderCreate: 7,
  SyncFolderUpdate: 8,
  SyncCipherDelete: 9,
  SyncSettings: 10,
  LogOut: 11,
  SyncOrganizations: 17,
  SyncOrganizationStatusChanged: 18,
  SyncOrganizationCollectionSettingChanged: 19,
} as const;

const SYNC_TYPES = new Set<number>([
  PushType.SyncCipherUpdate,
  PushType.SyncCipherCreate,
  PushType.SyncLoginDelete,
  PushType.SyncFolderDelete,
  PushType.SyncCiphers,
  PushType.SyncVault,
  PushType.SyncOrgKeys,
  PushType.SyncFolderCreate,
  PushType.SyncFolderUpdate,
  PushType.SyncCipherDelete,
  PushType.SyncSettings,
  PushType.SyncOrganizations,
  PushType.SyncOrganizationStatusChanged,
  PushType.SyncOrganizationCollectionSettingChanged,
]);

/** Where to connect, for the unlocked account. The token is only ever put in the hub URL. */
export interface LiveSyncTarget {
  /** The hub's https URL, e.g. https://vault.example.com/notifications/hub */
  url: string;
  accessToken: string;
  /** This install's device identifier: pushes caused by our own writes carry it. */
  deviceId: string;
  userId: string;
}

/** The parts of WebSocket we use, so tests can stand in for it. */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface LiveSyncDeps {
  target(): Promise<LiveSyncTarget | null>;
  openSocket(url: string): SocketLike;
  /** Something changed on the server: sync now. */
  sync(): Promise<void>;
  /** Connected after a gap: sync if the server's revision moved. */
  catchUp(): Promise<void>;
  /** The server ended this session (password change, "log out all sessions"). */
  logout(): Promise<void>;
  /** Whether the hub is connected, for the status line. */
  onConnected(connected: boolean): void;
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** Client pings keep the connection, and a Chrome worker that holds it, alive. */
export const PING_INTERVAL_MS = 15_000;
/** Pushes often come in bursts (a bulk move); one sync covers them. */
export const SYNC_DEBOUNCE_MS = 250;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
const OPEN = 1;

export interface LiveSync {
  /** Follow the vault: connect while unlocked, disconnect otherwise. Safe to call often. */
  update(status: Pick<VaultStatus, 'state'>): void;
  /** The network came back: skip the backoff wait. */
  retryNow(): void;
  readonly connected: boolean;
}

export function createLiveSync(deps: LiveSyncDeps): LiveSync {
  const random = deps.random ?? Math.random;
  const later = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    deps.clearTimeout ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  let wanted = false;
  /** Bumped on every connect and stop, so events from an old socket are ignored. */
  let generation = 0;
  let socket: SocketLike | null = null;
  let connecting = false;
  let connected = false;
  let failures = 0;
  let retryTimer: unknown = null;
  let pingTimer: unknown = null;
  let syncTimer: unknown = null;

  function setConnected(on: boolean): void {
    if (connected === on) return;
    connected = on;
    deps.onConnected(on);
  }

  function clearTimer(handle: unknown): null {
    if (handle !== null) cancel(handle);
    return null;
  }

  function teardown(): void {
    generation++;
    retryTimer = clearTimer(retryTimer);
    pingTimer = clearTimer(pingTimer);
    syncTimer = clearTimer(syncTimer);
    connecting = false;
    const old = socket;
    socket = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close(1000);
      } catch {
        // Already closed.
      }
    }
    setConnected(false);
  }

  function scheduleRetry(): void {
    if (!wanted || retryTimer !== null) return;
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
    failures++;
    // Jitter so many clients don't reconnect to a restarted server at the same moment.
    const delay = Math.round(ceiling * (0.5 + random() / 2));
    retryTimer = later(() => {
      retryTimer = null;
      void connect();
    }, delay);
  }

  function lost(gen: number): void {
    if (gen !== generation) return;
    teardown();
    scheduleRetry();
  }

  async function connect(): Promise<void> {
    if (!wanted || socket || connecting) return;
    connecting = true;
    const gen = ++generation;
    let target: LiveSyncTarget | null;
    try {
      target = await deps.target();
    } catch {
      // Offline, or the token couldn't be refreshed; polling reports the real error.
      if (gen !== generation) return;
      connecting = false;
      scheduleRetry();
      return;
    }
    if (gen !== generation) return;
    connecting = false;
    if (!target) return;
    const { deviceId, userId } = target;

    let ws: SocketLike;
    try {
      ws = deps.openSocket(hubUrl(target));
    } catch {
      scheduleRetry();
      return;
    }
    socket = ws;
    ws.binaryType = 'arraybuffer';
    let shookHands = false;

    ws.onopen = () => {
      if (gen !== generation) return;
      ws.send(HANDSHAKE_REQUEST);
    };
    ws.onerror = () => {
      lost(gen);
    };
    ws.onclose = () => {
      lost(gen);
    };
    ws.onmessage = (event) => {
      if (gen !== generation) return;
      let bytes = toBytes(event.data);
      if (!bytes) return;
      try {
        if (!shookHands) {
          const { error, rest } = parseHandshake(bytes);
          if (error) {
            log.warn('notifications hub refused the connection');
            lost(gen);
            return;
          }
          shookHands = true;
          failures = 0;
          setConnected(true);
          startPings(ws, gen);
          // Anything that changed while we weren't listening.
          void deps.catchUp().catch(() => undefined);
          bytes = rest;
        }
        for (const message of parseMessages(bytes)) {
          handle(message, deviceId, userId, gen);
          if (gen !== generation) return;
        }
      } catch {
        log.warn('unreadable message from notifications hub');
        lost(gen);
      }
    };
  }

  function startPings(ws: SocketLike, gen: number): void {
    const tick = () => {
      if (gen !== generation) return;
      if (ws.readyState === OPEN) {
        try {
          ws.send(PING_FRAME);
        } catch {
          lost(gen);
          return;
        }
      }
      pingTimer = later(tick, PING_INTERVAL_MS);
    };
    pingTimer = later(tick, PING_INTERVAL_MS);
  }

  function handle(message: HubMessage, deviceId: string, userId: string, gen: number): void {
    if (message.type === MessageType.Close) {
      lost(gen);
      return;
    }
    if (message.type !== MessageType.Invocation) return;
    if (message.target.toLowerCase() !== 'receivemessage') return;
    const push = message.args[0];
    if (!push || typeof push !== 'object') return;
    const { ContextId: context, Type: type, Payload: payload } = push as Record<string, unknown>;
    if (typeof type !== 'number') return;
    // Our own saves already updated the vault.
    if (typeof context === 'string' && sameId(context, deviceId)) return;

    if (type === PushType.LogOut) {
      const who =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>).UserId
          : undefined;
      if (typeof who === 'string' && sameId(who, userId)) {
        void deps.logout().catch(() => undefined);
      }
      return;
    }
    if (SYNC_TYPES.has(type)) {
      syncTimer ??= later(() => {
        syncTimer = null;
        void deps.sync().catch(() => undefined);
      }, SYNC_DEBOUNCE_MS);
    }
  }

  return {
    update(status) {
      const shouldRun = status.state === 'unlocked';
      if (shouldRun && !wanted) {
        wanted = true;
        failures = 0;
      } else if (!shouldRun && wanted) {
        wanted = false;
        teardown();
        return;
      }
      if (wanted && !socket && !connecting && retryTimer === null) void connect();
    },
    retryNow() {
      if (!wanted || socket || connecting) return;
      retryTimer = clearTimer(retryTimer);
      failures = 0;
      void connect();
    },
    get connected() {
      return connected;
    },
  };
}

/** A real WebSocket behind the small interface live sync uses. */
export function openWebSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  const socket: SocketLike = {
    get binaryType() {
      return ws.binaryType;
    },
    set binaryType(type: string) {
      ws.binaryType = type === 'blob' ? 'blob' : 'arraybuffer';
    },
    get readyState() {
      return ws.readyState;
    },
    send: (data) => {
      ws.send(data);
    },
    close: (code) => {
      ws.close(code);
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.onopen = (event) => socket.onopen?.(event);
  ws.onmessage = (event: MessageEvent<unknown>) => socket.onmessage?.({ data: event.data });
  ws.onclose = (event) => socket.onclose?.(event);
  ws.onerror = (event) => socket.onerror?.(event);
  return socket;
}

/** The hub's WebSocket URL. The access token goes in the query, as the official clients do. */
export function hubUrl(target: Pick<LiveSyncTarget, 'url' | 'accessToken'>): string {
  const url = new URL(target.url);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('access_token', target.accessToken);
  return url.toString();
}

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function toBytes(data: unknown): Uint8Array | null {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}
