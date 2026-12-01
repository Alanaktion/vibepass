/**
 * Just enough of SignalR's MessagePack hub protocol to receive Bitwarden's push notifications.
 *
 * Both Bitwarden's notifications service and Vaultwarden speak SignalR over a WebSocket.
 * Vaultwarden only accepts the MessagePack protocol (as the official clients use), so that is
 * what this speaks. Messages are read, never trusted: anything malformed is dropped.
 * Protocol: https://github.com/dotnet/aspnetcore/blob/main/src/SignalR/docs/specs/HubProtocol.md
 */

const RECORD_SEPARATOR = 0x1e;

/** The text frame that opens a connection. */
export const HANDSHAKE_REQUEST = `{"protocol":"messagepack","version":1}\u001e`;

/** SignalR message types we act on. */
export const MessageType = {
  Invocation: 1,
  Ping: 6,
  Close: 7,
} as const;

/** One framed Ping message: length 2, then msgpack [6]. */
export const PING_FRAME: Uint8Array<ArrayBuffer> = new Uint8Array([0x02, 0x91, MessageType.Ping]);

export type HubMessage =
  | { type: typeof MessageType.Invocation; target: string; args: unknown[] }
  | { type: typeof MessageType.Ping }
  | { type: typeof MessageType.Close; error: string | null; allowReconnect: boolean };

/**
 * Parse the server's handshake answer: JSON ending in a record separator, possibly followed
 * by the first binary messages. Returns the error the server gave, if any, and the rest.
 */
export function parseHandshake(data: Uint8Array): { error: string | null; rest: Uint8Array } {
  const end = data.indexOf(RECORD_SEPARATOR);
  if (end < 0) throw new Error('Incomplete handshake');
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(data.subarray(0, end)));
  } catch {
    throw new Error('Unreadable handshake');
  }
  const error =
    body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? body.error
      : null;
  return { error, rest: data.subarray(end + 1) };
}

