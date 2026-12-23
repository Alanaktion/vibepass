import { KdfType, type KdfConfig } from '../crypto/types';
import type { ErrorCode } from '../shared/errors';
import { fetchUpload, type UploadHooks, type Uploader } from '../shared/upload';
import {
  TwoFactorProvider,
  type AttachmentRequest,
  type AttachmentResponse,
  type AttachmentUploadResponse,
  type AuthRequestResponse,
  type DeviceInfo,
  type CipherResponse,
  type FolderRequest,
  type FolderResponse,
  type PasswordTokenRequest,
  type PreloginResponse,
  type ServerConfig,
  type SyncResponse,
  type TokenResponse,
} from './types';

/** A request the server rejected, with the most useful message we could find in the body. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** What the login screen needs to ask for a two-step login code. No secrets. */
export interface TwoFactorDetails {
  /** Providers the account has turned on, in the server's order. */
  providers: TwoFactorProvider[];
  /** Masked address the server will email a code to, for the email provider. */
  emailHint: string | null;
}

/** The account has two-step login turned on; ask for a code and send the token request again. */
export class TwoFactorRequiredError extends ApiError {
  readonly code: ErrorCode = 'two-factor-required';
  readonly details: TwoFactorDetails;

  /**
   * The server's parameters per provider (`TwoFactorProviders2`): WebAuthn's assertion options,
   * Duo's AuthUrl. Kept in the worker; only `details` goes to the popup.
   */
  readonly params: Record<string, unknown>;

  constructor(
    providers: TwoFactorProvider[],
    emailHint: string | null = null,
    params: Record<string, unknown> = {},
  ) {
    super('Enter your two-step login code', 400);
    this.name = 'TwoFactorRequiredError';
    this.details = { providers, emailHint };
    this.params = params;
  }

  get providers(): TwoFactorProvider[] {
    return this.details.providers;
  }
}

/** Bitwarden asks new devices (without two-step login) for a code it emails to the account. */
export class NewDeviceVerificationError extends ApiError {
  readonly code: ErrorCode = 'new-device-verification';

  constructor() {
    super('Enter the verification code Bitwarden emailed you', 400);
    this.name = 'NewDeviceVerificationError';
  }
}

/** The server refused a save because another client changed the item since our last sync. */
export class ConflictError extends ApiError {
  readonly code: ErrorCode = 'conflict';

  constructor() {
    super('This item was changed on another device since your last sync', 400);
    this.name = 'ConflictError';
  }
}

/**
 * Sent as `Bitwarden-Client-Version` on every request: the Bitwarden release whose vault format
 * Vibepass keeps up with, not Vibepass's own version. Servers decide by it what a client can
 * handle: both leave SSH keys out of a sync below 2024.12.0, so a lower number makes them vanish
 * from the vault, and both refuse logins without it (Vaultwarden since 1.38).
 *
 * Keep it below 2025.11.0 until Vibepass supports V2-encryption accounts: Bitwarden servers let
 * those log in from there (2026.10.1 on newer ones), and add bank accounts, passports, and
 * driver's licenses at 2026.2.0.
 */
export const CLIENT_VERSION = '2025.8.0';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Client for a self-hosted Bitwarden or Vaultwarden server. It only speaks HTTP: it never sees
 * the master password or any key, just the derived login hash and tokens.
 */
export class ApiClient {
  readonly baseUrl: string;
  private accessToken: string | null = null;
  private readonly fetch: FetchLike;
  private readonly upload: Uploader;

