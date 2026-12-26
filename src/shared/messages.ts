/**
 * Typed message protocol between the popup / content scripts and the background worker.
 *
 * The background worker owns auth, sync, and the decrypted vault. Everything else asks it for
 * what it needs through these messages, so decrypted data only crosses the boundary on demand,
 * for the one item the user acted on.
 */
import type { FullViewTarget } from './full-view';
import type { LoginChallenge, TwoFactorProvider } from '../api/types';
import type { TwoFactorDetails } from '../api/client';
import type { StoredGeneratorOptions } from '../storage/generator';
import type { Settings } from '../storage/settings';
import type { TotpCode } from '../vault/totp';
import type {
  AttachmentSummary,
  CipherDetail,
  CipherType,
  EditableItem,
  FolderSummary,
  IdentityFieldName,
  ItemOwner,
  ItemDraft,
  PasswordHistoryEntry,
  SaveTarget,
  ScopeView,
  SearchHit,
  ListSort,
  SshKeyAlgorithm,
  SshKeyDraft,
  TrashItem,
} from '../vault/types';
import type { ErrorCode } from './errors';
import type {
  AssertionJson,
  AttestationJson,
  PasskeyCreateRequest,
  PasskeyGetRequest,
} from './webauthn';

export type LockState = 'logged-out' | 'locked' | 'unlocked';

export interface VaultStatus {
  state: LockState;
  serverUrl: string | null;
  email: string | null;
  lastSync: string | null;
  /** Number of items in the unlocked vault; 0 while locked. */
  itemCount: number;
  /** Why the last background sync failed, if it did. Cleared by the next good sync. */
  syncError: string | null;
  /** Changes whenever the vault's contents change (a sync or a save), so views reload. */
  version: number;
  pin: PinStatus;
  /** Biometric unlock (Touch ID, Windows Hello) is set up for this account. */
  biometric: boolean;
  /**
   * Biometric unlock works right now. False in gate mode (stores without PRF) until the vault
   * has been unlocked another way since the browser started.
   */
  biometricReady: boolean;
  /** Connected to the server's notifications hub, so changes elsewhere arrive right away. */
  liveSync: boolean;
}

/** PIN unlock, as the popup needs to know it. Never holds the PIN or anything derived from it. */
export interface PinStatus {
  /** A PIN is set up for this account. */
  set: boolean;
  /** The PIN can unlock the vault right now (not after a restart or too many wrong PINs). */
  unlock: boolean;
  /** PIN unlock survives a browser restart. */
  afterRestart: boolean;
  /** The PIN is accepted, right now, for items that ask for the master password. */
  reprompt: boolean;
  /** The user turned on the PIN for those items (it may be paused by wrong PINs). */
  repromptSetting: boolean;
}

export const NO_PIN: PinStatus = {
  set: false,
  unlock: false,
  afterRestart: false,
  reprompt: false,
  repromptSetting: false,
};

/** Options for a new PIN, or changes to the current one. */
export interface PinOptions {
  afterRestart: boolean;
  reprompt: boolean;
}

/** A login waiting for its second step, as the popup shows it. No secrets. */
export interface PendingLoginView {
  step: 'two-factor' | 'new-device' | 'device-approval';
  serverUrl: string;
  email: string;
  details: TwoFactorDetails | null;
  /** Log in with device: the phrase both devices show. */
  fingerprint: string | null;
  /** The method a tab is (or was) running, to show it again. */
  flowProvider: TwoFactorProvider | null;
  /** Why the last try from a tab failed. */
  error: string | null;
}

export interface LoginRequest {
  serverUrl: string;
  email: string;
  masterPassword: string;
  challenge?: LoginChallenge;
}

/**
 * Secrets of items with "master password re-prompt" need the password again, once per popup
 * session: `session` is the popup's id, which the worker remembers after a correct password.
 */
/** Name prefix of the port an open popup keeps to the worker; the rest is its session id. */
export const POPUP_PORT_PREFIX = 'vibepass-popup:';
/** The same for a full-view tab (issue #15), whose grants end after a few minutes. */
export const FULL_VIEW_PORT_PREFIX = 'vibepass-full:';