/** Split a binary frame into its length-prefixed messages and decode the ones we know. */
export function parseMessages(data: Uint8Array): HubMessage[] {
  const messages: HubMessage[] = [];
  let offset = 0;
  while (offset < data.length) {
    // Each message starts with its length as a little-endian base-128 varint (max 5 bytes).
    let length = 0;
    let shift = 0;
    let byte: number;
    do {
      if (offset >= data.length || shift > 28) throw new Error('Bad message length');
      byte = data[offset++] ?? 0;
      length += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    if (offset + length > data.length) throw new Error('Truncated message');
    const message = toHubMessage(decode(data.subarray(offset, offset + length)));
    if (message) messages.push(message);
    offset += length;
  }
  return messages;
}

function toHubMessage(value: unknown): HubMessage | null {
  if (!Array.isArray(value)) return null;
  const [type] = value as unknown[];
  if (type === MessageType.Invocation) {
    // [1, headers, invocationId, target, arguments, streamIds?]
    const target: unknown = value[3];
    const args: unknown = value[4];
    if (typeof target !== 'string' || !Array.isArray(args)) return null;
    return { type, target, args: args as unknown[] };
  }
  if (type === MessageType.Ping) return { type };
  if (type === MessageType.Close) {
    // [7, error, allowReconnect?]
    const error: unknown = value[1];
    return {
      type,
      error: typeof error === 'string' ? error : null,
      allowReconnect: value[2] !== false,
    };
  }
  return null;
}

/** Decode one MessagePack value. Timestamps become Dates; other extensions are dropped. */
export function decode(bytes: Uint8Array): unknown {
  const reader = new Reader(bytes);
  const value = reader.value(0);
  if (reader.offset !== bytes.length) throw new Error('Trailing bytes');
  return value;
}

const MAX_DEPTH = 32;

class Reader {
  offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  value(depth: number): unknown {
    if (depth > MAX_DEPTH) throw new Error('Too deeply nested');
    const b = this.u8();
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 0x100;
    if (b >= 0x80 && b <= 0x8f) return this.map(b & 0x0f, depth);
    if (b >= 0x90 && b <= 0x9f) return this.array(b & 0x0f, depth);
    if (b >= 0xa0 && b <= 0xbf) return this.str(b & 0x1f);
    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.take(this.u8());
      case 0xc5:
        return this.take(this.u16());
      case 0xc6:
        return this.take(this.u32());
      case 0xc7:
        return this.ext(this.u8());
      case 0xc8:
        return this.ext(this.u16());
      case 0xc9:
        return this.ext(this.u32());
      case 0xca:
        return this.read(4, (o) => this.view.getFloat32(o));
      case 0xcb:
        return this.read(8, (o) => this.view.getFloat64(o));
      case 0xcc:
        return this.u8();
      case 0xcd:
        return this.u16();
      case 0xce:
        return this.u32();
      case 0xcf:
        return Number(this.read(8, (o) => this.view.getBigUint64(o)));
      case 0xd0:
        return this.read(1, (o) => this.view.getInt8(o));
      case 0xd1:
        return this.read(2, (o) => this.view.getInt16(o));
      case 0xd2:
        return this.read(4, (o) => this.view.getInt32(o));
      case 0xd3:
        return Number(this.read(8, (o) => this.view.getBigInt64(o)));
      case 0xd4:
        return this.ext(1);
      case 0xd5:
        return this.ext(2);
      case 0xd6:
        return this.ext(4);
      case 0xd7:
        return this.ext(8);
      case 0xd8:
        return this.ext(16);
      case 0xd9:
        return this.str(this.u8());
      case 0xda:
        return this.str(this.u16());
      case 0xdb:
        return this.str(this.u32());
      case 0xdc:
        return this.array(this.u16(), depth);
      case 0xdd:
        return this.array(this.u32(), depth);
      case 0xde:
        return this.map(this.u16(), depth);
      case 0xdf:
        return this.map(this.u32(), depth);
      default:
        throw new Error('Unknown MessagePack type');
    }
  }

  private read<T>(size: number, get: (offset: number) => T): T {
    if (this.offset + size > this.bytes.length) throw new Error('Truncated value');
    const value = get(this.offset);
    this.offset += size;
    return value;
  }

  private u8(): number {
    return this.read(1, (o) => this.view.getUint8(o));
  }

  private u16(): number {
    return this.read(2, (o) => this.view.getUint16(o));
  }

  private u32(): number {
    return this.read(4, (o) => this.view.getUint32(o));
  }

  private take(size: number): Uint8Array {
    return this.read(size, (o) => this.bytes.slice(o, o + size));
  }

  private str(size: number): string {
    return new TextDecoder().decode(this.take(size));
  }

  private array(size: number, depth: number): unknown[] {
    // Every element takes at least one byte, so a bigger count can only be garbage.
    if (size > this.bytes.length - this.offset) throw new Error('Bad array length');
    const out: unknown[] = [];
    for (let i = 0; i < size; i++) out.push(this.value(depth + 1));
    return out;
  }

  private map(size: number, depth: number): Record<string, unknown> {
    if (size * 2 > this.bytes.length - this.offset) throw new Error('Bad map length');
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (let i = 0; i < size; i++) {
      const key = this.value(depth + 1);
      const value = this.value(depth + 1);
      if (typeof key === 'string' || typeof key === 'number') out[String(key)] = value;
    }
    return out;
  }

  private ext(size: number): Date | null {
    const type = this.read(1, (o) => this.view.getInt8(o));
    const data = this.take(size);
    if (type !== -1) return null;
    // The MessagePack timestamp extension, in its 32, 64 and 96-bit forms.
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (size === 4) return new Date(view.getUint32(0) * 1000);
    if (size === 8) {
      const high = view.getUint32(0);
      const nanos = high >>> 2;
      const seconds = (high & 0x3) * 2 ** 32 + view.getUint32(4);
      return new Date(seconds * 1000 + nanos / 1e6);
    }
    if (size === 12) {
      const nanos = view.getUint32(0);
      const seconds = Number(view.getBigInt64(4));
      return new Date(seconds * 1000 + nanos / 1e6);
    }
    return null;
  }
}