  constructor(
    config: ServerConfig,
    fetchImpl: FetchLike = (input, init) => fetch(input, init),
    upload: Uploader = fetchUpload(fetchImpl),
  ) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.fetch = fetchImpl;
    this.upload = upload;
  }

  get identityUrl(): string {
    return `${this.baseUrl}/identity`;
  }

  get apiUrl(): string {
    return `${this.baseUrl}/api`;
  }

  get notificationsUrl(): string {
    return `${this.baseUrl}/notifications/hub`;
  }

  setAccessToken(token: string | null): void {
    this.accessToken = token;
  }

  get isAuthenticated(): boolean {
    return this.accessToken !== null;
  }

  /** KDF settings for an account. Unknown emails get server defaults, by design. */
  async prelogin(email: string): Promise<{ kdf: KdfConfig; salt: string | null }> {
    const body = await this.json<PreloginResponse>(`${this.identityUrl}/accounts/prelogin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    return {
      kdf: kdfFromWire(body.kdf, body.kdfIterations, body.kdfMemory, body.kdfParallelism),
      salt: body.salt ?? null,
    };
  }

  async login({
    email,
    masterPasswordHash,
    device,
    challenge,
    authRequestId,
  }: PasswordTokenRequest): Promise<TokenResponse> {
    const form = new URLSearchParams({
      grant_type: 'password',
      username: email,
      password: masterPasswordHash,
      scope: 'api offline_access',
      client_id: 'browser',
      deviceType: String(device.type),
      deviceIdentifier: device.identifier,
      deviceName: device.name,
    });
    if (challenge?.twoFactor) {
      form.set('twoFactorToken', challenge.twoFactor.token.replace(/\s+/g, ''));
      form.set('twoFactorProvider', String(challenge.twoFactor.provider));
      form.set('twoFactorRemember', challenge.twoFactor.remember ? '1' : '0');
    }
    if (challenge?.newDeviceOtp) form.set('newDeviceOtp', challenge.newDeviceOtp.trim());
    if (authRequestId) form.set('authRequest', authRequestId);
    const token = await this.json<TokenResponse>(`${this.identityUrl}/connect/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'Device-Type': String(device.type),
      },
      body: form.toString(),
    });
    this.accessToken = token.access_token;
    return token;
  }

  async refresh(refreshToken: string): Promise<TokenResponse> {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: 'browser',
      refresh_token: refreshToken,
    });
    const token = await this.json<TokenResponse>(`${this.identityUrl}/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: form.toString(),
    });
    this.accessToken = token.access_token;
    return token;
  }

  /**
   * Ask the server to email a two-step login code. Needs the login hash, like the token call, or
   * an approved auth request's id and access code.
   */
  async sendEmailLoginCode(
    email: string,
    proof:
      { masterPasswordHash: string } | { authRequestId: string; authRequestAccessCode: string },
    deviceIdentifier: string,
  ): Promise<void> {
    await this.request(`${this.apiUrl}/two-factor/send-email-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, ...proof, deviceIdentifier }),
    });
  }

  /**
   * Whether this browser logged in to the account before. Servers only take device login
   * requests from known devices, so the popup offers it only then.
   */
  async knownDevice(email: string, deviceIdentifier: string): Promise<boolean> {
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(email)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const body = await this.json<unknown>(`${this.apiUrl}/devices/knowndevice`, {
      headers: { 'X-Request-Email': encoded, 'X-Device-Identifier': deviceIdentifier },
    });
    return body === true;
  }

  /** Start "log in with device": ask the account's logged-in devices to approve this one. */
  async createAuthRequest(
    body: { email: string; publicKey: string; accessCode: string; type: number },
    device: DeviceInfo,
  ): Promise<AuthRequestResponse> {
    return this.json<AuthRequestResponse>(`${this.apiUrl}/auth-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Device-Type': String(device.type),
        'Device-Identifier': device.identifier,
      },
      body: JSON.stringify({ ...body, deviceIdentifier: device.identifier }),
    });
  }

  /**
   * Whether a device answered our auth request yet. Anonymous; the access code proves it's ours,
   * and Vaultwarden also checks the device type matches the request's.
   */
  async authRequestStatus(
    id: string,
    accessCode: string,
    deviceType: number,
  ): Promise<AuthRequestResponse> {
    return this.json<AuthRequestResponse>(
      `${this.apiUrl}/auth-requests/${encodeURIComponent(id)}/response?code=${encodeURIComponent(accessCode)}`,
      { headers: { 'Device-Type': String(deviceType) } },
    );
  }

  /** Ask Bitwarden to email a new device verification code again. */
  async resendNewDeviceOtp(email: string, masterPasswordHash: string): Promise<void> {
    await this.request(`${this.apiUrl}/accounts/resend-new-device-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, masterPasswordHash }),
    });
  }

  /** When the account's vault last changed, in epoch ms. Cheap, so background sync polls it. */
  async revisionDate(): Promise<number> {
    const body = await this.json<unknown>(`${this.apiUrl}/accounts/revision-date`, {
      headers: this.authHeaders(),
    });
    const value = typeof body === 'number' ? body : Date.parse(String(body));
    if (!Number.isFinite(value)) throw new ApiError('The server sent an unreadable revision', 200);
    return value;
  }

  /** Download metadata for an attachment, including a short-lived URL for the encrypted file. */
  async attachment(cipherId: string, attachmentId: string): Promise<AttachmentResponse> {
    return await this.json<AttachmentResponse>(
      `${this.apiUrl}/ciphers/${encodeURIComponent(cipherId)}/attachment/${encodeURIComponent(attachmentId)}`,
      { headers: this.authHeaders() },
    );
  }

  /** Fetch an encrypted attachment. Only from the server's own origin, without our token. */
  async download(url: string): Promise<Uint8Array> {
    const target = new URL(url, this.baseUrl);
    if (target.origin !== new URL(this.baseUrl).origin) {
      throw new ApiError('Attachments stored outside your server are not supported yet', 0);
    }
    const response = await this.request(target.href, {});
    return new Uint8Array(await response.arrayBuffer());
  }

  async sync(): Promise<SyncResponse> {
    return await this.json<SyncResponse>(`${this.apiUrl}/sync?excludeDomains=false`, {
      headers: this.authHeaders(),
    });
  }

  // --- Writes ------------------------------------------------------------------------------
  // Every write returns the server's new copy (or nothing), and the caller updates its state
  // from that, so a failed request never leaves a half-applied change behind.

  /** Create a personal item. */
  async createCipher(body: Record<string, unknown>): Promise<CipherResponse> {
    return this.write<CipherResponse>('POST', '/ciphers', body);
  }

  /** Replace an item. The server refuses it if `lastKnownRevisionDate` is stale. */
  async updateCipher(id: string, body: Record<string, unknown>): Promise<CipherResponse> {
    return this.write<CipherResponse>('PUT', `/ciphers/${encodeURIComponent(id)}`, body);
  }

  /** Create an item in an organization, in the given collections. */
  async createOrgCipher(
    cipher: Record<string, unknown>,
    collectionIds: string[],
  ): Promise<CipherResponse> {
    return this.write<CipherResponse>('POST', '/ciphers/create', { cipher, collectionIds });
  }

  /** Move a personal item into an organization; `cipher` is encrypted for the organization. */
  async shareCipher(
    id: string,
    cipher: Record<string, unknown>,
    collectionIds: string[],
  ): Promise<CipherResponse> {
    return this.write<CipherResponse>('PUT', `/ciphers/${encodeURIComponent(id)}/share`, {
      cipher,
      collectionIds,
    });
  }

  /**
   * Change which collections an organization item is in. Newer servers answer with
   * `{ cipher, unavailable }`; older ones only have the original route, which answers with the
   * item itself.
   */
  async updateCipherCollections(
    id: string,
    collectionIds: string[],
  ): Promise<{ cipher: CipherResponse | null; unavailable: boolean }> {
    const path = `/ciphers/${encodeURIComponent(id)}/collections`;
    try {
      const answer = await this.write<{ cipher?: CipherResponse | null; unavailable?: boolean }>(
        'PUT',
        `${path}_v2`,
        { collectionIds },
      );
      return { cipher: answer.cipher ?? null, unavailable: answer.unavailable === true };
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 405)) {
        throw error;
      }
    }
    const cipher = await this.write<CipherResponse>('PUT', path, { collectionIds });
    return { cipher, unavailable: false };
  }

  /** Change only the folder and favorite flag, without re-encrypting the item. */
  async updateCipherPartial(
    id: string,
    body: { folderId: string | null; favorite: boolean },
  ): Promise<CipherResponse> {
    return this.write<CipherResponse>('PUT', `/ciphers/${encodeURIComponent(id)}/partial`, body);
  }

  /** The server's current copy of one item. */
  async cipher(id: string): Promise<CipherResponse> {
    return this.json<CipherResponse>(`${this.apiUrl}/ciphers/${encodeURIComponent(id)}/details`, {
      headers: this.authHeaders(),
    });
  }

  /** Reserve a place for an attachment. The encrypted file follows with `uploadAttachment`. */
  async createAttachment(
    cipherId: string,
    body: AttachmentRequest,
  ): Promise<AttachmentUploadResponse> {
    const path = `/ciphers/${encodeURIComponent(cipherId)}/attachment/v2`;
    return this.write<AttachmentUploadResponse>('POST', path, body);
  }

  /**
   * Send an encrypted file to the server itself ("direct" upload). Like the official clients,
   * this uses the API's own address and not the `url` in the answer, so the token can't be sent
   * anywhere else.
   */
  async uploadAttachment(
    cipherId: string,
    attachmentId: string,
    fileName: string,
    data: Blob,
    hooks: UploadHooks = {},
  ): Promise<void> {
    const reply = await this.upload(
      {
        url: `${this.apiUrl}/ciphers/${encodeURIComponent(cipherId)}/attachment/${encodeURIComponent(attachmentId)}`,
        headers: { ...this.authHeaders(), 'Bitwarden-Client-Version': CLIENT_VERSION },
        field: 'data',
        fileName,
        data,
      },
      hooks,
    );
    if (reply.status === 0) throw new ApiError(`Could not reach ${this.baseUrl}`, 0);
    if (reply.status >= 200 && reply.status < 300) return;
    let body: unknown = null;
    try {
      body = JSON.parse(reply.body);
    } catch {
      // Not from the vault server: often a proxy in front of it with a smaller limit.
      if (reply.status === 413) {
        throw new ApiError(
          'Your server refused a file this large. A proxy in front of it may have a lower limit.',
          413,
        );
      }
    }
    throw errorFrom(reply.status, body);
  }

  async deleteAttachment(cipherId: string, attachmentId: string): Promise<void> {
    await this.writeEmpty(
      'DELETE',
      `/ciphers/${encodeURIComponent(cipherId)}/attachment/${encodeURIComponent(attachmentId)}`,
    );
  }

  /** Move an item to the trash. */
  async softDeleteCipher(id: string): Promise<void> {
    await this.writeEmpty('PUT', `/ciphers/${encodeURIComponent(id)}/delete`);
  }

  /** Take an item out of the trash. */
  async restoreCipher(id: string): Promise<CipherResponse> {
    return this.write<CipherResponse>('PUT', `/ciphers/${encodeURIComponent(id)}/restore`);
  }

  /** Delete an item for good. */
  async deleteCipher(id: string): Promise<void> {
    await this.writeEmpty('DELETE', `/ciphers/${encodeURIComponent(id)}`);
  }

  async createFolder(body: FolderRequest): Promise<FolderResponse> {
    return this.write<FolderResponse>('POST', '/folders', body);
  }

  async updateFolder(id: string, body: FolderRequest): Promise<FolderResponse> {
    return this.write<FolderResponse>('PUT', `/folders/${encodeURIComponent(id)}`, body);
  }

  /** Delete a folder. Its items stay, with no folder. */
  async deleteFolder(id: string): Promise<void> {
    await this.writeEmpty('DELETE', `/folders/${encodeURIComponent(id)}`);
  }

  private write<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.json<T>(`${this.apiUrl}${path}`, this.writeInit(method, body));
  }

  private async writeEmpty(method: string, path: string, body?: unknown): Promise<void> {
    await this.request(`${this.apiUrl}${path}`, this.writeInit(method, body));
  }

  private writeInit(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { ...this.authHeaders(), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
  }

  private authHeaders(): Record<string, string> {
    if (!this.accessToken) throw new ApiError('Not logged in', 401);
    return { Authorization: `Bearer ${this.accessToken}` };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetch(url, {
        ...init,
        headers: {
          'Bitwarden-Client-Version': CLIENT_VERSION,
          ...(init.headers as Record<string, string> | undefined),
        },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
    } catch {
      throw new ApiError(`Could not reach ${this.baseUrl}`, 0);
    }
    if (!response.ok) {
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // Fall through to the status-based message.
      }
      throw errorFrom(response.status, body);
    }
    return response;
  }

  private async json<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          'Bitwarden-Client-Version': CLIENT_VERSION,
          ...(init.headers as Record<string, string>),
        },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
    } catch {
      throw new ApiError(`Could not reach ${this.baseUrl}`, 0);
    }
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON error pages (proxies, 404s) fall through to the status-based message.
    }
    if (!response.ok) throw errorFrom(response.status, body);
    if (body === null)
      throw new ApiError('The server sent an empty or unreadable response', response.status);
    return body as T;
  }
}