/** The master password again, for a change that needs it. A PIN is never enough here. */
export interface MasterPassword {
  masterPassword?: string;
}

export interface RepromptFields {
  masterPassword?: string;
  /** The PIN instead of the master password, when the user turned that on. */
  pin?: string;
  session?: string;
}

/** An item's attachments after one was added or deleted. */
export interface AttachmentChange {
  attachments: AttachmentSummary[];
  /**
   * The revision for an open editor to save against. It moves on only when nothing but the
   * attachments changed since the editor's copy, so another device's edit is still a conflict.
   */
  revisionDate: string | null;
}

/** A bulk action on many items (issue #15). Trash moves items to the trash, as one would. */
export type BulkRequest =
  | { action: 'trash' | 'favorite' | 'unfavorite'; ids: string[] }
  | { action: 'move'; ids: string[]; folderId: string | null };

/** Which items a bulk action changed, and why the others failed (never secrets). */
export interface BulkResult {
  done: string[];
  failed: { id: string; error: string }[];
}

export interface FillResult {
  /** Which fields were filled: 'username', 'password', 'totp', or card and identity keys. */
  filled: string[];
  /** The one-time password was copied because the page had no field for it. */
  copiedTotp: boolean;
  /** A "Sign in with" login: the provider whose button was clicked instead of filling. */
  provider?: string;
}

/** One row of the inline menu. Names and usernames only, never secrets. */
export interface InlineMenuItem {
  id: string;
  name: string;
  username: string | null;
  /** Needs the master password, so it fills from the popup instead. */
  reprompt: boolean;
  /** Filled in this tab a moment ago: the next step of a multi-step login. */
  recent: boolean;
  /** A card or identity row; logins leave it out. */
  type?: 'card' | 'identity';
}

/** What the inline menu on a page's login fields should show. */
/** Which kinds of form the inline menu offers suggestions on. Left out, all of them. */
export interface InlineMenuOffer {
  /** Logins on login forms, and generated passwords on sign-up forms. */
  logins: boolean;
  cards: boolean;
  identities: boolean;
}

export type InlineMenuState =
  | { state: 'off' }
  | { state: 'locked'; offer?: InlineMenuOffer }
  | {
      state: 'unlocked';
      offer?: InlineMenuOffer;
      items: InlineMenuItem[];
      /** Offer a generated password on new-password fields. */
      canGenerate?: boolean;
      /** Cards and identities, for payment and address forms (any site: they have no URLs). */
      cards?: InlineMenuItem[];
      identities?: InlineMenuItem[];
      /** Offer to save submitted logins (editing and saving are turned on). */
      offerToSave?: boolean;
    };

/** Saving from the editor. See VaultService.saveItem for the conflict rules. */
export interface SaveItemRequest {
  /** null creates a new item. */
  id: string | null;
  draft: ItemDraft;
  /** The revision the editor started from. */
  revisionDate?: string;
  /** Save over a newer copy from another device. */
  overwrite?: boolean;
  /**
   * Where to save it. Left out, a new item goes to the user's own vault and an existing one stays
   * where it is. A personal item given an organization moves there (it can't move back).
   */
  owner?: ItemOwner;
}

/** A saved login a prompt can write to. */
export interface LoginTarget {
  id: string;
  name: string;
  username: string | null;
  /** The organization that owns it: its members will be able to read what is saved. */
  sharedWith?: string;
}

/**
 * What a page's submitted login means for the vault, shown as a banner on the page. Names and
 * usernames only: the password stays in the worker until the user answers.
 */
