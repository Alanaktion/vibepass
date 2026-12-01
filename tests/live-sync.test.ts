import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decode, HANDSHAKE_REQUEST, parseHandshake, parseMessages } from '../src/api/signalr';
import {
  createLiveSync,
  hubUrl,
  PING_INTERVAL_MS,
  PushType,
  SYNC_DEBOUNCE_MS,
  type LiveSyncDeps,
  type SocketLike,
} from '../src/background/live-sync';
import { VaultService } from '../src/background/service';
import { createSearchIndex } from '../src/search';
import { VaultState } from '../src/vault/state';
import { officialVaults } from './fixtures';
import { createTestService, fakeServer } from './helpers';

// --- A tiny MessagePack encoder, enough to play the server ------------------------------------

type Packable = null | boolean | number | string | Date | Packable[] | { [key: string]: Packable };

function pack(value: Packable): number[] {
  if (value === null) return [0xc0];
  if (value === true) return [0xc3];
  if (value === false) return [0xc2];
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value < 128) return [value];
    if (Number.isInteger(value) && value >= 0 && value < 0x10000) {
      return [0xcd, value >> 8, value & 0xff];
    }
    const out = new Uint8Array(9);
    out[0] = 0xcb;
    new DataView(out.buffer).setFloat64(1, value);
    return [...out];
  }
  if (typeof value === 'string') {
    const bytes = [...new TextEncoder().encode(value)];
    if (bytes.length < 32) return [0xa0 | bytes.length, ...bytes];
    return [0xd9, bytes.length, ...bytes];
  }
  if (value instanceof Date) {
    // Timestamp 96: nanoseconds, then signed seconds.
    const out = new Uint8Array(15);
    const view = new DataView(out.buffer);
    out[0] = 0xc7;
    out[1] = 12;
    view.setInt8(2, -1);
    const ms = value.getTime();
    view.setUint32(3, (ms % 1000) * 1e6);
    view.setBigInt64(7, BigInt(Math.floor(ms / 1000)));
    return [...out];
  }
  if (Array.isArray(value)) return [0x90 | value.length, ...value.flatMap(pack)];
  const entries = Object.entries(value);
  return [0x80 | entries.length, ...entries.flatMap(([k, v]) => [...pack(k), ...pack(v)])];
}

function frame(message: Packable): number[] {
  const body = pack(message);
  const length: number[] = [];
  let n = body.length;
  do {
    let byte = n & 0x7f;
    n >>= 7;
    if (n > 0) byte |= 0x80;
    length.push(byte);
  } while (n > 0);
  return [...length, ...body];
}

const DEVICE = 'device-ours';
const USER = '1b8a4c2e-0000-4000-8000-000000000001';

function push(type: number, context: string | null = 'device-other', payload: Packable = {}) {
  return frame([
    1,
    {},
    null,
    'ReceiveMessage',
    [{ ContextId: context, Type: type, Payload: payload }],
  ]);
}

// --- A fake WebSocket ---------------------------------------------------------------------------

class FakeSocket implements SocketLike {
  binaryType = 'blob';
  readyState = 0;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(bytes: number[]): void {
    this.onmessage?.({ data: new Uint8Array(bytes).buffer });
  }