export function kdfFromWire(
  type: KdfType,
  iterations: number,
  memory?: number | null,
  parallelism?: number | null,
): KdfConfig {
  if (type === KdfType.Argon2id) {
    if (!memory || !parallelism) throw new Error('Server sent incomplete Argon2id settings');
    return { type: KdfType.Argon2id, iterations, memoryMiB: memory, parallelism };
  }
  // Servers send plain numbers, so an unknown type can still arrive at runtime.
  if ((type as number) !== 0) throw new Error(`Unsupported key derivation type ${String(type)}`);
  return { type: KdfType.PBKDF2_SHA256, iterations };
}

function errorFrom(status: number, body: unknown): ApiError {
  const data = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (Array.isArray(data.TwoFactorProviders) || isObject(data.TwoFactorProviders2)) {
    return twoFactorError(data);
  }
  const model = (data.ErrorModel ?? data.errorModel) as
    { Message?: unknown; message?: unknown } | undefined;
  const candidates = [
    model?.Message,
    model?.message,
    data.message,
    data.Message,
    data.error_description,
  ];
  const message = candidates.find((c): c is string => typeof c === 'string' && c !== '');
  if (data.error === 'device_error' || /new device verification required/i.test(message ?? '')) {
    return new NewDeviceVerificationError();
  }
  if (
    data.error_description === 'invalid_username_or_password' ||
    (data.error === 'invalid_grant' && !message)
  ) {
    return new ApiError('Email or master password is incorrect', status);
  }
  // Vaultwarden's wording, then Bitwarden's.
  if (
    /(client copy of this (cipher|item)|cannot be saved because it) is out of date/i.test(
      message ?? '',
    )
  ) {
    return new ConflictError();
  }
  if (status === 401) return new ApiError('Your session expired. Log in again.', status);
  return new ApiError(message ?? `Server error (${String(status)})`, status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Servers send the provider list as an array, a keyed object with parameters, or both. */
function twoFactorError(data: Record<string, unknown>): TwoFactorRequiredError {
  const params = isObject(data.TwoFactorProviders2) ? data.TwoFactorProviders2 : {};
  const ids = Array.isArray(data.TwoFactorProviders)
    ? (data.TwoFactorProviders as unknown[]).map(Number)
    : Object.keys(params).map(Number);
  const providers = [...new Set(ids)].filter(
    (id): id is TwoFactorProvider => Number.isInteger(id) && id in TwoFactorProvider,
  );
  const email = params[String(TwoFactorProvider.Email)];
  const hint = isObject(email) && typeof email.Email === 'string' ? email.Email : null;
  return new TwoFactorRequiredError(providers, hint, params);
}

/** Trim whitespace and trailing slashes, and require http(s). */
export function normalizeBaseUrl(input: string): string {
  const url = new URL(input.trim());
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Server URL must use http or https');
  }
  const loopback =
    ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d+){3}$/.test(url.hostname);
  if (url.protocol === 'http:' && !loopback) throw new Error('Use HTTPS for a remote vault server');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