export type SavePrompt =
  | {
      kind: 'save';
      host: string;
      username: string | null;
      suggestedName: string;
      /** Where it will be saved, when that isn't the user's own vault. */
      destination?: string;
      /** Asked again: the place shown before can't be used, so `destination` is a new one. */
      moved?: true;
      /** A login for this site exists in a vault this browser profile hides (issue #13). */
      hiddenMatch?: boolean;
    }
  | {
      kind: 'update';
      host: string;
      username: string | null;
      /** Logins for the site this could update, the user's own first, then best first. */
      items: LoginTarget[];
    }
  | {
      /** The user came back from a "Sign in with" provider: remember how they signed in. */
      kind: 'provider';
      host: string;
      /** Provider slug, and its display name. */
      provider: string;
      providerName: string;
      suggestedName: string;
      /** Logins for the site it could be added to, the user's own first. Empty: a new login. */
      items: LoginTarget[];
      /** Where a new login goes, when that isn't the user's own vault. */
      destination?: string;
      /** Asked again: see the `save` prompt. */
      moved?: true;
      /** The user's logins for the provider's site, to link; the one just filled first. */
      accounts: { id: string; name: string; username: string | null }[];
    };

/** Credentials a page submitted, as the content script read them from the form. */
export interface SubmittedLogin {
  username: string | null;
  /** The current password (sign in), if the form had one. */
  password: string | null;
  /** A new password (sign up or change password), if the form had one. */
  newPassword: string | null;
}

export type SaveAnswer =
  | { action: 'save'; name: string }
  | { action: 'update'; id: string }
  /**
   * Save a "Sign in with" provider: onto login `id`, or a new login named `name` when `id` is
   * null, linked to provider login `linkedId` or any account.
   */
  | { action: 'save-provider'; id: string | null; name: string; linkedId: string | null }
  | { action: 'dismiss' }
  /** Don't offer again for this site (until the browser restarts). */
  | { action: 'never' };

/** A short confirmation, or a prompt to ask again with because the destination changed. */
export type SaveResult = { message: string } | { prompt: SavePrompt };

/** A passkey the user can sign in with. Names and usernames only; the key stays in the worker. */
export interface PasskeyChoice {
  cipherId: string;
  /** As stored in the vault. */
  credentialId: string;
  name: string;
  userName: string | null;
}

/** What to show when a site asks to sign in with a passkey. */
export type PasskeyGetOptions =
  /** Passkeys are off, or the page can't use them: let the browser handle it. */
  | { state: 'off' }
  | { state: 'locked' }
  | { state: 'ready'; rpId: string; passkeys: PasskeyChoice[] };

/** What to show when a site asks to make a new passkey. */
export type PasskeyCreateOptions =
  | { state: 'off' }
  | { state: 'locked' }
  /** The vault already has a passkey this site knows for the account. */
  | { state: 'excluded'; rpId: string; name: string }
  | {
      state: 'ready';
      rpId: string;
      /** Logins for the site without a passkey, which the new one can join; the user's own first. */
      logins: LoginTarget[];
      /** Where a new login goes, when that isn't the user's own vault. */
      destination?: string;
      /** The same place by id, to send back with the save. Null: nowhere to put a new login. */
      owner: ItemOwner | null;
    };

