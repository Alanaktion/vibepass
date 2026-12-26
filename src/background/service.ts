import {
  ApiClient,
  ApiError,
  ConflictError,
  NewDeviceVerificationError,
  TwoFactorRequiredError,
} from '../api';
import {
  AUTH_REQUEST_AUTHENTICATE_AND_UNLOCK,
  TwoFactorProvider,
  type AttachmentResponse,
  type CipherResponse,
  type DeviceInfo,
  type LoginChallenge,
  type SyncResponse,
  type TokenResponse,
} from '../api/types';
import { kdfFromWire } from '../api/client';
import {
  decryptAuthRequestKey,
  decryptFile,
  encryptFile,
  fingerprintPhrase,
  makeAccessCode,
  makeAuthRequestKeys,
  decryptString,
  decryptUserKeyWithPassword,
  decryptUserKeyWithPin,
  fromBase64,
  keyFromPrf,
  makeCipherKey,
  protectUserKeyWithPin,
  wrapKey,
  deriveLoginKeys,
  emailSalt,
  encryptString,
  generate,
  generateForRules,
  generateSshKey,
  importSshKey,
  SshImportError,
  type SshImportProblem,
  type SshKeyPair,
  toBase64,
  unwrapKey,
  unwrapUserKey,
  type SymmetricKey,
} from '../crypto';
import { CodedError } from '../shared/errors';
import { RepromptGrants } from './reprompt';
import { PendingSshKeys } from './ssh-keys';
import { log } from '../shared/log';
import { MAX_ATTACHMENT_BYTES } from '../shared/attachment-port';
import { UploadStoppedError, type UploadHooks } from '../shared/upload';
import {
  NO_PIN,
  type AttachmentChange,
  type LoginRequest,
  type LoginTarget,
  type PendingLoginView,
  type PinOptions,
  type SaveItemRequest,
  type VaultStatus,
  type BulkRequest,
  type BulkResult,
} from '../shared/messages';
import type { PinDeps, PinEnvelope, PinRecord } from '../storage/pin';
import type { BiometricDeps, BiometricRecord } from '../storage/biometric';
import { verifyAssertion, type BiometricAssertion, type BiometricRequest } from './biometric';
import type { SearchIndex } from '../search';
import type { LiveSyncTarget } from './live-sync';
import type { CachedVault } from '../storage/vault-cache';
import type { Account } from '../storage/account';
import { PENDING_LOGIN_TTL_MS, type PendingLogin } from '../storage/pending-login';
import {
  PERSONAL_SCOPE,
  isScopeId,
  orgScope,
  reconcileScopes,
  isCipherInScope,
  type ScopeId,
  type ScopeRecord,
} from '../vault/scope';
import { matchScore } from '../vault/match';
import {
  WEBAUTHN_CONNECTOR,
  duoAuthUrl,
  duoResultFrom,
  isConnectorPage,
  webauthnConnectorUrl,
} from './two-factor-tabs';
import { activeOptions, HISTORY_LIMIT, type StoredGeneratorOptions } from '../storage/generator';
import type { UnlockedSession } from '../storage/session';
import {
  decryptCipher,
  decryptVault,
  emptyVault,
  ownerKeyFor,
  secretValue,
  toDetail,
  cipherKey,
  type DecryptedCipher,
} from '../vault/decrypt';
import {
  encryptDraft,
  newDraft,
  rehomeCipher,
  toDraft,
  type PasskeyChange,
} from '../vault/encrypt';
import type { StoredPasskey } from '../vault/passkey';
import type { VaultState } from '../vault/state';
import { generateTotp, type TotpCode } from '../vault/totp';
import {
  formatProviderValue,
  isSignInWithField,
  parseProviderValue,
  SIGN_IN_WITH_FIELD,
  type ProviderLink,
} from '../vault/providers';
import {
  CipherType,
  FieldType,
  type AttachmentSummary,
  type CipherDetail,
  type CipherSummary,
  type EditableItem,
  type FolderSummary,
  type ItemOwner,
  type PasswordHistoryEntry,
  type SaveTarget,
  type ScopeView,
  type SshKeyAlgorithm,
  type SshKeyDraft,
  type TrashItem,
} from '../vault/types';

export const NO_SAVE_PLACE = 'Turn on a vault you can save to in Settings';

/** Re-prompt answers that come with a request: the password, or the popup's session. */
export interface RepromptAuth {
  masterPassword?: string | undefined;
  /** The PIN instead, when the user allowed it for re-prompt items. */
  pin?: string | undefined;
  session?: string | undefined;
}

export interface ServiceDeps {
  createApi(serverUrl: string): ApiClient;
  account: {
    load(): Promise<Account | null>;
    save(account: Account): Promise<void>;
    clear(): Promise<void>;
    deviceId(): Promise<string>;
  };
  session: {
    save(session: UnlockedSession): Promise<void>;
    load(): Promise<UnlockedSession | null>;
    clear(): Promise<void>;
  };
  cache: {
    read(userId: string): Promise<CachedVault | null>;
    write(userId: string, sync: CachedVault): Promise<void>;
    clear(userId: string): Promise<void>;
  };
  /** "Remember me" tokens for two-step login. */
  remembered: {
    get(serverUrl: string, email: string): Promise<string | null>;
    set(serverUrl: string, email: string, token: string | null): Promise<void>;
  };
  device: Omit<DeviceInfo, 'identifier'>;
  /** A login waiting for its second step, kept across popup closes and worker restarts. */
  pendingLogin: {
    load(): Promise<PendingLogin | null>;
    save(login: PendingLogin): Promise<void>;
    clear(): Promise<void>;
  };
  /** Tabs for two-step login on the server's pages (WebAuthn, Duo). */
  tabs?: {
    open(url: string): Promise<number>;
    close(tabId: number): Promise<void>;
    /** Shown to the connector page as its parent; it only needs to be present. */
    connectorParent: string;
    /** Bring the popup back after a tab finished (or failed) the login. */
    showPopup(): void;
  };
  /** Whether the user turned on editing (Phase 2 writes ship behind this setting). */
  writesEnabled(): Promise<boolean>;
  /** Which vaults this browser profile shows (issue #13). */
  scopes: {
    load(): Promise<ScopeRecord | null>;
    save(record: ScopeRecord): Promise<void>;
  };
  /** Generator options and the encrypted history of generated passwords. */
  generator: {
    loadOptions(): Promise<StoredGeneratorOptions>;
    saveOptions(options: StoredGeneratorOptions): Promise<void>;
    loadHistory(): Promise<string[]>;
    saveHistory(entries: string[]): Promise<void>;
    clearHistory(): Promise<void>;
  };
  /** PIN unlock settings and the PIN-protected user key. */
  pin: PinDeps;
  /** Biometric unlock: the user key wrapped with a platform passkey's PRF output. */
  biometric: BiometricDeps;
  now(): number;
  /** Called whenever the status may have changed, so open popups can follow along. */
  onStatus?(status: VaultStatus): void;
}

/** Encrypted with the user key beside the biometric-wrapped key, to notice a rotated key. */
const BIOMETRIC_CHECK = 'vibepass-biometric';
const GATE_AFTER_RESTART =
  'After a browser restart, unlock once with your master password or PIN. Touch ID works again after that.';

/** Wrong PINs in a row before the PIN stops working until the master password is entered. */
export const MAX_PIN_ATTEMPTS = 5;
export const MIN_PIN_LENGTH = 4;
const MAX_PIN_LENGTH = 64;

/** Compare without stopping at the first difference, so timing doesn't leak the PIN. */
function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Refresh the access token this long before it actually expires. */
const TOKEN_SKEW_MS = 60_000;

/** Everything autofill needs for one item. Lives for one fill, in the worker. */
export interface FillData {
  item: DecryptedCipher;
  totp: TotpCode | null;
}

/**
 * Login, unlock, lock, sync, and on-demand item access, on top of VaultState. Owns the order of
 * operations so the handlers stay thin, and restores the unlocked state after an MV3 worker
 * restart.
 */
/** Most items one bulk action may change (issue #15). */
const BULK_MAX = 1000;
/** `fileUploadType` when the file goes to the vault server itself. */
const DIRECT_UPLOAD = 0;
/** Server calls a bulk action runs at once. */
const BULK_PARALLEL = 4;

