import type { CipherResponse } from '../api/types';
import { NO_PIN, type LockState, type PinStatus, type VaultStatus } from '../shared/messages';
import type { Account } from '../storage/account';
import type { SymmetricKey } from '../crypto/types';
import type {
  CipherSummary,
  CollectionSummary,
  FolderSummary,
  OrganizationSummary,
  TrashItem,
} from './types';
import type { DecryptedVault } from './decrypt';
import { isCipherInScope } from './scope';

/**
 * In-memory vault state owned by the background worker.
 *
 * MV3 service workers can be terminated at any time, so anything that must survive a restart
 * while unlocked goes to session storage (see src/storage/session.ts), never to local storage.
 */
export class VaultState {
  private account: Account | null = null;
  private userKey: SymmetricKey | null = null;
  private orgKeyMap = new Map<string, SymmetricKey>();
  private rawCiphers = new Map<string, CipherResponse>();
  /** Every item, in scope or not. */
  private allCiphers: CipherSummary[] = [];
  /** The items in scope: what every query sees. */
  private ciphers: CipherSummary[] = [];
  private allTrash: TrashItem[] = [];
  /** Enabled vault scopes (issue #13); null shows everything. */
  private scope: ReadonlySet<string> | null = null;
  private folderList: FolderSummary[] = [];
  private collectionList: CollectionSummary[] = [];
  private organizationList: OrganizationSummary[] = [];
  private trashList: TrashItem[] = [];
  private lastSync: string | null = null;
  private lastSyncError: string | null = null;
  /** Bumped whenever the decrypted view changes, so open views know to reload. */
  private version = 0;
  private pinStatus: PinStatus = NO_PIN;
  private biometric = false;
  private biometricReady = false;
  private live = false;

  /** Live sync's connection, for the status line. Returns whether it changed. */
  setLiveSync(on: boolean): boolean {
    if (this.live === on) return false;
    this.live = on;
    return true;
  }

  setBiometric(on: boolean, ready: boolean): void {
    this.biometric = on;
    this.biometricReady = on && ready;
  }

  /** The service keeps PIN unlock's state; the vault only reports it. */
  setPin(pin: PinStatus): void {
    this.pinStatus = pin;
  }

  get state(): LockState {
    if (!this.account) return 'logged-out';
    return this.userKey ? 'unlocked' : 'locked';
  }

  status(): VaultStatus {
    return {
      state: this.state,
      serverUrl: this.account?.serverUrl ?? null,
      email: this.account?.email ?? null,
      lastSync: this.lastSync,
      itemCount: this.userKey ? this.ciphers.length : 0,
      syncError: this.userKey ? this.lastSyncError : null,
      version: this.version,
      pin: this.account ? this.pinStatus : NO_PIN,
      biometric: this.account !== null && this.biometric,
      biometricReady: this.account !== null && this.biometricReady,
      liveSync: this.userKey !== null && this.live,
    };
  }

  get currentAccount(): Account | null {
    return this.account;
  }

  get key(): SymmetricKey | null {
    return this.userKey;
  }

  /** Items in the enabled vault scopes. Everything that lists, searches, or fills uses this. */
  get items(): readonly CipherSummary[] {
    return this.ciphers;
  }

  /** Every item, including hidden scopes. Only for telling the user something is hidden. */
  get allItems(): readonly CipherSummary[] {
    return this.allCiphers;
  }

  get enabledScopes(): ReadonlySet<string> | null {
    return this.scope;
  }

  /** Show only these vault scopes (null: all). Bumps the version so open views reload. */
  setScope(enabled: ReadonlySet<string> | null): void {
    this.scope = enabled;
    this.applyScope();
    this.version++;
  }

  private applyScope(): void {
    this.ciphers = this.allCiphers.filter((item) => isCipherInScope(item, this.scope));
    this.trashList = this.allTrash.filter((item) => isCipherInScope(item, this.scope));
  }

  get folders(): readonly FolderSummary[] {
    return this.folderList;
  }

  get collections(): readonly CollectionSummary[] {
    return this.collectionList;
  }

  get organizations(): readonly OrganizationSummary[] {
    return this.organizationList;
  }

  get trash(): readonly TrashItem[] {
    return this.trashList;
  }

  get orgKeys(): ReadonlyMap<string, SymmetricKey> {
    return this.orgKeyMap;
  }

  /**
   * The encrypted cipher, for decrypting one item on demand. Items in hidden scopes aren't
   * returned, so nothing can open, fill, or change them by id.
   */
  raw(id: string): CipherResponse | null {
    const raw = this.rawCiphers.get(id);
    if (!raw || !isCipherInScope(raw, this.scope)) {
      return null;
    }
    return raw;
  }

  summary(id: string): CipherSummary | null {
    return this.ciphers.find((item) => item.id === id) ?? null;
  }

  setAccount(account: Account | null): void {
    this.account = account;
    if (!account) {
      this.lock();
      this.lastSync = null;
    }
  }

  unlock(userKey: SymmetricKey, vault: DecryptedVault): void {
    this.userKey = userKey;
    this.setVault(vault);
  }

  setVault(vault: DecryptedVault): void {
    this.version++;
    if (vault.orgKeys !== this.orgKeyMap) this.zeroOrgKeys();
    this.orgKeyMap = vault.orgKeys;
    this.rawCiphers = vault.raw;
    this.allCiphers = vault.items;
    this.folderList = vault.folders;
    this.collectionList = vault.collections;
    this.organizationList = vault.organizations;
    this.allTrash = vault.trash;
    this.applyScope();
  }

  markSynced(at: Date = new Date()): void {
    this.lastSync = at.toISOString();
    this.lastSyncError = null;
  }

  markSyncFailed(message: string): void {
    this.lastSyncError = message;
  }

  private zeroOrgKeys(): void {
    for (const key of this.orgKeyMap.values()) key.fill(0);
    this.orgKeyMap = new Map();
  }

  /** Drop every decrypted value. Called on manual lock, idle timeout, and browser close. */
  lock(): void {
    this.userKey?.fill(0);
    this.userKey = null;
    this.zeroOrgKeys();
    this.rawCiphers = new Map();
    this.allCiphers = [];
    this.ciphers = [];
    this.allTrash = [];
    this.folderList = [];
    this.collectionList = [];
    this.organizationList = [];
    this.trashList = [];
    this.lastSyncError = null;
  }

  get isUnlocked(): boolean {
    return this.state === 'unlocked';
  }
}