/** Map of message type -> { request payload, response payload }. */
export interface MessageMap {
  'vault:status': { request: undefined; response: VaultStatus };
  'vault:login': { request: LoginRequest; response: VaultStatus };
  /** The second step (a code) for the login waiting in the worker. */
  'vault:login-continue': { request: { challenge: LoginChallenge }; response: VaultStatus };
  /** A login waiting for its second step, so a reopened popup can carry on. */
  'vault:pending-login': { request: undefined; response: PendingLoginView | null };
  'vault:cancel-login': { request: undefined; response: undefined };
  'vault:send-login-email': { request: undefined; response: undefined };
  'vault:resend-device-code': { request: undefined; response: undefined };
  /** Open the server's security key page or Duo in a tab; the tab finishes the login. */
  'vault:two-factor-tab': {
    request: { provider: TwoFactorProvider; remember: boolean };
    response: undefined;
  };
  /** Whether this browser may log in with another device (it logged in to the account before). */
  'vault:known-device': { request: { serverUrl: string; email: string }; response: boolean };
  /** Log in with device: ask another device to approve; answers with the fingerprint phrase. */
  'vault:device-login': { request: { serverUrl: string; email: string }; response: string };
  /** Whether the other device approved yet: the new status, or null while waiting. */
  'vault:device-login-check': { request: undefined; response: VaultStatus | null };
  /** From the content script on the server's WebAuthn connector page. */
  'two-factor:webauthn-result': {
    request: { token: string; remember: boolean };
    response: undefined;
  };
  'vault:unlock': { request: { masterPassword: string }; response: VaultStatus };
  'vault:unlock-pin': { request: { pin: string }; response: VaultStatus };
  /**
   * Changes that weaken what the master password protects need it again, because re-prompt guards
   * against someone at an unlocked browser. Without it the worker answers `reprompt-required`.
   */
  'pin:set': { request: { pin: string } & PinOptions & MasterPassword; response: VaultStatus };
  'pin:options': { request: Partial<PinOptions> & MasterPassword; response: VaultStatus };
  'pin:remove': { request: undefined; response: VaultStatus };
  /** Opens a window for Touch ID or Windows Hello; answers once it is done or cancelled. */
  'biometric:enroll': { request: MasterPassword; response: VaultStatus };
  'biometric:unlock': { request: undefined; response: VaultStatus };
  'biometric:remove': { request: undefined; response: VaultStatus };
  'vault:logout': { request: undefined; response: VaultStatus };
  'vault:lock': { request: undefined; response: VaultStatus };
  'vault:sync': { request: undefined; response: VaultStatus };
  'vault:search': {
    /**
     * `formTypes`: the page has a card or address form, so those items come first. `type` shows
     * only items of that type; `favorites`, `folderId` (`null` for no folder), and `scope`
     * (`personal` or `org:<id>`) narrow it further. `sort` orders the list (suggestions for the
     * page stay first).
     */
    request: {
      query: string;
      url?: string;
      formTypes?: CipherType[];
      type?: CipherType;
      favorites?: boolean;
      folderId?: string | null;
      scope?: string;
      sort?: ListSort;
    };
    response: SearchHit[];
  };
  'vault:item': { request: { id: string } & RepromptFields; response: CipherDetail };
  'vault:reveal': { request: { id: string; fieldId: string } & RepromptFields; response: string };
  'vault:totp': { request: { id: string } & RepromptFields; response: TotpCode };
  /** Delete a file from an item. Adding and downloading use a port (attachment-port.ts). */
  'vault:delete-attachment': {
    request: { id: string; attachmentId: string; revisionDate?: string } & RepromptFields;
    response: AttachmentChange;
  };
  'vault:edit': { request: { id: string } & RepromptFields; response: EditableItem };
  'vault:save': { request: SaveItemRequest; response: { id: string } };
  'vault:organize': {
    request: { id: string; favorite?: boolean; folderId?: string | null };
    response: undefined;
  };
  /**
   * Change which collections an organization item is in. `visible` is false when that left it
   * only in collections the user can't see, so it is gone from their vault.
   */
  'vault:set-collections': {
    request: { id: string; collectionIds: string[] };
    response: { visible: boolean };
  };
  'vault:trash-item': { request: { id: string }; response: undefined };
  /** Trash, favorite, or move many items at once, from the full view (issue #15). */
  'vault:bulk': { request: BulkRequest; response: BulkResult };
  'vault:restore': { request: { id: string }; response: undefined };
  'vault:delete-forever': { request: { id: string }; response: undefined };
  'vault:trash': { request: undefined; response: TrashItem[] };
  'vault:folders': { request: undefined; response: FolderSummary[] };
  /**
   * Where the editor can save new items: the user's own vault when it is shown, the shown
   * organizations they can add to (with collections), and the default (issue #13).
   */
  'vault:save-targets': {
    request: undefined;
    response: { personal: boolean; targets: SaveTarget[]; preferred: ItemOwner | null };
  };
  /** Which vaults this browser profile shows and fills from (issue #13). */
  'vault:scopes': { request: undefined; response: ScopeView };
  'vault:set-scopes': { request: { enabled: string[] }; response: ScopeView };
  'vault:dismiss-new-scopes': { request: undefined; response: undefined };
  'folder:create': { request: { name: string }; response: FolderSummary };
  'folder:rename': { request: { id: string; name: string }; response: undefined };
  'folder:delete': { request: { id: string }; response: undefined };
  'generator:options': { request: undefined; response: StoredGeneratorOptions };
  'generator:generate': {
    request: { options?: StoredGeneratorOptions };
    response: { password: string };
  };
  'generator:history': { request: undefined; response: PasswordHistoryEntry[] };
  'generator:clear-history': { request: undefined; response: undefined };
  /** New SSH key pairs. Only the public half comes back; the private key waits in the worker. */
  'ssh:generate': { request: { algorithm: SshKeyAlgorithm }; response: SshKeyDraft };
  'ssh:import': { request: { privateKey: string; passphrase?: string }; response: SshKeyDraft };
  'autofill:fill': {
    request: {
      tabId: number;
      id: string;
      confirmedOrigin?: string;
      /** Frames from other sites the user agreed may get this card or identity. */
      confirmedFrames?: string[];
      /** Sign in with this provider (a "Sign in with" login) instead of filling. */
      provider?: string;
    } & RepromptFields;
    response: FillResult;
  };
  'autofill:page-ready': { request: { url: string; loginForms: number }; response: undefined };
  /**
   * A frame (not the top one) has form fields, so the worker includes it when it inspects and
   * fills the tab. Its origin comes from the sender, not the message.
   */
  'autofill:frame-ready': { request: undefined; response: undefined };
  /** Which kinds of fields the tab's page has, so the popup can suggest cards and identities. */
  'autofill:inspect': { request: { tabId: number }; response: PageInfo['fields'] };
  'autofill:menu': { request: undefined; response: InlineMenuState };
  'autofill:menu-fill': { request: { id: string }; response: FillResult };
  'autofill:open-popup': { request: undefined; response: undefined };
  /** A login form was submitted on the page; answers with a banner to show, if any. */
  'autofill:submitted': { request: SubmittedLogin; response: SavePrompt | null };
  /** A banner the page should show after it loaded (the form submit navigated). */
  'autofill:pending-prompt': {
    request: undefined;
    /** `offer`: send submitted logins at all (unlocked, with editing and saving turned on). */
    response: { prompt: SavePrompt | null; offer: boolean };
  };
  /**
   * Sign in with a "Sign in with" login: on its site in this tab, or in a new tab on its site.
   */
  'autofill:sign-in': {
    request: { tabId?: number; id: string; provider?: string };
    response: { opened: boolean; provider: string };
  };
  /** The user clicked a "Sign in with" provider's button on a page (a trusted click). */
  'autofill:provider-click': { request: { provider: string }; response: undefined };
  'autofill:save-answer': { request: SaveAnswer; response: SaveResult };
  /** Suggest a strong password for a new-password field, following the site's rules. */
  'autofill:generate': { request: { rules: string | null }; response: { password: string } };
  /** Whether this page may use Vibepass's passkeys at all (for the page's capability checks). */
  'passkey:available': { request: undefined; response: { available: boolean } };
  'passkey:get-options': {
    request: { rpId: string | null; allowCredentials: string[] };
    response: PasskeyGetOptions;
  };
  /** Sign in with the passkey the user picked (a trusted click in Vibepass's prompt). */
  'passkey:get': {
    request: { request: PasskeyGetRequest; cipherId: string; credentialId: string };
    response: AssertionJson;
  };
  'passkey:create-options': {
    request: {
      rpId: string | null;
      algorithms: number[];
      excludeCredentials: string[];
      userName: string;
    };
    response: PasskeyCreateOptions;
  };
  /**
   * Make and save a passkey the user agreed to; `cipherId` null saves it as a new login in
   * `owner`, the place the prompt showed.
   */
  'passkey:create': {
    request: { request: PasskeyCreateRequest; cipherId: string | null; owner: ItemOwner | null };
    response: AttestationJson;
  };
  'clipboard:copied': { request: undefined; response: undefined };
  /** Open the full view in a tab (issue #15), optionally on an item or page. */
  'ui:open-full': { request: { target?: FullViewTarget }; response: undefined };
  'settings:get': { request: undefined; response: Settings };
  'settings:set': { request: Partial<Settings> & MasterPassword; response: Settings };
}