export class VaultService {
  private readonly ready: Promise<void>;
  private generation = 0;

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) throw new CodedError('Vault session changed', 'locked');
  }

  assertKey(key: SymmetricKey | null): void {
    if (!key || this.vault.key !== key) throw new CodedError('Vault session changed', 'locked');
  }

  private session: UnlockedSession | null = null;
  /** Popup sessions that already passed the master password re-prompt. */
  readonly grants = new RepromptGrants(() => this.deps.now());
  /** New SSH keys the editor hasn't saved yet. Dropped on lock. */
  private readonly sshKeys = new PendingSshKeys();
  private syncing: Promise<void> | null = null;
  /** A token refresh in flight: live sync and a sync often need one at the same moment. */
  private refreshing: { key: SymmetricKey; token: Promise<string> } | null = null;
  /** PIN unlock settings for the current account, mirrored from storage. */
  private pin: PinRecord | null = null;
  /** Whether the memory-only PIN envelope exists (PIN unlock until the browser restarts). */
  private pinInSession = false;
  private biometric: BiometricRecord | null = null;
  /** Gate mode: the memory-only key exists (an unlock happened since the browser started). */
  private gateReady = false;
  /** Gate mode: the challenge the current unlock window must sign. */
  private gateChallenge: Uint8Array | null = null;
  /** Reports biometric setup and unlock steps to the window, so a stall shows where it is. */
  biometricStep: ((step: string) => void) | undefined;

  constructor(
    private readonly vault: VaultState,
    private readonly search: SearchIndex,
    private readonly deps: ServiceDeps,
  ) {
    this.ready = this.restore().catch(() => {
      log.error('restore failed');
    });
  }

  async status(): Promise<VaultStatus> {
    await this.ready;
    return this.vault.status();
  }

  private notify(): void {
    this.deps.onStatus?.(this.vault.status());
  }

  /** Derive the login keys once for a request (login, or asking for an emailed code). */
  private async loginKeys(req: LoginRequest) {
    const api = this.deps.createApi(req.serverUrl);
    const email = req.email.trim();
    const prelogin = await api.prelogin(email);
    const salt = prelogin.salt ?? emailSalt(email);
    const keys = await deriveLoginKeys(req.masterPassword, email, prelogin.kdf, salt);
    return { api, email, prelogin, salt, keys };
  }

  /**
   * Log in with the master password. When the server wants a second step, the login waits in
   * the worker (see PendingLogin) and the error tells the popup which step to show; the popup
   * then finishes it with continueLogin, a tab (WebAuthn, Duo), or not at all.
   */
  async login(req: LoginRequest): Promise<VaultStatus> {
    await this.ready;
    await this.clearPendingLogin();
    const { api, email, prelogin, salt, keys } = await this.loginKeys(req);
    try {
      const pending: PendingLogin = {
        serverUrl: api.baseUrl,
        email,
        createdAt: this.deps.now(),
        step: 'two-factor',
        credential: {
          kind: 'password',
          masterPasswordHash: keys.masterPasswordHash,
          stretchedMasterKey: toBase64(keys.stretchedMasterKey),
          kdf: prelogin.kdf,
          salt,
        },
      };
      return await this.attemptLogin(pending, req.challenge);
    } finally {
      keys.stretchedMasterKey.fill(0);
    }
  }

  /** The second step for the login waiting in the worker: a code, or a new-device code. */
  async continueLogin(challenge: LoginChallenge): Promise<VaultStatus> {
    await this.ready;
    return this.attemptLogin(await this.requirePendingLogin(), challenge);
  }

  /** What the popup should show for a login that is waiting for a second step, if any. */
  async pendingLoginView(): Promise<PendingLoginView | null> {
    await this.ready;
    const pending = await this.loadPendingLogin();
    if (!pending || this.vault.currentAccount) return null;
    return {
      step: pending.step,
      serverUrl: pending.serverUrl,
      email: pending.email,
      details: pending.twoFactor?.details ?? null,
      fingerprint: pending.credential.kind === 'device' ? pending.credential.fingerprint : null,
      flowProvider: pending.flow?.provider ?? null,
      error: pending.error ?? null,
    };
  }

  /** Forget a login waiting for a second step (Start over, or a new login). */
  async cancelLogin(): Promise<void> {
    const pending = await this.loadPendingLogin();
    await this.clearPendingLogin();
    if (pending?.flow) await this.deps.tabs?.close(pending.flow.tabId).catch(() => undefined);
  }

  private pending: PendingLogin | null | undefined;

  private async loadPendingLogin(): Promise<PendingLogin | null> {
    if (this.pending === undefined) {
      this.pending = await this.deps.pendingLogin.load().catch(() => null);
    }
    if (this.pending && this.deps.now() - this.pending.createdAt > PENDING_LOGIN_TTL_MS) {
      await this.clearPendingLogin();
    }
    return this.pending;
  }

  private async requirePendingLogin(): Promise<PendingLogin> {
    const pending = await this.loadPendingLogin();
    if (!pending) throw new Error('That login took too long. Start again.');
    return pending;
  }

  private async savePendingLogin(pending: PendingLogin): Promise<void> {
    this.pending = pending;
    await this.deps.pendingLogin.save(pending);
  }

  private async clearPendingLogin(): Promise<void> {
    this.pending = null;
    await this.deps.pendingLogin.clear();
  }

  /**
   * One token request for a login. A second-step answer from the server is kept as the pending
   * login and rethrown for the popup; success finishes the login and drops the pending one.
   */
  private async attemptLogin(
    pending: PendingLogin,
    challenge: LoginChallenge | undefined,
  ): Promise<VaultStatus> {
    const generation = ++this.generation;
    const api = this.deps.createApi(pending.serverUrl);
    let token: TokenResponse;
    try {
      token = await this.requestToken(api, pending, challenge);
    } catch (error) {
      if (error instanceof TwoFactorRequiredError) {
        await this.savePendingLogin({
          ...pending,
          step: 'two-factor',
          twoFactor: { details: error.details, params: error.params },
          flow: null,
          error: null,
        });
      } else if (error instanceof NewDeviceVerificationError) {
        await this.savePendingLogin({ ...pending, step: 'new-device', flow: null, error: null });
      }
      throw error;
    }
    await this.clearPendingLogin();
    return this.finishLogin(api, pending, token, challenge, generation);
  }

  private async finishLogin(
    api: ApiClient,
    pending: PendingLogin,
    token: TokenResponse,
    challenge: LoginChallenge | undefined,
    generation: number,
  ): Promise<VaultStatus> {
    const { credential, email } = pending;
    const unlockData = token.UserDecryptionOptions?.MasterPasswordUnlock;
    const protectedUserKey = unlockData?.MasterKeyEncryptedUserKey ?? token.Key;
    if (!protectedUserKey) throw new Error('The server did not return an account key');
    let userKey: SymmetricKey;
    if (credential.kind === 'password') {
      const stretched = fromBase64(credential.stretchedMasterKey);
      try {
        userKey = await unwrapUserKey(protectedUserKey, stretched);
        if (challenge?.twoFactor?.remember && token.TwoFactorToken) {
          await this.deps.remembered.set(
            api.baseUrl,
            email,
            await encryptString(token.TwoFactorToken, stretched),
          );
        }
      } finally {
        stretched.fill(0);
      }
    } else {
      if (!credential.userKey) throw new Error('The other device has not approved this login');
      userKey = fromBase64(credential.userKey);
    }

    const sync = await api.sync();
    const account: Account = {
      serverUrl: api.baseUrl,
      email,
      userId: sync.profile.id,
      salt: unlockData?.Salt ?? credential.salt,
      kdf: unlockData
        ? kdfFromWire(
            unlockData.Kdf.KdfType,
            unlockData.Kdf.Iterations,
            unlockData.Kdf.Memory,
            unlockData.Kdf.Parallelism,
          )
        : credential.kdf,
      protectedUserKey,
      refreshToken: token.refresh_token ? await encryptString(token.refresh_token, userKey) : null,
    };
    this.checkGeneration(generation);
    await this.deps.account.save(account);
    this.checkGeneration(generation);
    this.vault.setAccount(account);
    await this.startSession(userKey, token);
    const revision = await this.tryRevision(api);
    this.assertKey(userKey);
    await this.applySync(sync, account, revision);
    this.notify();
    return this.vault.status();
  }

  /**
   * Password grant, with a remembered two-step token when we have one. If the server no longer
   * accepts that token, forget it and let the user enter a code. A device login sends its
   * access code and request id instead of the hash.
   */
  private async requestToken(
    api: ApiClient,
    pending: PendingLogin,
    challenge: LoginChallenge | undefined,
  ): Promise<TokenResponse> {
    const { credential, email } = pending;
    const device = { ...this.deps.device, identifier: await this.deps.account.deviceId() };
    if (credential.kind === 'device') {
      return api.login({
        email,
        masterPasswordHash: credential.accessCode,
        authRequestId: credential.authRequestId,
        device,
        ...(challenge ? { challenge } : {}),
      });
    }
    const base = { email, masterPasswordHash: credential.masterPasswordHash, device };
    if (!challenge?.twoFactor) {
      const wrapped = await this.deps.remembered.get(api.baseUrl, email);
      const stretched = fromBase64(credential.stretchedMasterKey);
      const remembered = wrapped ? await decryptString(wrapped, stretched).catch(() => null) : null;
      stretched.fill(0);
      if (remembered) {
        try {
          return await api.login({
            ...base,
            challenge: {
              ...challenge,
              twoFactor: {
                provider: TwoFactorProvider.Remember,
                token: remembered,
                remember: false,
              },
            },
          });
        } catch (error) {
          if (!(error instanceof TwoFactorRequiredError)) throw error;
        }
      }
      if (wrapped) await this.deps.remembered.set(api.baseUrl, email, null);
    }
    return api.login(challenge ? { ...base, challenge } : base);
  }

  /** Ask the server to email a two-step login code for the waiting login. */
  async sendLoginEmail(): Promise<void> {
    const { serverUrl, email, credential } = await this.requirePendingLogin();
    const proof =
      credential.kind === 'password'
        ? { masterPasswordHash: credential.masterPasswordHash }
        : { authRequestId: credential.authRequestId, authRequestAccessCode: credential.accessCode };
    await this.deps
      .createApi(serverUrl)
      .sendEmailLoginCode(email, proof, await this.deps.account.deviceId());
  }

  /** Ask Bitwarden to email the new-device verification code again. */
  async resendDeviceCode(): Promise<void> {
    const { serverUrl, email, credential } = await this.requirePendingLogin();
    if (credential.kind !== 'password') throw new Error('Log in with your master password');
    await this.deps.createApi(serverUrl).resendNewDeviceOtp(email, credential.masterPasswordHash);
  }

  // --- Two-step login in a tab (WebAuthn, Duo) ---------------------------------------------

  /** Open the security key page or Duo for the waiting login. The answer comes from that tab. */
  async startBrowserTwoFactor(provider: TwoFactorProvider, remember: boolean): Promise<void> {
    await this.ready;
    const tabs = this.deps.tabs;
    if (!tabs) throw new Error('This browser can’t open the two-step login page');
    const pending = await this.requirePendingLogin();
    if (pending.step !== 'two-factor' || !pending.twoFactor?.details.providers.includes(provider)) {
      throw new Error('That two-step method isn’t available for this login');
    }
    const params = pending.twoFactor.params[String(provider)];
    const url =
      provider === TwoFactorProvider.WebAuthn
        ? webauthnConnectorUrl(pending.serverUrl, params, tabs.connectorParent)
        : duoAuthUrl(params);
    if (pending.flow) await tabs.close(pending.flow.tabId).catch(() => undefined);
    const tabId = await tabs.open(url);
    await this.savePendingLogin({ ...pending, flow: { provider, tabId, remember }, error: null });
  }

  /**
   * A tab moved or its page reported a result. Counts only for the tab we opened for the
   * waiting login, on the server's own connector page; anything else is ignored.
   *
   * @param result for WebAuthn, the connector's message; for Duo, null (read from the URL)
   */
  async browserTwoFactorResult(
    tabId: number,
    url: string | undefined,
    result: { token: string; remember: boolean } | null,
  ): Promise<void> {
    await this.ready;
    const pending = await this.loadPendingLogin();
    const flow = pending?.flow;
    if (!pending || !flow || flow.tabId !== tabId) return;
    let token: string | null;
    let remember = flow.remember;
    if (flow.provider === TwoFactorProvider.WebAuthn) {
      if (!result || !isConnectorPage(url, pending.serverUrl, WEBAUTHN_CONNECTOR)) return;
      token = result.token;
      remember = result.remember;
    } else {
      token = duoResultFrom(url, pending.serverUrl);
    }
    if (!token) return;
    const challenge = { twoFactor: { provider: flow.provider, token, remember } };
    try {
      await this.attemptLogin({ ...pending, flow: null }, challenge);
      await this.deps.tabs?.close(tabId).catch(() => undefined);
    } catch (error) {
      const latest = await this.loadPendingLogin();
      const message =
        error instanceof TwoFactorRequiredError
          ? 'That didn’t work. Try again.'
          : error instanceof Error
            ? error.message
            : 'Login failed';
      if (latest) await this.savePendingLogin({ ...latest, flow: null, error: message });
    }
    this.deps.tabs?.showPopup();
  }

  // --- Log in with device -----------------------------------------------------------------

  /** Whether "log in with device" can work: this browser logged in to the account before. */
  async knownDevice(serverUrl: string, email: string): Promise<boolean> {
    const api = this.deps.createApi(serverUrl);
    return api.knownDevice(email.trim(), await this.deps.account.deviceId()).catch(() => false);
  }

  /** Ask the account's logged-in devices to approve this login. Returns the fingerprint phrase. */
  async startDeviceLogin(serverUrl: string, rawEmail: string): Promise<string> {
    await this.ready;
    await this.cancelLogin();
    const api = this.deps.createApi(serverUrl);
    const email = rawEmail.trim();
    const prelogin = await api.prelogin(email);
    const keys = await makeAuthRequestKeys();
    const accessCode = makeAccessCode();
    const device = { ...this.deps.device, identifier: await this.deps.account.deviceId() };
    const request = await api
      .createAuthRequest(
        {
          email,
          publicKey: toBase64(keys.publicKey),
          accessCode,
          type: AUTH_REQUEST_AUTHENTICATE_AND_UNLOCK,
        },
        device,
      )
      .catch((error: unknown) => {
        // Servers refuse requests from browsers that never logged in to the account, and say
        // so in words that don't help ("AuthRequest doesn't exist").
        if (error instanceof ApiError && error.status === 400) {
          throw new Error(
            'Log in with your master password on this browser once first. After that, you can approve logins from another device.',
            { cause: error },
          );
        }
        throw error;
      });
    const fingerprint = await fingerprintPhrase(email, keys.publicKey);
    await this.savePendingLogin({
      serverUrl: api.baseUrl,
      email,
      createdAt: this.deps.now(),
      step: 'device-approval',
      credential: {
        kind: 'device',
        authRequestId: request.id,
        accessCode,
        privateKey: toBase64(keys.privateKey),
        userKey: null,
        fingerprint,
        kdf: prelogin.kdf,
        salt: prelogin.salt ?? emailSalt(email),
      },
    });
    keys.privateKey.fill(0);
    return fingerprint;
  }

  /**
   * Check once whether another device answered. Null while it hasn't; the popup asks again
   * every few seconds while it's open.
   */
  async checkDeviceLogin(): Promise<VaultStatus | null> {
    await this.ready;
    const pending = await this.requirePendingLogin();
    const { credential } = pending;
    if (credential.kind !== 'device' || pending.step !== 'device-approval') return null;
    const api = this.deps.createApi(pending.serverUrl);
    let answer;
    try {
      answer = await api.authRequestStatus(
        credential.authRequestId,
        credential.accessCode,
        this.deps.device.type,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        await this.clearPendingLogin();
        throw new Error('This login request expired. Send a new one.', { cause: error });
      }
      throw error;
    }
    if (answer.requestApproved === false) {
      await this.clearPendingLogin();
      throw new Error('The login was denied on your other device.');
    }
    if (answer.requestApproved !== true || !answer.key) return null;
    const privateKey = fromBase64(credential.privateKey);
    let userKey: SymmetricKey;
    try {
      userKey = await decryptAuthRequestKey(answer.key, privateKey);
    } catch (error) {
      await this.clearPendingLogin();
      throw new Error('Couldn’t read the approval from your other device. Send a new request.', {
        cause: error,
      });
    } finally {
      privateKey.fill(0);
    }
    return this.attemptLogin(
      {
        ...pending,
        credential: { ...credential, privateKey: '', userKey: toBase64(userKey) },
      },
      undefined,
    );
  }

  /** Unlock with the master password, offline: no server round trip before the vault shows. */
  async unlock(password: string): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    if (!account) throw new Error('Log in first');
    const generation = ++this.generation;
    const userKey = await decryptUserKeyWithPassword(
      account.protectedUserKey,
      password,
      account.salt,
      account.kdf,
    );
    this.checkGeneration(generation);
    await this.openVault(userKey, account);
    void this.renewPin(userKey).catch(() => {
      log.warn('could not renew PIN unlock');
    });
    return this.vault.status();
  }

  /** Offline unlock from the cache, or a first sync when there is none. */
  private async openVault(userKey: SymmetricKey, account: Account): Promise<void> {
    this.biometricStep?.('starting the session');
    await this.startSession(userKey, null);
    this.biometricStep?.('reading the vault cache');
    const cached = await this.deps.cache.read(account.userId);
    if (cached) {
      this.biometricStep?.('decrypting the vault');
      await this.showVault(cached);
      this.notify();
      void this.backgroundSync(true);
    } else {
      await this.sync();
    }
  }

  // --- Biometric unlock -------------------------------------------------------------------

  /**
   * What the biometric window needs to unlock. PRF mode: the saved passkey and its PRF input.
   * Gate mode: the passkey and a fresh challenge for it to sign (single use).
   */
  async biometricRequest(): Promise<BiometricRequest | null> {
    await this.ready;
    const record = this.biometric;
    if (!record) return null;
    const rp = record.rpId === undefined ? {} : { rpId: record.rpId };
    if (record.mode === 'gate') {
      if (!this.gateReady) throw new Error(GATE_AFTER_RESTART);
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      this.gateChallenge = challenge;
      return {
        mode: 'verify',
        credentialId: record.credentialId,
        challenge: toBase64(challenge),
        ...rp,
      };
    }
    return { mode: 'unlock', credentialId: record.credentialId, salt: record.salt, ...rp };
  }

  /** The vault server's URL, for picking the unlock passkey's relying party. */
  get serverUrl(): string | null {
    return this.vault.currentAccount?.serverUrl ?? null;
  }

  /** Save the user key wrapped with the new platform passkey's PRF output. */
  async enrollBiometric(
    credentialId: string,
    salt: string,
    prf: string,
    rpId?: string,
  ): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    if (!account || !userKey) throw new CodedError('Vibepass is locked', 'locked');
    this.biometricStep?.('starting setup');
    const prfBytes = fromBase64(prf);
    const wrapping = await keyFromPrf(prfBytes);
    prfBytes.fill(0);
    try {
      const record: BiometricRecord = {
        mode: 'prf',
        userId: account.userId,
        credentialId,
        ...(rpId === undefined ? {} : { rpId }),
        salt,
        protectedUserKey: await wrapKey(userKey, wrapping),
        check: await encryptString(BIOMETRIC_CHECK, userKey),
      };
      this.assertKey(userKey);
      await this.deps.biometric.clear();
      await this.deps.biometric.save(record);
      this.biometric = record;
      this.gateReady = false;
    } finally {
      wrapping.fill(0);
    }
    this.publishBiometric();
    this.notify();
    return this.vault.status();
  }

  /**
   * Gate mode, for a passkey store without PRF: remember the passkey's public key, and keep the
   * user key in memory under a random key that only a verified Touch ID check releases.
   */
  async enrollBiometricGate(
    credentialId: string,
    publicKey: string,
    rpId?: string,
  ): Promise<VaultStatus> {
    this.biometricStep?.('starting setup');
    await this.ready;
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    if (!account || !userKey) throw new CodedError('Vibepass is locked', 'locked');
    const record: BiometricRecord = {
      mode: 'gate',
      userId: account.userId,
      credentialId,
      ...(rpId === undefined ? {} : { rpId }),
      publicKey,
    };
    this.biometricStep?.('saving');
    await this.deps.biometric.clear();
    await this.deps.biometric.save(record);
    this.biometric = record;
    this.biometricStep?.('making the in-memory key');
    await this.armGate(userKey);
    this.biometricStep?.('done');
    this.publishBiometric();
    this.notify();
    return this.vault.status();
  }

  /** Unlock with the saved platform passkey's PRF output. */
  async unlockWithBiometric(credentialId: string, prf: string): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    const record = this.biometric;
    if (!account) throw new Error('Log in first');
    if (!record) throw new Error('Biometric unlock is off. Unlock with your master password.');
    if (record.mode === 'gate') throw new Error('Try again.');
    if (credentialId !== record.credentialId) {
      throw new Error('That passkey isn’t the one Vibepass saved. Try again.');
    }
    const generation = ++this.generation;
    const prfBytes = fromBase64(prf);
    const wrapping = await keyFromPrf(prfBytes);
    prfBytes.fill(0);
    let userKey: SymmetricKey;
    try {
      userKey = await unwrapKey(record.protectedUserKey, wrapping);
    } catch {
      throw new Error('That didn’t unlock Vibepass. Try again, or use your master password.');
    } finally {
      wrapping.fill(0);
    }
    try {
      await decryptString(record.check, userKey);
    } catch {
      userKey.fill(0);
      await this.removeBiometric();
      throw new Error(
        'Your account keys changed, so biometric unlock was turned off. Unlock with your master password.',
      );
    }
    this.checkGeneration(generation);
    await this.openVault(userKey, account);
    return this.vault.status();
  }

  /** Gate mode: unlock after checking the passkey signed this unlock's challenge. */
  /**
   * @param issued the challenge as handed out, when the background restarted since
   *   `biometricRequest` (it was kept in `storage.session`, see askBiometric). Single use.
   */
  async unlockWithBiometricGate(
    credentialId: string,
    assertion: BiometricAssertion,
    origin: string,
    issued?: Uint8Array,
  ): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    const record = this.biometric;
    if (!account) throw new Error('Log in first');
    if (record?.mode !== 'gate') throw new Error('Try again.');
    // The challenge stays for retries in the same window; a new request replaces it.
    const challenge = this.gateChallenge ?? issued ?? null;
    if (!challenge) throw new Error('That took too long. Try again.');
    if (credentialId !== record.credentialId) {
      throw new Error('That passkey isn’t the one Vibepass saved. Try again.');
    }
    this.biometricStep?.('checking the signature');
    const ok = await verifyAssertion(assertion, fromBase64(record.publicKey), challenge, origin);
    if (!ok)
      throw new Error('That didn’t unlock Vibepass. Try again, or use your master password.');
    this.gateChallenge = null;
    this.biometricStep?.('loading the in-memory key');
    const gate = await this.deps.biometric.loadGate();
    if (!gate) {
      this.gateReady = false;
      this.publishBiometric();
      throw new Error(GATE_AFTER_RESTART);
    }
    const generation = ++this.generation;
    const gateKey = fromBase64(gate.key);
    let userKey: SymmetricKey;
    try {
      userKey = await unwrapKey(gate.protectedUserKey, gateKey);
    } finally {
      gateKey.fill(0);
    }
    this.checkGeneration(generation);
    await this.openVault(userKey, account);
    return this.vault.status();
  }

  async removeBiometric(): Promise<VaultStatus> {
    await this.ready;
    this.biometric = null;
    this.gateReady = false;
    this.gateChallenge = null;
    await this.deps.biometric.clear();
    this.publishBiometric();
    this.notify();
    return this.vault.status();
  }

  /** Gate mode: after any unlock, keep a memory-only copy of the user key for Touch ID. */
  private async armGate(userKey: SymmetricKey): Promise<void> {
    if (this.biometric?.mode !== 'gate') return;
    const gateKey = await makeCipherKey();
    try {
      this.biometricStep?.('wrapping the key');
      const protectedUserKey = await wrapKey(userKey, gateKey);
      this.assertKey(userKey);
      this.biometricStep?.('storing the in-memory key');
      await this.deps.biometric.saveGate({ key: toBase64(gateKey), protectedUserKey });
    } finally {
      gateKey.fill(0);
    }
    if (!this.gateReady) {
      this.gateReady = true;
      this.publishBiometric();
      this.notify();
    }
  }

  private publishBiometric(): void {
    const record = this.biometric;
    this.vault.setBiometric(record !== null, record?.mode === 'gate' ? this.gateReady : true);
  }

  // --- PIN unlock -------------------------------------------------------------------------

  /**
   * Unlock with the PIN. Every attempt counts before the KDF runs, so parallel guesses can't
   * slip past the limit; after MAX_PIN_ATTEMPTS wrong PINs the PIN-protected key is deleted
   * and only the master password unlocks (which turns the PIN back on).
   */
  async unlockWithPin(pin: string): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    if (!account) throw new Error('Log in first');
    const record = this.pin;
    const envelope = record ? await this.pinEnvelope(record) : null;
    if (!record || !envelope) {
      throw new Error('PIN unlock isn’t available right now. Unlock with your master password.');
    }
    const generation = ++this.generation;
    await this.countPinAttempt(record);
    let userKey: SymmetricKey;
    try {
      userKey = await decryptUserKeyWithPin(
        envelope.protectedUserKey,
        pin,
        envelope.salt,
        envelope.kdf,
      );
    } catch {
      throw new Error(await this.pinFailed(record));
    }
    try {
      // The PIN opened the envelope, so a PIN that doesn't decrypt means the account key changed.
      await decryptString(record.encryptedPin, userKey);
    } catch {
      userKey.fill(0);
      await this.removePin();
      throw new Error(
        'Your account keys changed, so PIN unlock was turned off. Unlock with your master password.',
      );
    }
    this.checkGeneration(generation);
    await this.pinSucceeded(record);
    await this.openVault(userKey, account);
    return this.vault.status();
  }

  /** Set up (or change) the PIN while unlocked. */
  async setPin(pin: string, options: PinOptions): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    if (!account || !userKey) throw new CodedError('Vibepass is locked', 'locked');
    if (pin.length < MIN_PIN_LENGTH) {
      throw new Error(`Use at least ${String(MIN_PIN_LENGTH)} characters for your PIN`);
    }
    if (pin.length > MAX_PIN_LENGTH) throw new Error('That PIN is too long');
    const encryptedPin = await encryptString(pin, userKey);
    const envelope = await this.makePinEnvelope(userKey, pin, account);
    this.assertKey(userKey);
    await this.storePin(
      { userId: account.userId, encryptedPin, ...options, failedAttempts: 0 },
      envelope,
    );
    return this.vault.status();
  }

  /** Change where the PIN works: after a browser restart, and for re-prompt items. */
  async setPinOptions(patch: Partial<PinOptions>): Promise<VaultStatus> {
    await this.ready;
    const record = this.pin;
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    if (!record || !account) throw new Error('Set up a PIN first');
    if (!userKey) throw new CodedError('Vibepass is locked', 'locked');
    const next: PinRecord = {
      ...record,
      afterRestart: patch.afterRestart ?? record.afterRestart,
      reprompt: patch.reprompt ?? record.reprompt,
    };
    let envelope = await this.pinEnvelope(record);
    if (!envelope && record.failedAttempts < MAX_PIN_ATTEMPTS) {
      const pin = await decryptString(record.encryptedPin, userKey);
      envelope = await this.makePinEnvelope(userKey, pin, account);
    }
    this.assertKey(userKey);
    await this.storePin(next, envelope);
    return this.vault.status();
  }

  async removePin(): Promise<VaultStatus> {
    await this.ready;
    this.pin = null;
    this.pinInSession = false;
    await this.deps.pin.clear();
    this.publishPin();
    this.notify();
    return this.vault.status();
  }

  /**
   * The master password was just entered: forgive wrong PINs, and wrap the user key with the
   * PIN again if a restart or too many wrong PINs removed it, as Bitwarden's clients do.
   */
  private async renewPin(userKey: SymmetricKey): Promise<void> {
    const record = this.pin;
    const account = this.vault.currentAccount;
    if (!record || !account || record.userId !== account.userId) return;
    let envelope = record.failedAttempts < MAX_PIN_ATTEMPTS ? await this.pinEnvelope(record) : null;
    if (envelope && record.failedAttempts === 0) return;
    if (!envelope) {
      let pin: string;
      try {
        pin = await decryptString(record.encryptedPin, userKey);
      } catch {
        await this.removePin();
        return;
      }
      envelope = await this.makePinEnvelope(userKey, pin, account);
    }
    this.assertKey(userKey);
    if (this.pin !== record) return;
    await this.storePin({ ...record, failedAttempts: 0 }, envelope);
  }

  /** Re-prompt with the PIN: compare with the stored PIN, which the unlocked user key opens. */
  private async verifyPin(pin: string, userKey: SymmetricKey): Promise<void> {
    const record = this.pin;
    if (!record?.reprompt || record.failedAttempts >= MAX_PIN_ATTEMPTS) {
      throw new CodedError('Enter your master password to use this item', 'reprompt-required');
    }
    await this.countPinAttempt(record);
    const expected = await decryptString(record.encryptedPin, userKey);
    this.assertKey(userKey);
    if (!sameText(expected, pin)) {
      const message = await this.pinFailed(record);
      if (record.failedAttempts >= MAX_PIN_ATTEMPTS) {
        throw new CodedError(message, 'reprompt-required');
      }
      throw new Error(message);
    }
    await this.pinSucceeded(record);
  }

  private async makePinEnvelope(
    userKey: SymmetricKey,
    pin: string,
    account: Account,
  ): Promise<PinEnvelope> {
    return {
      protectedUserKey: await protectUserKeyWithPin(userKey, pin, account.salt, account.kdf),
      salt: account.salt,
      kdf: account.kdf,
    };
  }

  /** The PIN-protected user key, unless too many wrong PINs locked it away. */
  private async pinEnvelope(record: PinRecord): Promise<PinEnvelope | null> {
    if (record.failedAttempts >= MAX_PIN_ATTEMPTS) return null;
    return record.envelope ?? (await this.deps.pin.loadSession());
  }

  /** Save the record, with the envelope on disk or in memory as the user chose. */
  private async storePin(record: PinRecord, envelope: PinEnvelope | null): Promise<void> {
    const { envelope: _old, ...rest } = record;
    const next: PinRecord = rest;
    if (envelope && record.afterRestart) next.envelope = envelope;
    const inSession = envelope !== null && !record.afterRestart;
    await this.deps.pin.save(next);
    await this.deps.pin.saveSession(inSession ? envelope : null);
    this.pin = next;
    this.pinInSession = inSession;
    this.publishPin();
    this.notify();
  }

  private async countPinAttempt(record: PinRecord): Promise<void> {
    record.failedAttempts++;
    await this.deps.pin.save(record);
  }

  /** A wrong PIN (already counted). Returns what to tell the user. */
  private async pinFailed(record: PinRecord): Promise<string> {
    const left = MAX_PIN_ATTEMPTS - record.failedAttempts;
    if (left <= 0 && this.pin === record) {
      // Delete the PIN-protected key; the encrypted PIN stays so the master password restores it.
      delete record.envelope;
      await this.deps.pin.save(record);
      await this.deps.pin.saveSession(null);
      this.pinInSession = false;
    }
    this.publishPin();
    this.notify();
    return left > 0
      ? `Incorrect PIN. ${String(left)} ${left === 1 ? 'try' : 'tries'} left.`
      : 'Too many incorrect PINs. Use your master password; your PIN works again after that.';
  }

  private async pinSucceeded(record: PinRecord): Promise<void> {
    record.failedAttempts = 0;
    await this.deps.pin.save(record);
    this.publishPin();
  }

  private publishPin(): void {
    const record = this.pin;
    if (!record) {
      this.vault.setPin(NO_PIN);
      return;
    }
    const usable = record.failedAttempts < MAX_PIN_ATTEMPTS;
    this.vault.setPin({
      set: true,
      unlock: usable && (record.envelope !== undefined || this.pinInSession),
      afterRestart: record.afterRestart,
      reprompt: usable && record.reprompt,
      repromptSetting: record.reprompt,
    });
  }

  async lock(): Promise<VaultStatus> {
    await this.ready;
    this.generation++;
    const wasUnlocked = this.vault.isUnlocked;
    this.vault.lock();
    this.grants.revokeAll();
    this.sshKeys.clear();
    this.search.clear();
    this.indexed = null;
    this.session = null;
    await this.deps.session.clear();
    if (wasUnlocked) this.notify();
    return this.vault.status();
  }

  async logout(): Promise<VaultStatus> {
    await this.ready;
    const account = this.vault.currentAccount;
    await this.lock();
    await this.cancelLogin();
    if (account) {
      await this.deps.remembered.set(account.serverUrl, account.email, null);
      await this.deps.cache.clear(account.userId);
    }
    await this.removePin();
    await this.removeBiometric();
    await this.deps.generator.clearHistory();
    await this.deps.account.clear();
    this.vault.setAccount(null);
    this.notify();
    return this.vault.status();
  }

  /** Fetch the vault from the server, cache it encrypted, and refresh the decrypted view. */
  async sync(): Promise<VaultStatus> {
    await this.ready;
    await this.runSync(true);
    return this.vault.status();
  }

  /**
   * Sync for timers and popup opens: only when unlocked, skips the full sync when the server's
   * revision hasn't changed, and records errors in the status instead of throwing.
   */
  async backgroundSync(force = false): Promise<void> {
    await this.ready;
    if (!this.vault.isUnlocked) return;
    try {
      await this.runSync(force);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sync failed';
      log.warn('background sync failed', {
        category: error instanceof ApiError ? 'server' : 'sync',
      });
      // The vault may have locked while the sync was running.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.vault.isUnlocked) {
        this.vault.markSyncFailed(message);
        this.notify();
      }
    }
  }

  private runSync(force: boolean): Promise<void> {
    this.syncing ??= this.doSync(force).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync(force: boolean): Promise<void> {
    const account = this.vault.currentAccount;
    if (!account || !this.vault.key) throw new CodedError('Unlock first', 'locked');
    const key = this.vault.key;
    const api = await this.authedApi(account, key);
    const revision = await this.tryRevision(api);
    if (!force && revision !== null && revision === this.session?.revision) {
      this.vault.markSynced(new Date(this.deps.now()));
      return;
    }
    const sync = await api.sync();
    this.assertKey(key);
    await this.applySync(sync, account, revision);
    this.notify();
  }

  /** Where live sync connects, with a fresh access token. Null while locked. */
  async liveSyncTarget(): Promise<LiveSyncTarget | null> {
    await this.ready;
    const account = this.vault.currentAccount;
    const key = this.vault.key;
    if (!account || !key) return null;
    const api = this.deps.createApi(account.serverUrl);
    const accessToken = await this.accessToken(api, account, key);
    return {
      url: api.notificationsUrl,
      accessToken,
      deviceId: await this.deps.account.deviceId(),
      userId: account.userId,
    };
  }

  /** Live sync connected or dropped: tell open popups. */
  setLiveSync(on: boolean): void {
    if (this.vault.setLiveSync(on) && this.vault.isUnlocked) this.notify();
  }

  /** The revision endpoint is an optimization; a server without it still syncs. */
  private async tryRevision(api: ApiClient): Promise<number | null> {
    try {
      return await api.revisionDate();
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 0)) throw error;
      return null;
    }
  }

  private async authedApi(account: Account, userKey: SymmetricKey): Promise<ApiClient> {
    const api = this.deps.createApi(account.serverUrl);
    api.setAccessToken(await this.accessToken(api, account, userKey));
    return api;
  }

  private async applySync(
    sync: SyncResponse,
    account: Account,
    revision: number | null,
  ): Promise<void> {
    if (sync.profile.id !== account.userId)
      throw new Error('The server returned a different account');
    const key = this.vault.key;
    if (!key || this.vault.currentAccount?.userId !== account.userId) return;
    // If the master password or KDF changed in another client, keep offline unlock working.
    const unlock = sync.userDecryption?.masterPasswordUnlock;
    if (unlock && unlock.masterKeyEncryptedUserKey !== account.protectedUserKey) {
      const updated: Account = {
        ...account,
        salt: unlock.salt,
        kdf: kdfFromWire(
          unlock.kdf.kdfType,
          unlock.kdf.iterations,
          unlock.kdf.memory,
          unlock.kdf.parallelism,
        ),
        protectedUserKey: unlock.masterKeyEncryptedUserKey,
      };
      await this.deps.account.save(updated);
      this.assertKey(key);
      this.vault.setAccount(updated);
    }
    const { domains, ...rest } = sync;
    const cached: CachedVault = { ...rest };
    delete cached.encryptedDomains;
    if (domains) {
      const groups = [
        ...(domains.equivalentDomains ?? []),
        ...(domains.globalEquivalentDomains ?? [])
          .filter((g) => g.excluded === false)
          .map((g) => g.domains),
      ];
      cached.encryptedDomains = await encryptString(JSON.stringify(groups), key);
    }
    this.assertKey(key);
    await this.deps.cache.write(account.userId, cached);
    this.assertKey(key);
    await this.showVault(cached);
    this.assertKey(key);
    this.vault.markSynced(new Date(this.deps.now()));
    if (this.session && this.vault.isUnlocked) {
      this.session = { ...this.session, revision };
      await this.deps.session.save(this.session);
    }
  }

  private async showVault(sync: CachedVault): Promise<void> {
    const key = this.vault.key;
    if (!key) return;
    const groups: unknown = sync.encryptedDomains
      ? JSON.parse(await decryptString(sync.encryptedDomains, key))
      : [];
    const decrypted = await decryptVault(sync, key);
    // The vault may have been locked while we were decrypting.
    if (this.vault.key !== key) {
      for (const orgKey of decrypted.orgKeys.values()) orgKey.fill(0);
      return;
    }
    const account = this.vault.currentAccount;
    if (account) {
      const record = await this.reconcileScopes(account.userId, decrypted.organizations);
      if (this.vault.key !== key) {
        for (const orgKey of decrypted.orgKeys.values()) orgKey.fill(0);
        return;
      }
      this.vault.setScope(new Set(record.enabled));
    }
    this.vault.unlock(key, decrypted);
    this.indexed = { notes: decrypted.notes, groups };
    this.search.replaceAll(this.vault.items, decrypted.notes, groups);
    if (decrypted.skipped > 0) log.debug('items skipped', { count: decrypted.skipped });
  }

  /** Notes and equivalent domains from the last decrypt, to rebuild search when scopes change. */
  private indexed: { notes: ReadonlyMap<string, string>; groups: unknown } | null = null;

  /** The scope record for the vault as it is now; a new organization starts hidden. */
  private async reconcileScopes(
    userId: string,
    organizations: readonly { id: string }[],
  ): Promise<ScopeRecord> {
    const current: ScopeId[] = [PERSONAL_SCOPE, ...organizations.map((o) => orgScope(o.id))];
    const stored = await this.deps.scopes.load().catch(() => null);
    const record = reconcileScopes(stored, userId, current);
    if (record !== stored) await this.deps.scopes.save(record);
    return record;
  }

  /** Which vaults this profile shows, with names, for Settings. */
  async scopeView(): Promise<ScopeView> {
    await this.ready;
    const account = this.vault.currentAccount;
    if (!account || !this.vault.isUnlocked) throw new CodedError('Vibepass is locked', 'locked');
    const stored = await this.deps.scopes.load().catch(() => null);
    const record = stored?.userId === account.userId ? stored : null;
    const enabled = new Set<string>(record?.enabled ?? []);
    const fresh = new Set<string>(record?.fresh ?? []);
    const shown = (id: ScopeId) => (record ? enabled.has(id) : true);
    return {
      scopes: [
        { id: PERSONAL_SCOPE, name: 'My vault', enabled: shown(PERSONAL_SCOPE), isNew: false },
        ...this.vault.organizations.map((org) => {
          const id = orgScope(org.id);
          return { id, name: org.name, enabled: shown(id), isNew: fresh.has(id) };
        }),
      ],
    };
  }

  /**
   * Show only these vaults in this browser profile. At least one must stay on. Also clears the
   * "new organization" notice, since the user has now seen the list.
   */
  async setScopes(enabled: readonly string[]): Promise<ScopeView> {
    await this.ready;
    const account = this.vault.currentAccount;
    if (!account || !this.vault.isUnlocked) throw new CodedError('Vibepass is locked', 'locked');
    const current: ScopeId[] = [
      PERSONAL_SCOPE,
      ...this.vault.organizations.map((o) => orgScope(o.id)),
    ];
    const wanted = new Set(enabled.filter(isScopeId));
    if (!current.some((id) => wanted.has(id))) {
      throw new Error('Keep at least one vault turned on');
    }
    const stored = await this.deps.scopes.load().catch(() => null);
    const base = reconcileScopes(stored, account.userId, current);
    // Scopes the vault doesn't have right now (an organization the user left) keep their choice.
    const kept = base.enabled.filter((id) => !current.includes(id));
    const record: ScopeRecord = {
      ...base,
      enabled: [...kept, ...current.filter((id) => wanted.has(id))],
      fresh: [],
    };
    await this.deps.scopes.save(record);
    this.applyScopes(new Set(record.enabled));
    return this.scopeView();
  }

  /** Forget the "new organization" notice without changing what is shown. */
  async dismissNewScopes(): Promise<void> {
    await this.ready;
    const stored = await this.deps.scopes.load().catch(() => null);
    if (stored && stored.fresh.length > 0) await this.deps.scopes.save({ ...stored, fresh: [] });
  }

  private applyScopes(enabled: ReadonlySet<string>): void {
    this.vault.setScope(enabled);
    if (this.indexed) {
      this.search.replaceAll(this.vault.items, this.indexed.notes, this.indexed.groups);
    }
    this.notify();
  }

  /**
   * Where a new item goes when the user didn't choose: their own vault when it is shown,
   * otherwise the first shown organization they can add to, in its first writable collection.
   * Null when no shown vault can take new items. Never a hidden vault (issue #13).
   */
  defaultOwner(): ItemOwner | null {
    if (this.personalShown()) return { organizationId: null, collectionIds: [] };
    for (const target of this.saveTargets()) {
      const collection = target.collections.find((c) => !c.readOnly);
      if (collection) return { organizationId: target.id, collectionIds: [collection.id] };
    }
    return null;
  }

  /** Whether new items can go to the user's own vault (it is shown in this profile). */
  personalShown(): boolean {
    const enabled = this.vault.enabledScopes;
    return !enabled || enabled.has(PERSONAL_SCOPE);
  }

  /** The name of where a new item goes by default, for the save banner; null for My vault. */
  defaultOwnerLabel(): string | null {
    const owner = this.defaultOwner();
    if (!owner?.organizationId) return null;
    const target = this.saveTargets().find((t) => t.id === owner.organizationId);
    const collection = target?.collections.find((c) => c.id === owner.collectionIds[0]);
    return target ? [target.name, collection?.name].filter(Boolean).join(' · ') : null;
  }

  /**
   * Logins as a prompt lists them, saying which are shared: whoever shares an organization's
   * login reads what is saved on it. The user's own come first, so a shared one (which another
   * member could have planted for this site) is never the default while there is a choice.
   */
  loginTargets(items: readonly CipherSummary[]): LoginTarget[] {
    const targets = items.map((item): LoginTarget => {
      const { id, name, subtitle: username, organizationId } = item;
      if (!organizationId) return { id, name, username };
      const org = this.vault.organizations.find((o) => o.id === organizationId);
      return { id, name, username, sharedWith: org?.name ?? 'an organization' };
    });
    return targets.sort((a, b) => Number('sharedWith' in a) - Number('sharedWith' in b));
  }

  /** Whether any login saved for this page is in a vault this profile hides. */
  hasHiddenLoginsFor(url: string): boolean {
    const enabled = this.vault.enabledScopes;
    if (!enabled) return false;
    const page = this.search.pageFor(url);
    if (!page) return false;
    return this.vault.allItems.some(
      (item) =>
        item.type === CipherType.Login &&
        !isCipherInScope(item, enabled) &&
        matchScore(item.uris, page) > 0,
    );
  }

  private async startSession(userKey: SymmetricKey, token: TokenResponse | null): Promise<void> {
    this.grants.revokeAll();
    this.session = {
      userKey,
      accessToken: token?.access_token ?? null,
      accessTokenExpiresAt: token ? this.deps.now() + token.expires_in * 1000 : 0,
      revision: null,
    };
    // VaultState shows "unlocked" once it has the key; items arrive with showVault().
    this.vault.unlock(userKey, emptyVault());
    await this.deps.session.save(this.session);
    void this.armGate(userKey).catch(() => {
      log.warn('could not arm biometric unlock');
    });
  }

  private async accessToken(
    api: ApiClient,
    account: Account,
    userKey: SymmetricKey,
  ): Promise<string> {
    this.assertKey(userKey);
    const session = this.session;
    if (session?.accessToken && session.accessTokenExpiresAt - TOKEN_SKEW_MS > this.deps.now()) {
      return session.accessToken;
    }
    if (this.refreshing?.key !== userKey) {
      const refreshing = {
        key: userKey,
        token: this.refreshAccessToken(api, account, userKey).finally(() => {
          if (this.refreshing === refreshing) this.refreshing = null;
        }),
      };
      this.refreshing = refreshing;
    }
    return this.refreshing.token;
  }

  private async refreshAccessToken(
    api: ApiClient,
    account: Account,
    userKey: SymmetricKey,
  ): Promise<string> {
    if (!account.refreshToken) throw new ApiError('Your session expired. Log in again.', 401);
    const refreshToken = await decryptString(account.refreshToken, userKey);
    this.assertKey(userKey);
    const token = await api.refresh(refreshToken);
    this.assertKey(userKey);
    if (token.refresh_token && token.refresh_token !== refreshToken) {
      const updated = {
        ...account,
        refreshToken: await encryptString(token.refresh_token, userKey),
      };
      this.assertKey(userKey);
      await this.deps.account.save(updated);
      this.assertKey(userKey);
      this.vault.setAccount(updated);
    }
    this.session = {
      userKey,
      accessToken: token.access_token,
      accessTokenExpiresAt: this.deps.now() + token.expires_in * 1000,
      revision: this.session?.revision ?? null,
    };
    await this.deps.session.save(this.session);
    this.assertKey(userKey);
    return token.access_token;
  }

  // --- One item, on demand ----------------------------------------------------------------

  /**
   * Decrypt one item in full. Checks re-prompt when the caller is about to use a secret: a popup
   * session that already entered the master password isn't asked again until it closes or the
   * vault locks.
   */
  private async decryptItem(id: string, secret: RepromptAuth | null): Promise<DecryptedCipher> {
    await this.ready;
    const userKey = this.vault.key;
    if (!userKey) throw new CodedError('Vibepass is locked', 'locked');
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    if (secret && raw.reprompt === 1 && !this.grants.has(secret.session)) {
      if (secret.pin !== undefined) {
        await this.verifyPin(secret.pin, userKey);
      } else {
        await this.verifyPassword(secret.masterPassword);
        void this.renewPin(userKey).catch(() => undefined);
      }
      this.assertKey(userKey);
      this.grants.grant(secret.session);
    }
    const item = await this.withOwnerKey(raw, userKey, (key) => decryptCipher(raw, key));
    this.assertKey(userKey);
    return item;
  }

  /**
   * Call `run` with the key of an item's owner: the user's, or a copy of the organization's. A sync
   * replaces the organization keys and zeroes the old ones, so work that awaits while holding one
   * would go on with an all-zero key, and could upload a secret encrypted with it. The user key
   * needs no copy: only a lock zeroes it, and `assertKey` catches that before anything is sent.
   */
  private async withOwnerKey<T>(
    item: Pick<CipherResponse, 'organizationId'>,
    userKey: SymmetricKey,
    run: (ownerKey: SymmetricKey) => Promise<T>,
  ): Promise<T> {
    const live = ownerKeyFor(item, userKey, this.vault.orgKeys);
    if (!live) throw new Error('This item belongs to an organization you can no longer read');
    if (live === userKey) return run(userKey);
    const copy = live.slice();
    try {
      return await run(copy);
    } finally {
      copy.fill(0);
    }
  }

  /** Master password re-prompt: check the password against the account, offline. */
  async verifyPassword(password: string | undefined): Promise<void> {
    if (!password) {
      throw new CodedError('Enter your master password to continue', 'reprompt-required');
    }
    const account = this.vault.currentAccount;
    if (!account) throw new Error('Log in first');
    const key = await decryptUserKeyWithPassword(
      account.protectedUserKey,
      password,
      account.salt,
      account.kdf,
    );
    key.fill(0);
  }

  async item(id: string, auth: RepromptAuth = {}): Promise<CipherDetail> {
    const item = await this.decryptItem(id, auth);
    return toDetail(item, this.vault);
  }

  async reveal(id: string, fieldId: string, auth: RepromptAuth = {}): Promise<string> {
    const item = await this.decryptItem(id, auth);
    const { value, allowed } = secretValue(item, fieldId);
    if (!allowed) throw new Error('Your organization hides this value');
    if (value === null) throw new Error('That field is empty');
    return value;
  }

  async totp(id: string, auth: RepromptAuth = {}): Promise<TotpCode> {
    const item = await this.decryptItem(id, auth);
    if (!item.login?.totp) throw new Error('This item has no one-time password');
    const key = this.vault.key;
    const code = await generateTotp(item.login.totp, this.deps.now());
    this.assertKey(key);
    return code;
  }

  async fillData(id: string, auth: RepromptAuth = {}): Promise<FillData> {
    const item = await this.decryptItem(id, auth);
    const key = this.vault.key;
    const totp = item.login?.totp ? await generateTotp(item.login.totp, this.deps.now()) : null;
    this.assertKey(key);
    return { item, totp };
  }

  async attachment(
    id: string,
    attachmentId: string,
    auth: RepromptAuth = {},
  ): Promise<{ fileName: string; bytes: Uint8Array }> {
    const item = await this.decryptItem(id, auth);
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    const raw = this.vault.raw(id);
    if (!account || !userKey || !raw) throw new CodedError('Vibepass is locked', 'locked');
    const local = item.attachments.find((a) => a.id === attachmentId);
    if (!local) throw new Error('That attachment is no longer on this item');

    const api = await this.authedApi(account, userKey);
    const meta = await api.attachment(id, attachmentId);
    if (!meta.url) throw new Error('The server did not return a download link');
    const encrypted = await api.download(meta.url);

    const bytes = await this.withOwnerKey(raw, userKey, async (ownerKey) => {
      const itemKey = await cipherKey(raw, ownerKey);
      const wrapped = meta.key ?? local.key;
      return decryptFile(encrypted, wrapped ? await unwrapKey(wrapped, itemKey) : itemKey);
    });
    this.assertKey(userKey);
    return { fileName: local.fileName, bytes };
  }

  // --- Writes (Phase 2) -------------------------------------------------------------------
  // Every write goes to the server first; local state changes only from the server's answer,
  // applied to the encrypted cache and decrypted again, so the cache and the view never drift.

  /** Unlocked, with editing turned on: the API client, account, and user key for a write. */
  private async writer(): Promise<{ api: ApiClient; account: Account; userKey: SymmetricKey }> {
    await this.ready;
    const account = this.vault.currentAccount;
    const userKey = this.vault.key;
    if (!account || !userKey) throw new CodedError('Vibepass is locked', 'locked');
    if (!(await this.deps.writesEnabled())) {
      throw new CodedError('Turn on editing in Settings to change your vault', 'writes-off');
    }
    // A sync in flight would replace the view with a copy from before this write.
    await this.syncing?.catch(() => undefined);
    return { api: await this.authedApi(account, userKey), account, userKey };
  }

  /** Apply a change to the cached sync response, then show the result. */
  private async applyChange(
    account: Account,
    change: (sync: CachedVault) => CachedVault,
  ): Promise<void> {
    const cached = await this.deps.cache.read(account.userId);
    if (!cached) {
      await this.runSync(true);
      return;
    }
    const next = change(cached);
    await this.deps.cache.write(account.userId, next);
    await this.showVault(next);
    this.notify();
  }

  private applyCipher(account: Account, cipher: CipherResponse): Promise<void> {
    return this.applyChange(account, (sync) => {
      const index = sync.ciphers.findIndex((c) => c.id === cipher.id);
      const ciphers = [...sync.ciphers];
      if (index >= 0) ciphers[index] = { ...ciphers[index], ...cipher };
      else ciphers.push(cipher);
      return { ...sync, ciphers };
    });
  }

  /** An item, decrypted for the editor. Asks for the master password on re-prompt items. */
  async editable(id: string, auth: RepromptAuth = {}): Promise<EditableItem> {
    const item = await this.decryptItem(id, auth);
    if (!item.canEdit) throw new Error('You can’t edit this item');
    if (item.deletedDate) throw new Error('Restore this item before editing it');
    const draft = toDraft(item);
    if (!item.viewPassword) {
      draft.fields = [];
      draft.login = null;
    }
    return {
      restricted: !item.viewPassword,
      id: item.id,
      revisionDate: item.revisionDate,
      organization: item.organizationId
        ? (this.vault.organizations.find((o) => o.id === item.organizationId)?.name ?? null)
        : null,
      owner: { organizationId: item.organizationId, collectionIds: [...item.collectionIds] },
      draft,
      attachments: attachmentList(item),
    };
  }

  /** Organizations the user can add items to, each with the collections they can see. */
  saveTargets(): SaveTarget[] {
    const targets: SaveTarget[] = [];
    const enabled = this.vault.enabledScopes;
    for (const org of this.vault.organizations) {
      if (enabled && !enabled.has(orgScope(org.id))) continue;
      const collections = this.vault.collections
        .filter((c) => c.organizationId === org.id)
        .map(({ id, name, readOnly, noRemove }) => ({ id, name, readOnly, noRemove }));
      if (collections.some((c) => !c.readOnly)) {
        targets.push({ id: org.id, name: org.name, collections });
      }
    }
    return targets;
  }

  /**
   * Check where an item is being saved. Items can be created in an organization or moved into
   * one, never out of one, and only into collections the user can add items to. Collections the
   * user can't change but the item is already in stay.
   */
  private checkOwner(base: CipherResponse | null, owner: ItemOwner | undefined): ItemOwner {
    const current: ItemOwner = {
      organizationId: base?.organizationId ?? null,
      collectionIds: base?.collectionIds ?? [],
    };
    if (!owner) {
      if (base) return current;
      const fallback = this.defaultOwner();
      if (!fallback) throw new Error(NO_SAVE_PLACE);
      return fallback;
    }
    if (current.organizationId && owner.organizationId !== current.organizationId) {
      throw new Error('Items can’t be moved out of an organization');
    }
    // Never save into a vault this profile hides (issue #13). An item that is already there
    // can't be opened for editing anyway, since hidden items aren't returned by id.
    const enabled = this.vault.enabledScopes;
    const hidden = (scope: ScopeId) => enabled !== null && !enabled.has(scope);
    if (!owner.organizationId) {
      if (hidden(PERSONAL_SCOPE)) throw new Error('That vault is turned off in Settings');
      return { organizationId: null, collectionIds: [] };
    }
    const org = owner.organizationId;
    if (!this.vault.organizations.some((o) => o.id === org) || !this.vault.orgKeys.has(org)) {
      throw new Error('You’re no longer a member of that organization');
    }
    if (hidden(orgScope(org))) throw new Error('That vault is turned off in Settings');
    const collectionIds = [...new Set(owner.collectionIds)];
    if (collectionIds.length === 0) throw new Error('Pick at least one collection');
    for (const id of collectionIds) {
      if (current.collectionIds.includes(id)) continue;
      const collection = this.vault.collections.find((c) => c.id === id);
      if (!collection || collection.organizationId !== org) {
        throw new Error('That collection no longer exists');
      }
      if (collection.readOnly) {
        throw new Error(`You can’t add items to ${collection.name}`);
      }
    }
    for (const id of current.collectionIds) {
      if (collectionIds.includes(id)) continue;
      const collection = this.vault.collections.find((c) => c.id === id);
      if (collection && (collection.readOnly || collection.noRemove)) {
        throw new Error(`You can’t remove items from ${collection.name}`);
      }
    }
    return { organizationId: org, collectionIds };
  }

  /**
   * Save an item: create it when `id` is null, otherwise update it. `revisionDate` is the copy
   * the editor started from; if the server or a sync has a newer one, this throws a conflict
   * unless `overwrite` is set, in which case it syncs and saves over the newest copy.
   */
  saveItem(request: SaveItemRequest): Promise<string> {
    return this.persistItem(request, 'editor');
  }

  private async persistItem(
    request: SaveItemRequest,
    source: 'editor' | 'worker',
    passkey?: PasskeyChange,
  ): Promise<string> {
    const { api, account, userKey } = await this.writer();
    if (request.overwrite) await this.runSync(true);
    const base = request.id ? this.vault.raw(request.id) : null;
    if (request.id && !base) throw new Error('That item is no longer in your vault');
    if (base && !request.overwrite && request.revisionDate !== base.revisionDate) {
      throw new ConflictError();
    }
    const previous = base
      ? await this.withOwnerKey(base, userKey, (key) => decryptCipher(base, key))
      : null;
    if (previous && !previous.canEdit) throw new Error('You can’t edit this item');
    const owner = this.checkOwner(base, request.owner);
    const moving = Boolean(base && !base.organizationId && owner.organizationId);
    if (
      request.draft.folderId &&
      !this.vault.folders.some((f) => f.id === request.draft.folderId)
    ) {
      throw new Error('That folder no longer exists');
    }
    const draft = { ...request.draft };
    if (source === 'editor' && previous && !previous.viewPassword) {
      const original = toDraft(previous);
      draft.login = original.login;
      draft.fields = original.fields;
    }
    const pending = draft.type === CipherType.SshKey ? draft.sshKey?.pending : null;
    if (pending && previous && !previous.viewPassword) {
      throw new Error('Your organization doesn’t let you replace this key');
    }
    const sshKey = pending ? this.sshKeys.get(pending) : undefined;
    const body = await this.withOwnerKey(owner, userKey, async (ownerKey) => {
      const from =
        base && moving && owner.organizationId
          ? await rehomeCipher(base, userKey, ownerKey, owner.organizationId)
          : base;
      return encryptDraft(
        draft,
        from,
        previous,
        {
          ownerKey,
          userId: account.userId,
          now: new Date(this.deps.now()),
          organizationId: owner.organizationId,
        },
        { passkey, sshKey },
      );
    });
    this.assertKey(userKey);
    const { collectionIds } = owner;
    let saved: CipherResponse;
    if (!base || !request.id) {
      saved = owner.organizationId
        ? await api.createOrgCipher(body, collectionIds)
        : await api.createCipher(body);
    } else if (moving) {
      saved = await api.shareCipher(request.id, body, collectionIds);
    } else {
      saved = await api.updateCipher(request.id, body);
      const before = new Set(base.collectionIds ?? []);
      const changed =
        owner.organizationId !== null &&
        (before.size !== collectionIds.length || collectionIds.some((id) => !before.has(id)));
      if (changed) {
        const answer = await this.sendCollections(api, request.id, collectionIds);
        if (!answer) {
          // The user may have moved it somewhere they can't see. The save itself worked, so a
          // sync that fails now is left to the next one.
          if (pending) this.sshKeys.delete(pending);
          await this.settleVisibility(request.id).catch(() => {
            log.warn('Saved an item but could not sync afterwards');
          });
          return request.id;
        }
        saved = { ...saved, ...answer };
      }
    }
    // The server has the key now. Until here a failed step can be tried again with the handle.
    if (pending) this.sshKeys.delete(pending);
    // Some servers leave collections (and a moved item's folder) out of the answer.
    if (owner.organizationId && !saved.collectionIds?.length) saved = { ...saved, collectionIds };
    try {
      await this.applyCipher(account, saved);
    } catch {
      // The save itself worked. Reporting a failure would invite a retry, and a second copy of a
      // new item; the next sync brings the view up to date.
      log.warn('Saved an item but could not update the local copy');
    }
    return saved.id;
  }

  /**
   * A login's username and password, for the worker's own comparisons (is this submitted login
   * already saved?). Never returned to a page or the popup.
   */
  async credentials(id: string): Promise<{ username: string | null; password: string | null }> {
    const item = await this.decryptItem(id, null);
    return { username: item.login?.username ?? null, password: item.login?.password ?? null };
  }

  // --- Passkeys -----------------------------------------------------------------------------

  /** Logins in the vault (not the trash) that hold passkeys, decrypted. Worker use only. */
  async passkeyLogins(): Promise<DecryptedCipher[]> {
    await this.ready;
    const out: DecryptedCipher[] = [];
    for (const summary of this.vault.items) {
      if (summary.type !== CipherType.Login) continue;
      const raw = this.vault.raw(summary.id);
      if (!raw?.login?.fido2Credentials?.length || raw.deletedDate) continue;
      out.push(await this.decryptItem(summary.id, null));
    }
    return out;
  }

  /** One login, decrypted, for signing with its passkey. Asks for re-prompt like a fill. */
  passkeyLogin(id: string, auth: RepromptAuth = {}): Promise<DecryptedCipher> {
    return this.decryptItem(id, auth);
  }

  /**
   * Save a new passkey: onto an existing login when `id` is set, else as a new login named for
   * the site in `owner`, the place the user was shown. Needs editing turned on, like every write.
   */
  async savePasskey(
    id: string | null,
    passkey: StoredPasskey,
    owner: ItemOwner | null,
  ): Promise<string> {
    if (id) {
      const item = await this.decryptItem(id, null);
      if (!item.login) throw new Error('Passkeys can only be saved on logins');
      const draft = toDraft(item);
      if (draft.login && !draft.login.username && passkey.userName) {
        draft.login.username = passkey.userName;
      }
      return this.persistItem({ id, draft, revisionDate: item.revisionDate }, 'worker', {
        add: passkey,
      });
    }
    if (!owner) throw new Error(NO_SAVE_PLACE);
    const draft = newDraft(CipherType.Login);
    draft.name = passkey.rpName || passkey.rpId;
    if (draft.login) {
      draft.login.username = passkey.userName ?? '';
      draft.login.uris = [{ uri: `https://${passkey.rpId}`, match: null }];
    }
    return this.persistItem({ id: null, draft, owner }, 'worker', { add: passkey });
  }

  /** Store a passkey's new signature counter. */
  async savePasskeyCounter(id: string, credentialId: string, value: number): Promise<void> {
    const item = await this.decryptItem(id, null);
    await this.persistItem(
      { id, draft: toDraft(item), revisionDate: item.revisionDate },
      'worker',
      { counter: { credentialId, value } },
    );
  }

  /** Change only a login's password (from the update banner), keeping the old one in history. */
  async updatePassword(id: string, password: string): Promise<void> {
    const item = await this.decryptItem(id, null);
    if (!item.login) throw new Error('Only logins have a password to update');
    const draft = toDraft(item);
    if (draft.login) draft.login.password = password;
    await this.persistItem({ id, draft, revisionDate: item.revisionDate }, 'worker');
  }

  /**
   * Add a "Sign in with" provider to a login (from the save banner). A provider it already has
   * is replaced, so the link is updated rather than doubled.
   */
  async addProvider(id: string, link: ProviderLink): Promise<void> {
    const item = await this.decryptItem(id, null);
    if (!item.login) throw new Error('Only logins can sign in with a provider');
    if (!item.canEdit) throw new Error('You can’t edit this item');
    const draft = toDraft(item);
    const field = {
      name: SIGN_IN_WITH_FIELD,
      value: formatProviderValue(link),
      type: FieldType.Text,
      linkedId: null,
    };
    const at = draft.fields.findIndex(
      (f) =>
        f.type === FieldType.Text &&
        isSignInWithField(f.name) &&
        parseProviderValue(f.value)?.provider === link.provider,
    );
    if (at === -1) draft.fields.push(field);
    else draft.fields[at] = field;
    await this.persistItem({ id, draft, revisionDate: item.revisionDate }, 'worker');
  }

  // --- Attachments ---------------------------------------------------------------------------

  /**
   * An item whose attachments the user may change, with its current server copy. Re-prompt items
   * ask like the editor does; null only once this request has passed that check.
   */
  private async attachmentTarget(id: string, auth: RepromptAuth | null) {
    const item = await this.decryptItem(id, auth);
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    if (!item.canEdit) throw new Error('You can’t edit this item');
    if (item.deletedDate) throw new Error('Restore this item before changing its attachments');
    return { item, raw };
  }

  /**
   * Encrypt a file with a key of its own (wrapped with the item's key) and add it to an item.
   * The server first reserves a place for it, then takes the file; if the file doesn't arrive,
   * the place is given up again so no broken attachment stays behind.
   *
   * @param read gets the file's content. Called only once the item is known to take it.
   */
  async addAttachment(
    request: { id: string; fileName: string; size: number; revisionDate?: string | undefined },
    read: () => Promise<Uint8Array>,
    { onProgress, signal }: UploadHooks = {},
    auth: RepromptAuth = {},
  ): Promise<AttachmentChange> {
    const { id } = request;
    const { account, userKey } = await this.writer();
    await this.attachmentTarget(id, auth);
    const fileName = request.fileName.trim();
    if (!fileName) throw new Error('That file has no name');
    if (request.size > MAX_ATTACHMENT_BYTES) throw new Error('Files can be at most 500 MB');
    const plain = await read();
    this.assertKey(userKey);

    // Asked for after reading, which can take a while, so the upload starts with a live token.
    const api = await this.authedApi(account, userKey);
    const { raw, place, encryptedName, data } = await this.reserveAttachment(
      api,
      userKey,
      id,
      fileName,
      plain,
      signal,
    );
    try {
      if (place.fileUploadType !== DIRECT_UPLOAD) {
        throw new Error('Your server stores attachments elsewhere, which isn’t supported yet');
      }
      await api.uploadAttachment(id, place.attachmentId, encryptedName, data, {
        onProgress,
        signal,
      });
    } catch (error) {
      await api.deleteAttachment(id, place.attachmentId).catch(() => {
        log.warn('could not remove an unfinished attachment');
      });
      // The item's revision moved on even so.
      if (this.vault.key === userKey) {
        await this.refreshCipher(account, userKey, id).catch(() => undefined);
      }
      throw error;
    }
    return this.attachmentsChanged(account, userKey, raw, request.revisionDate, [
      ...(raw.attachments ?? []),
      {
        id: place.attachmentId,
        fileName: encryptedName,
        key: place.key,
        size: data.size,
        sizeName: null,
      },
    ]);
  }

  /**
   * Encrypt a file for an item as it is now (reading a big file takes a while) and reserve its
   * place. An attachment overwrites nothing, so when another device changed the item since the
   * last sync, this syncs and tries once more instead of asking.
   */
  private async reserveAttachment(
    api: ApiClient,
    userKey: SymmetricKey,
    id: string,
    fileName: string,
    plain: Uint8Array,
    signal: AbortSignal | undefined,
  ) {
    for (let retried = false; ; retried = true) {
      const { raw } = await this.attachmentTarget(id, null);
      const { encryptedName, file } = await this.withOwnerKey(raw, userKey, async (ownerKey) => {
        const itemKey = await cipherKey(raw, ownerKey);
        return {
          encryptedName: await encryptString(fileName, itemKey),
          file: await encryptFile(plain, itemKey),
        };
      });
      this.assertKey(userKey);
      if (signal?.aborted) throw new UploadStoppedError();
      try {
        const place = await api.createAttachment(id, {
          key: file.key,
          fileName: encryptedName,
          fileSize: file.data.length,
          lastKnownRevisionDate: raw.revisionDate,
          adminRequest: false,
        });
        return {
          raw,
          place: { ...place, key: file.key },
          encryptedName,
          data: new Blob([file.data]),
        };
      } catch (error) {
        if (!(error instanceof ConflictError) || retried) throw error;
        await this.runSync(true);
      }
    }
  }

  /** Delete a file from an item, for good: attachments have no trash. */
  async deleteAttachment(
    request: { id: string; attachmentId: string; revisionDate?: string | undefined },
    auth: RepromptAuth = {},
  ): Promise<AttachmentChange> {
    const { api, account, userKey } = await this.writer();
    const { raw } = await this.attachmentTarget(request.id, auth);
    if (!raw.attachments?.some((a) => a.id === request.attachmentId)) {
      throw new Error('That attachment is no longer on this item');
    }
    await api.deleteAttachment(request.id, request.attachmentId);
    return this.attachmentsChanged(
      account,
      userKey,
      raw,
      request.revisionDate,
      (raw.attachments ?? []).filter((a) => a.id !== request.attachmentId),
    );
  }

  /**
   * Show the server's copy after an attachment change, and tell the editor where it stands.
   *
   * @param expected the attachments as they should be now. Shown when the server's copy can't be
   *   fetched: the change itself worked, so it must not look like it failed (and be repeated).
   */
  private async attachmentsChanged(
    account: Account,
    userKey: SymmetricKey,
    before: CipherResponse,
    editorRevision: string | undefined,
    expected: AttachmentResponse[],
  ): Promise<AttachmentChange> {
    let after: CipherResponse;
    try {
      after = await this.refreshCipher(account, userKey, before.id);
    } catch (error) {
      if (this.vault.key !== userKey) throw error;
      log.warn('could not refresh an item after an attachment change');
      // Keeps the old revision, so the next sync replaces it and a save before that asks.
      const current = this.vault.raw(before.id) ?? before;
      after = { ...current, attachments: expected };
      await this.applyCipher(account, after);
      void this.backgroundSync(true);
    }
    // Every edit re-encrypts the name with a new IV, so the same name means the same content.
    const sameContent = before.revisionDate === editorRevision && before.name === after.name;
    const item = await this.decryptItem(before.id, null);
    return {
      attachments: attachmentList(item),
      revisionDate: sameContent ? after.revisionDate : (editorRevision ?? null),
    };
  }

  /** Replace one cached item with the server's current copy. */
  private async refreshCipher(
    account: Account,
    userKey: SymmetricKey,
    id: string,
  ): Promise<CipherResponse> {
    // An upload can outlast the access token, so ask for a client again.
    const api = await this.authedApi(account, userKey);
    const cipher = await api.cipher(id);
    this.assertKey(userKey);
    await this.syncing?.catch(() => undefined);
    // Attachments don't change collections, and Vaultwarden's answers for one item can leave out
    // read-only ones, so keep the list from the last sync.
    const collectionIds = this.vault.raw(id)?.collectionIds ?? cipher.collectionIds;
    await this.applyCipher(account, {
      ...cipher,
      ...(collectionIds === undefined ? {} : { collectionIds }),
    });
    this.assertKey(userKey);
    return cipher;
  }

  /** Favorite or move an item without re-encrypting it. */
  async organize(
    id: string,
    patch: { favorite?: boolean | undefined; folderId?: string | null | undefined },
  ): Promise<void> {
    const { api, account } = await this.writer();
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    const folderId = patch.folderId === undefined ? raw.folderId : patch.folderId;
    if (folderId && !this.vault.folders.some((f) => f.id === folderId)) {
      throw new Error('That folder no longer exists');
    }
    const saved = await api.updateCipherPartial(id, {
      folderId,
      favorite: patch.favorite ?? raw.favorite,
    });
    // Some servers answer the partial update with a thin copy; keep what it leaves out.
    await this.applyCipher(account, { ...raw, ...saved, folderId, favorite: saved.favorite });
  }

  /**
   * Send an item's new collections. Read-only ones are left out of the request: the server keeps
   * them anyway, and Vaultwarden refuses the whole change when they're in it. Its answer leaves
   * them out too, so they are put back. Null when the answer names no collection the user can
   * see, which `settleVisibility` sorts out.
   */
  private async sendCollections(
    api: ApiClient,
    id: string,
    collectionIds: string[],
  ): Promise<(Partial<CipherResponse> & { collectionIds: string[] }) | null> {
    const known = new Map(this.vault.collections.map((c) => [c.id, c]));
    const kept = collectionIds.filter((c) => known.get(c)?.readOnly);
    const answer = await api.updateCipherCollections(
      id,
      collectionIds.filter((c) => !kept.includes(c)),
    );
    if (answer.unavailable || answer.cipher?.collectionIds?.length === 0) return null;
    // An answer without collections means the ones we asked for.
    const saved = [...new Set([...kept, ...(answer.cipher?.collectionIds ?? collectionIds)])];
    if (!saved.some((c) => known.has(c))) return null;
    return { ...answer.cipher, collectionIds: saved };
  }

  /**
   * Whether the user can still see an item after its collections changed. Vaultwarden answers
   * with an empty collection list when they can't, but that could also be a server that doesn't
   * fill the list in. A sync tells which, though not one that was already running: it may have
   * read the vault before the change.
   */
  private async settleVisibility(id: string): Promise<boolean> {
    await this.syncing?.catch(() => undefined);
    await this.runSync(true);
    return this.vault.summary(id) !== null;
  }

  /**
   * Change which collections an organization item is in, without re-encrypting it. Returns
   * whether the user can still see the item: it may be left only in collections they can't.
   */
  async setCollections(id: string, collectionIds: string[]): Promise<{ visible: boolean }> {
    const { api, account } = await this.writer();
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    if (!raw.organizationId) throw new Error('Only organization items have collections');
    if (raw.deletedDate) throw new Error('Restore this item before editing it');
    if (raw.edit === false) throw new Error('You can’t edit this item');
    if (collectionIds.length === 0) {
      throw new Error('An organization item has to stay in at least one collection');
    }
    const next = this.checkOwner(raw, { organizationId: raw.organizationId, collectionIds });
    const before = new Set(raw.collectionIds ?? []);
    if (before.size === next.collectionIds.length && next.collectionIds.every((c) => before.has(c)))
      return { visible: true };

    let answer: Awaited<ReturnType<VaultService['sendCollections']>>;
    try {
      answer = await this.sendCollections(api, id, next.collectionIds);
    } catch (error) {
      if (error instanceof ApiError && isPermissionError(error)) {
        throw new Error(
          'Your organization doesn’t let you make this change. Sync to see your current access.',
          { cause: error },
        );
      }
      throw error;
    }
    if (!answer) return { visible: await this.settleVisibility(id) };
    // The folder and favorite are the user's own and can't change here, so an answer that
    // leaves them empty doesn't clear them. They come from the copy we have now, which another
    // window may have changed while we waited.
    const current = this.vault.raw(id) ?? raw;
    await this.applyCipher(account, {
      ...current,
      ...answer,
      folderId: current.folderId,
      favorite: current.favorite,
    });
    return { visible: true };
  }

  /**
   * The full view's bulk actions (issue #15): trash, favorite, or move to a folder. Each item
   * uses the same server call as the one-item action, so nothing is re-encrypted; the changes
   * are shown together at the end. Items that fail are reported and the rest go ahead.
   */
  async bulk(request: BulkRequest): Promise<BulkResult> {
    const { api, account } = await this.writer();
    const ids = [...new Set(request.ids.filter((id) => typeof id === 'string'))];
    if (ids.length > BULK_MAX) throw new Error(`Choose at most ${String(BULK_MAX)} items at once`);
    const { action } = request;
    const folderId = action === 'move' ? request.folderId : undefined;
    if (folderId && !this.vault.folders.some((f) => f.id === folderId)) {
      throw new Error('That folder no longer exists');
    }
    const updates: CipherResponse[] = [];
    const failed: BulkResult['failed'] = [];
    const deletedDate = new Date(this.deps.now()).toISOString();
    const one = async (id: string): Promise<void> => {
      const raw = this.vault.raw(id);
      try {
        if (!raw || raw.deletedDate) throw new Error('That item is no longer in your vault');
        if (action === 'trash') {
          if (raw.edit === false) throw new Error('You can’t delete this item');
          await api.softDeleteCipher(id);
          updates.push({ ...raw, deletedDate });
          return;
        }
        const nextFolder = folderId === undefined ? raw.folderId : folderId;
        const favorite = action === 'move' ? raw.favorite : action === 'favorite';
        if (nextFolder === raw.folderId && favorite === raw.favorite) {
          updates.push(raw);
          return;
        }
        const saved = await api.updateCipherPartial(id, { folderId: nextFolder, favorite });
        updates.push({ ...raw, ...saved, folderId: nextFolder, favorite: saved.favorite });
      } catch (error) {
        failed.push({ id, error: error instanceof Error ? error.message : 'Could not change' });
      }
    };
    // A few at a time: quicker than one by one, without flooding a small server.
    const queue = [...ids];
    const workers = Array.from({ length: Math.min(BULK_PARALLEL, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
    });
    await Promise.all(workers);
    if (updates.length > 0) {
      const byId = new Map(updates.map((u) => [u.id, u]));
      await this.applyChange(account, (sync) => ({
        ...sync,
        ciphers: sync.ciphers.map((c) => {
          const update = byId.get(c.id);
          return update ? { ...c, ...update } : c;
        }),
      }));
    }
    const failedIds = new Set(failed.map((f) => f.id));
    return { done: ids.filter((id) => !failedIds.has(id)), failed };
  }

  /** Move an item to the trash; it can be restored from there. */
  async trashItem(id: string): Promise<void> {
    const { api, account } = await this.writer();
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    if (raw.edit === false) throw new Error('You can’t delete this item');
    await api.softDeleteCipher(id);
    await this.applyCipher(account, {
      ...raw,
      deletedDate: new Date(this.deps.now()).toISOString(),
    });
  }

  async restoreItem(id: string): Promise<void> {
    const { api, account } = await this.writer();
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    const restored = await api.restoreCipher(id);
    await this.applyCipher(account, { ...raw, ...restored, deletedDate: null });
  }

  /** Delete an item for good. Only from the trash, so one click can't lose an item. */
  async deleteItem(id: string): Promise<void> {
    const { api, account } = await this.writer();
    const raw = this.vault.raw(id);
    if (!raw) throw new Error('That item is no longer in your vault');
    if (!raw.deletedDate) throw new Error('Move the item to the trash first');
    await api.deleteCipher(id);
    await this.applyChange(account, (sync) => ({
      ...sync,
      ciphers: sync.ciphers.filter((c) => c.id !== id),
    }));
  }

  trash(): readonly TrashItem[] {
    return this.vault.trash;
  }

  folders(): readonly FolderSummary[] {
    return this.vault.folders;
  }

  async createFolder(name: string): Promise<FolderSummary> {
    const { api, account, userKey } = await this.writer();
    const clean = folderName(name);
    const folder = await api.createFolder({ name: await encryptString(clean, userKey) });
    await this.applyChange(account, (sync) => ({ ...sync, folders: [...sync.folders, folder] }));
    return { id: folder.id, name: clean };
  }

  async renameFolder(id: string, name: string): Promise<void> {
    const { api, account, userKey } = await this.writer();
    if (!this.vault.folders.some((f) => f.id === id)) throw new Error('That folder is gone');
    const folder = await api.updateFolder(id, {
      name: await encryptString(folderName(name), userKey),
    });
    await this.applyChange(account, (sync) => ({
      ...sync,
      folders: sync.folders.map((f) => (f.id === id ? { ...f, ...folder } : f)),
    }));
  }

  /** Delete a folder. Its items stay in the vault, with no folder. */
  async deleteFolder(id: string): Promise<void> {
    const { api, account } = await this.writer();
    await api.deleteFolder(id);
    await this.applyChange(account, (sync) => ({
      ...sync,
      folders: sync.folders.filter((f) => f.id !== id),
      ciphers: sync.ciphers.map((c) => (c.folderId === id ? { ...c, folderId: null } : c)),
    }));
  }

  // --- Generator --------------------------------------------------------------------------

  generatorOptions(): Promise<StoredGeneratorOptions> {
    return this.deps.generator.loadOptions();
  }

  /**
   * Generate a password with the given options (remembered as the last used), or the last used
   * ones, or a site's `passwordrules`. Every result goes into the encrypted history first, so
   * a save that fails later never loses it.
   */
  async generatePassword(
    request: { options?: StoredGeneratorOptions | undefined; rules?: string | null } = {},
  ): Promise<string> {
    await this.ready;
    const userKey = this.vault.key;
    if (!userKey) throw new CodedError('Vibepass is locked', 'locked');
    if (request.options) await this.deps.generator.saveOptions(request.options);
    const stored = request.options ?? (await this.deps.generator.loadOptions());
    const password =
      request.rules === undefined
        ? await generate(activeOptions(stored))
        : await generateForRules(request.rules, activeOptions(stored));
    const entry = JSON.stringify({
      password,
      lastUsedDate: new Date(this.deps.now()).toISOString(),
    });
    const history = await this.deps.generator.loadHistory();
    await this.deps.generator.saveHistory(
      [await encryptString(entry, userKey), ...history].slice(0, HISTORY_LIMIT),
    );
    this.assertKey(userKey);
    return password;
  }

  /** Generate an SSH key pair. The private key waits in the worker until the item is saved. */
  async generateSshKey(algorithm: SshKeyAlgorithm): Promise<SshKeyDraft> {
    return this.holdSshKey(() => generateSshKey(algorithm));
  }

  /** Read a pasted private key, and hold it like a generated one. */
  async importSshKey(privateKey: string, passphrase?: string): Promise<SshKeyDraft> {
    return this.holdSshKey(async () => {
      try {
        return await importSshKey(privateKey, passphrase);
      } catch (error) {
        if (!(error instanceof SshImportError)) throw error;
        const message = SSH_IMPORT_MESSAGE[error.problem];
        if (error.problem === 'passphrase-needed' || error.problem === 'wrong-passphrase') {
          throw new CodedError(message, 'ssh-passphrase');
        }
        throw new Error(message, { cause: error });
      }
    });
  }

  private async holdSshKey(make: () => Promise<SshKeyPair>): Promise<SshKeyDraft> {
    await this.ready;
    const userKey = this.vault.key;
    if (!userKey) throw new CodedError('Vibepass is locked', 'locked');
    const pair = await make();
    this.assertKey(userKey);
    return this.sshKeys.add(pair);
  }

  /** Generated passwords, newest first. Entries we can't read (another account) are skipped. */
  async generatorHistory(): Promise<PasswordHistoryEntry[]> {
    await this.ready;
    const userKey = this.vault.key;
    if (!userKey) throw new CodedError('Vibepass is locked', 'locked');
    const entries: PasswordHistoryEntry[] = [];
    for (const enc of await this.deps.generator.loadHistory()) {
      try {
        const value = JSON.parse(await decryptString(enc, userKey)) as PasswordHistoryEntry;
        if (typeof value.password === 'string') entries.push(value);
      } catch {
        // Skip it.
      }
    }
    this.assertKey(userKey);
    return entries;
  }

  async clearGeneratorHistory(): Promise<void> {
    await this.deps.generator.clearHistory();
  }

  /** After a worker restart: reload the account, and the unlocked session if there is one. */
  private async restore(): Promise<void> {
    const account = await this.deps.account.load();
    this.vault.setAccount(account);
    if (!account) return;
    const pin = await this.deps.pin.load();
    if (pin && pin.userId === account.userId) {
      this.pin = pin;
      this.pinInSession = (await this.deps.pin.loadSession()) !== null;
      this.publishPin();
    } else if (pin) {
      await this.deps.pin.clear();
    }
    const biometric = await this.deps.biometric.load();
    if (biometric && biometric.userId === account.userId) {
      this.biometric = biometric;
      this.gateReady = biometric.mode === 'gate' && (await this.deps.biometric.loadGate()) !== null;
      this.publishBiometric();
    } else if (biometric) {
      await this.deps.biometric.clear();
    }
    const session = await this.deps.session.load();
    if (!session) return;
    this.session = session;
    this.vault.unlock(session.userKey, emptyVault());
    const cached = await this.deps.cache.read(account.userId);
    if (cached) await this.showVault(cached);
  }
}