  /** Vaultwarden's handshake answer, as one binary frame. */
  shakeHands(...messages: number[][]): void {
    this.receive([0x7b, 0x7d, 0x1e, ...messages.flat()]);
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function setup(overrides: Partial<LiveSyncDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const calls = { sync: 0, catchUp: 0, logout: 0, connected: [] as boolean[] };
  const live = createLiveSync({
    target: () =>
      Promise.resolve({
        url: 'https://vault.example.com/notifications/hub',
        accessToken: 'token-1',
        deviceId: DEVICE,
        userId: USER,
      }),
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    sync: () => {
      calls.sync++;
      return Promise.resolve();
    },
    catchUp: () => {
      calls.catchUp++;
      return Promise.resolve();
    },
    logout: () => {
      calls.logout++;
      return Promise.resolve();
    },
    onConnected: (on) => calls.connected.push(on),
    random: () => 1,
    ...overrides,
  });
  const last = () => sockets.at(-1)!;
  return { live, sockets, calls, last };
}

/** Let the pending target() promise settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('SignalR MessagePack codec', () => {
  it('decodes the value types the hub sends', () => {
    const when = new Date('2026-12-01T19:17:34.123Z');
    const value = decode(
      new Uint8Array(pack({ a: [1, 'two', null, true, 300], when, neg: -1.5 })),
    ) as Record<string, unknown>;
    expect(value).toEqual({ a: [1, 'two', null, true, 300], when, neg: -1.5 });
  });

  it('decodes negative fixints and the 32-bit timestamp', () => {
    expect(decode(new Uint8Array([0xff]))).toBe(-1);
    expect(decode(new Uint8Array([0xd6, 0xff, 0, 0, 0, 10]))).toEqual(new Date(10_000));
  });

  it('splits length-prefixed messages and ignores unknown ones', () => {
    const big = 'x'.repeat(200); // a length prefix longer than one byte
    const bytes = new Uint8Array([
      ...frame([6]),
      ...frame([3, {}, 'id', big]),
      ...frame([1, {}, null, 'ReceiveMessage', [big]]),
      ...frame([7, 'bye', false]),
    ]);
    expect(parseMessages(bytes)).toEqual([
      { type: 6 },
      { type: 1, target: 'ReceiveMessage', args: [big] },
      { type: 7, error: 'bye', allowReconnect: false },
    ]);
  });

  it('rejects truncated and malformed input', () => {
    expect(() => parseMessages(new Uint8Array([0x05, 0x91]))).toThrow();
    expect(() => parseMessages(new Uint8Array([0x01, 0xc1]))).toThrow();
    // An array that claims more elements than there are bytes.
    expect(() => decode(new Uint8Array([0xdd, 0xff, 0xff, 0xff, 0xff]))).toThrow();
    expect(() => parseHandshake(new Uint8Array([0x7b]))).toThrow();
  });

  it('reads the handshake answer and what follows it', () => {
    const ok = parseHandshake(new Uint8Array([0x7b, 0x7d, 0x1e, 0x02, 0x91, 0x06]));
    expect(ok.error).toBeNull();
    expect(parseMessages(ok.rest)).toEqual([{ type: 6 }]);
    const refused = parseHandshake(new TextEncoder().encode('{"error":"nope"}\u001e'));
    expect(refused.error).toBe('nope');
  });
});

describe('live sync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds the hub URL with the token in the query', () => {
    expect(hubUrl({ url: 'https://v.example/notifications/hub', accessToken: 'a b' })).toBe(
      'wss://v.example/notifications/hub?access_token=a+b',
    );
    expect(hubUrl({ url: 'http://127.0.0.1:8000/notifications/hub', accessToken: 't' })).toBe(
      'ws://127.0.0.1:8000/notifications/hub?access_token=t',
    );
  });

  it('connects while unlocked, shakes hands, and catches up', async () => {
    const { live, sockets, calls, last } = setup();
    live.update({ state: 'locked' });
    await settle();
    expect(sockets).toHaveLength(0);

    live.update({ state: 'unlocked' });
    live.update({ state: 'unlocked' });
    await settle();
    expect(sockets).toHaveLength(1);
    expect(last().url).toBe('wss://vault.example.com/notifications/hub?access_token=token-1');
    expect(last().binaryType).toBe('arraybuffer');
    last().open();
    expect(last().sent).toEqual([HANDSHAKE_REQUEST]);
    last().shakeHands();
    expect(live.connected).toBe(true);
    expect(calls.connected).toEqual([true]);
    expect(calls.catchUp).toBe(1);
  });

  it('syncs once for a burst of changes from other devices', async () => {
    const { live, calls, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().shakeHands(push(PushType.SyncCipherUpdate));
    last().receive([...push(PushType.SyncCipherCreate), ...push(PushType.SyncFolderDelete)]);
    expect(calls.sync).toBe(0);
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS);
    expect(calls.sync).toBe(1);

    last().receive(push(PushType.SyncVault));
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS);
    expect(calls.sync).toBe(2);
  });

  it('ignores its own changes, Sends, and unknown messages', async () => {
    const { live, calls, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().shakeHands();
    last().receive(push(PushType.SyncCipherUpdate, DEVICE.toUpperCase()));
    last().receive(push(12)); // SyncSendCreate
    last().receive(frame([1, {}, null, 'SomethingElse', [{ Type: 0 }]]));
    last().receive(frame([6]));
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS * 2);
    expect(calls.sync).toBe(0);
    expect(live.connected).toBe(true);
  });

  it('logs out only when the server ends this account', async () => {
    const { live, calls, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().shakeHands(push(PushType.LogOut, null, { UserId: 'someone-else' }));
    expect(calls.logout).toBe(0);
    last().receive(push(PushType.LogOut, null, { UserId: USER.toUpperCase(), Date: new Date() }));
    await settle();
    expect(calls.logout).toBe(1);
  });

  it('pings so the connection and the worker stay alive', async () => {
    const { live, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().shakeHands();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS * 2);
    expect(last().sent.slice(1)).toEqual([
      new Uint8Array([2, 0x91, 6]),
      new Uint8Array([2, 0x91, 6]),
    ]);
  });

  it('reconnects with growing backoff, and resets after a good connection', async () => {
    const { live, sockets, calls, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().drop();
    expect(live.connected).toBe(false);

    // random() = 1, so the waits are the ceiling: 2 s, then 4 s.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    last().drop();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    last().open();
    last().shakeHands();
    expect(calls.catchUp).toBe(1);
    last().drop();
    expect(calls.connected).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(4);
  });

  it('reconnects when the server closes the hub', async () => {
    const { live, sockets, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().shakeHands(frame([7, null, true]));
    expect(sockets[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
  });

  it('drops the connection on garbage and on a refused handshake', async () => {
    const { live, sockets, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    last().open();
    last().receive([...new TextEncoder().encode('{"error":"bad"}'), 0x1e]);
    expect(sockets[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    last().open();
    last().shakeHands([0x05, 0xc1]);
    expect(sockets[1]!.closed).toBe(true);
  });

  it('retries when the token cannot be fetched, and skips the wait when back online', async () => {
    let fail = true;
    const { live, sockets } = setup({
      target: () =>
        fail
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({
              url: 'https://v.example/notifications/hub',
              accessToken: 't',
              deviceId: DEVICE,
              userId: USER,
            }),
    });
    live.update({ state: 'unlocked' });
    await settle();
    expect(sockets).toHaveLength(0);
    fail = false;
    live.retryNow();
    await settle();
    expect(sockets).toHaveLength(1);
  });

  it('disconnects on lock and ignores the old socket afterwards', async () => {
    const { live, sockets, calls, last } = setup();
    live.update({ state: 'unlocked' });
    await settle();
    const first = last();
    first.open();
    first.shakeHands();
    live.update({ state: 'locked' });
    expect(first.closed).toBe(true);
    expect(live.connected).toBe(false);
    first.receive(push(PushType.SyncVault));
    first.drop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(calls.sync).toBe(0);
  });

  it('forgets a connect that was still fetching its token when the vault locked', async () => {
    let release!: () => void;
    const { live, sockets } = setup({
      target: () =>
        new Promise((resolve) => {
          release = () => {
            resolve({
              url: 'https://v.example/notifications/hub',
              accessToken: 't',
              deviceId: DEVICE,
              userId: USER,
            });
          };
        }),
    });
    live.update({ state: 'unlocked' });
    live.update({ state: 'locked' });
    release();
    await settle();
    expect(sockets).toHaveLength(0);
  });
});

describe('VaultService live sync target', () => {
  const fixture = officialVaults.pbkdf2;
  const LOGIN = {
    serverUrl: 'https://vault.example.com/',
    email: fixture.email,
    masterPassword: fixture.password,
  };

  function service(): { service: VaultService; server: ReturnType<typeof fakeServer> } {
    const server = fakeServer(fixture);
    const { service } = createTestService(new VaultState(), createSearchIndex(), server);
    return { service, server };
  }

  it('gives the hub URL and a token while unlocked, nothing while locked', async () => {
    const { service: s } = service();
    expect(await s.liveSyncTarget()).toBeNull();
    await s.login(LOGIN);
    const target = await s.liveSyncTarget();
    expect(target).toMatchObject({
      url: 'https://vault.example.com/notifications/hub',
      accessToken: expect.any(String) as string,
    });
    expect(target?.deviceId).toBeTruthy();
    await s.lock();
    expect(await s.liveSyncTarget()).toBeNull();
  });

  it('refreshes the token once when live sync and a sync need it together', async () => {
    const { service: s, server } = service();
    await s.login(LOGIN);
    await s.lock();
    await s.unlock(fixture.password);
    await Promise.all([s.liveSyncTarget(), s.sync(), s.liveSyncTarget()]);
    expect(server.refreshCount).toBe(1);
  });

  it('reports the connection in the status only while unlocked', async () => {
    const { service: s } = service();
    await s.login(LOGIN);
    s.setLiveSync(true);
    expect((await s.status()).liveSync).toBe(true);
    await s.lock();
    expect((await s.status()).liveSync).toBe(false);
  });
});