export type MessageType = keyof MessageMap;
export type RequestOf<T extends MessageType> = MessageMap[T]['request'];
export type ResponseOf<T extends MessageType> = MessageMap[T]['response'];

export interface Message<T extends MessageType = MessageType> {
  /** Marks our messages so we ignore anything else on the runtime channel. */
  source: 'vibepass';
  type: T;
  payload: RequestOf<T>;
}

/** Messages always resolve to an envelope so errors survive the structured-clone boundary. */
export type Envelope<T> =
  { ok: true; data: T } | { ok: false; error: string; code?: ErrorCode; details?: unknown };

const MESSAGE_TYPES: readonly MessageType[] = [
  'vault:status',
  'vault:login',
  'vault:login-continue',
  'vault:pending-login',
  'vault:cancel-login',
  'vault:send-login-email',
  'vault:resend-device-code',
  'vault:two-factor-tab',
  'vault:known-device',
  'vault:device-login',
  'vault:device-login-check',
  'two-factor:webauthn-result',
  'vault:unlock',
  'vault:unlock-pin',
  'pin:set',
  'pin:options',
  'pin:remove',
  'biometric:enroll',
  'biometric:unlock',
  'biometric:remove',
  'vault:logout',
  'vault:lock',
  'vault:sync',
  'vault:search',
  'vault:item',
  'vault:reveal',
  'vault:totp',
  'vault:delete-attachment',
  'vault:edit',
  'vault:save',
  'vault:organize',
  'vault:set-collections',
  'vault:trash-item',
  'vault:bulk',
  'vault:restore',
  'vault:delete-forever',
  'vault:trash',
  'vault:folders',
  'vault:save-targets',
  'vault:scopes',
  'vault:set-scopes',
  'vault:dismiss-new-scopes',
  'folder:create',
  'folder:rename',
  'folder:delete',
  'generator:options',
  'generator:generate',
  'generator:history',
  'generator:clear-history',
  'ssh:generate',
  'ssh:import',
  'autofill:fill',
  'autofill:page-ready',
  'autofill:frame-ready',
  'autofill:inspect',
  'autofill:menu',
  'autofill:menu-fill',
  'autofill:open-popup',
  'autofill:submitted',
  'autofill:pending-prompt',
  'autofill:provider-click',
  'autofill:sign-in',
  'autofill:save-answer',
  'autofill:generate',
  'passkey:available',
  'passkey:get-options',
  'passkey:get',
  'passkey:create-options',
  'passkey:create',
  'clipboard:copied',
  'ui:open-full',
  'settings:get',
  'settings:set',
];