const SSH_IMPORT_MESSAGE: Record<SshImportProblem, string> = {
  unreadable:
    'That isn’t a private key Vibepass can read. Paste the whole file, first and last lines included.',
  'passphrase-needed': 'This key has a passphrase. Enter it to import the key.',
  'wrong-passphrase': 'That passphrase doesn’t open this key',
  type: 'This key is in an older format or of a type Bitwarden can’t store. Running “ssh-keygen -p -f” on the key file converts older formats.',
};

function attachmentList(item: DecryptedCipher): AttachmentSummary[] {
  return item.attachments.map(({ id, fileName, sizeName }) => ({ id, fileName, sizeName }));
}

/**
 * The server refused a change to an item for lack of access. Bitwarden answers 403, or 404 for an
 * item the user can't edit; Vaultwarden answers 400 with a message.
 */
function isPermissionError(error: ApiError): boolean {
  if (error.status === 403 || error.status === 404) return true;
  return (
    error.status === 400 &&
    /no rights|permission|cannot be changed|not write accessible/i.test(error.message)
  );
}

/** Folder names are short labels; Bitwarden nests folders with "/" in the name. */
function folderName(name: string): string {
  const clean = name.trim();
  if (!clean) throw new Error('Give the folder a name');
  if (clean.length > 200) throw new Error('That folder name is too long');
  return clean;
}