/**
 * The only messages a content script may send. The inline menu ones are answered for the
 * sender's own tab and page only, and give names and usernames, never secrets.
 */
const CONTENT_SCRIPT_ALLOWED: ReadonlySet<MessageType> = new Set<MessageType>([
  'autofill:page-ready',
  'autofill:frame-ready',
  'autofill:menu',
  'autofill:menu-fill',
  'autofill:open-popup',
  'autofill:submitted',
  'autofill:pending-prompt',
  'autofill:provider-click',
  'autofill:save-answer',
  'autofill:generate',
  'passkey:available',
  'passkey:get-options',
  'passkey:get',
  'passkey:create-options',
  'passkey:create',
  'two-factor:webauthn-result',
]);

/** Messages only the popup (an extension page) may send; content scripts are refused. */
export const EXTENSION_PAGE_ONLY: ReadonlySet<MessageType> = new Set(
  MESSAGE_TYPES.filter((type) => !CONTENT_SCRIPT_ALLOWED.has(type)),
);

export function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Message>;
  return (
    candidate.source === 'vibepass' &&
    typeof candidate.type === 'string' &&
    MESSAGE_TYPES.includes(candidate.type)
  );
}

export function createMessage<T extends MessageType>(type: T, payload: RequestOf<T>): Message<T> {
  return { source: 'vibepass', type, payload };
}

/** Broadcast from the worker to open extension pages when the vault status changes. */
export interface StatusEvent {
  source: 'vibepass';
  type: 'event:status';
  payload: VaultStatus;
}

export function isStatusEvent(value: unknown): value is StatusEvent {
  const candidate = value as Partial<StatusEvent> | null;
  return candidate?.source === 'vibepass' && candidate.type === 'event:status';
}

/** A card's values for one fill. Lives for that fill only. */
export interface CardFill {
  cardholderName: string | null;
  brand: string | null;
  number: string | null;
  /** "1" to "12". */
  expMonth: string | null;
  expYear: string | null;
  code: string | null;
}

/** An identity's values for one fill. */
export type IdentityFill = Partial<Record<IdentityFieldName, string | null>>;

/**
 * Worker -> content script, sent with tabs.sendMessage to one frame: the top frame, or a frame
 * that registered with `autofill:frame-ready`.
 */
export type ContentRequest =
  | { source: 'vibepass'; type: 'content:inspect' }
  | {
      source: 'vibepass';
      type: 'content:fill-form';
      /** The origin the worker checked; the content script refuses others. */
      origin: string;
      card: CardFill | null;
      identity: IdentityFill | null;
      /** Part of a card form split over frames: fill fields the page tags as card fields. */
      split?: boolean;
    }
  | {
      source: 'vibepass';
      type: 'content:fill';
      /** The origin the worker matched the item against; the content script refuses others. */
      origin: string;
      username: string | null;
      password: string | null;
      totp: string | null;
      /**
       * Autofill on page load: fill only if every login field is still empty, and leave focus
       * where it was.
       */
      onlyEmpty?: boolean;
      /** Submit the form after filling: a "Sign in with" chain, with auto-submit turned on. */
      submit?: boolean;
    }
  | {
      source: 'vibepass';
      type: 'content:click-provider';
      /** The origin the worker matched the item against; the content script refuses others. */
      origin: string;
      /** Providers in the item's order; the first one the page has a button for is clicked. */
      providers: string[];
      /** Keep looking this many milliseconds while the page renders (a page Vibepass opened). */
      wait?: number;
    };

export interface PageInfo {
  url: string;
  /** Login fields found on the page, and whether it has a card or address form. */
  fields: { username: boolean; password: boolean; totp: boolean; card: boolean; identity: boolean };
  /**
   * A form field in this document has focus (focus stays put when the popup opens), so this is
   * the frame the user was typing in. False when focus is inside a child frame.
   */
  focused?: boolean;
  /** Card fields the page tags with autocomplete, when its card form may be split over frames. */
  cardKeys?: CardFieldKey[];
}

/** Card fields a frame can hold. */
export type CardFieldKey =
  'cardholderName' | 'number' | 'exp' | 'expMonth' | 'expYear' | 'code' | 'brand';

/** What a frame other than the top one reports when the worker inspects the tab. */
export interface FrameInfo extends PageInfo {
  focused: boolean;
  /** The frame is big enough to see and, where the browser can tell, not hidden or covered. */
  visible: boolean;
  /** Card fields in this frame. Each frame gets only the values for its own fields. */
  cardKeys: CardFieldKey[];
  /** Address fields in this frame, as the form detector names them ("fullName", "city"). */
  identityKeys: string[];
}

export function isContentRequest(value: unknown): value is ContentRequest {
  const candidate = value as Partial<ContentRequest> | null;
  return (
    candidate?.source === 'vibepass' &&
    (candidate.type === 'content:inspect' ||
      candidate.type === 'content:fill' ||
      candidate.type === 'content:fill-form' ||
      candidate.type === 'content:click-provider')
  );
}

/** Worker -> offscreen document (Chrome), to write the clipboard without a visible page. */
export interface OffscreenRequest {
  source: 'vibepass';
  type: 'offscreen:write-clipboard';
  text: string;
}

export function isOffscreenRequest(value: unknown): value is OffscreenRequest {
  const candidate = value as Partial<OffscreenRequest> | null;
  return candidate?.source === 'vibepass' && candidate.type === 'offscreen:write-clipboard';
}
