# Vibepass threat model

What Vibepass defends against, what it assumes, and what it does not. This is a working
document: update it when a boundary, permission, or data path changes, and record the reasoning
for significant decisions as an ADR in `docs/adr/`.

Vibepass is a browser extension (Manifest V3) that gives a 1Password-style experience on top of
a self-hosted Bitwarden or Vaultwarden server. The crypto is Bitwarden's SDK; the attack surface
is everything around it: the page, the worker, the storage, the network, and the package.

## Assets

Ordered by what losing them costs the user:

1. **Unlocked secrets**: decrypted vault contents in worker memory, the unlocked user key in
   `storage.session`, PIN- and biometric-wrapped keys, the refresh token.
2. **Credentials at the moment of use**: passwords, TOTP codes, card numbers, identity data
   handed to a page, frame, or clipboard.
3. **The vault at rest on disk**: the encrypted cache in IndexedDB and `storage.local`
   (settings, account info, encrypted vault, encrypted refresh token).
4. **The unlocked session's continuity**: pending two-step login state, device verification
   answers, the save banner's submitted password.
5. **Integrity of what ships**: the built extension, its dependency tree, and the SDK pin.

## Trust boundaries

Each boundary below is a place Vibepass decides who may cross it and how. The mitigation column
points at the code that enforces it.

### 1. Web page → worker

The page, its scripts, and its frames are untrusted. A page can send messages, focus fields,
observe fills, and race the extension.

- **The router only accepts messages from Vibepass itself** (`sender.id !== extensionId` is
  rejected, `src/background/router.ts`). Content scripts may send only the small set in
  `CONTENT_SCRIPT_ALLOWED` (`src/shared/messages.ts`); everything else is
  `EXTENSION_PAGE_ONLY`. A compromised page cannot ask for vault data.
- **The worker takes the tab and frame from the browser, not the message**
  (`Runtime.MessageSender`). The inline menu's list and passkey requests use the sender's URL too.
- **Fills use the URL the content script reports**: before a fill, the worker asks the page's
  content script what is there (`content:inspect`) and matches items against the URL in that
  reply, not the sender's. Page scripts can't forge the reply, but an attacker who has taken over
  the page's renderer process can, and could name another site. See Known gaps.
- **Inline menu, save banner, and passkey prompt choices require trusted input in plain view**
  (`src/content/prompt-guard.ts`): a real click or key counts only when the page hasn't changed,
  moved, or covered the prompt and it has been in place for half a second. Firefox can't report
  a cover that lets clicks through, so that one trick still works there. The worker re-checks the
  sender's tab and frame before filling.
- **A compromised page can still see what the user chose to fill.** That is the design: the page
  receives the credential. Vibepass limits _which_ items can be filled without asking
  (see boundary 2) but cannot un-ring that bell.

### 2. Credential → destination (autofill)

Filling a secret into the wrong site is the worst everyday failure mode.

- **Fill only on a user gesture, only for items saved for that site** — URI matching (tldts),
  mode, port, and transport checks at fill time (`src/background/autofill.ts`). An https item on
  an http page, or a mismatch, asks first.
- **Frames ([ADR 0004](adr/0004-frame-autofill.md))**: a login fills only where the frame's own
  origin matches the item; cards and addresses only into visible https frames from the page's own
  site or a known payment provider (`src/background/payment-frames.ts`); each frame gets only the
  values for its own fields, so a card frame never sees the security code.
- **Card and address fills skip fields the page hides**: see-through, clipped away, tiny, or
  outside the page (`isConcealed` in `src/content/detect.ts`), so a form can't collect more than
  it shows. A field under a cover, or painted like its background, still counts as visible.
- **Sandboxed pages and frames are never filled** (an opaque origin, from `<iframe sandbox>` or a
  CSP `sandbox` header): they carry the site's URL, but the site isolated them on purpose. The
  content script doesn't start there (`main` in `src/content/index.ts`).
- **"Sign in with" chains ([ADR 0007](adr/0007-sign-in-with-providers.md))**: may fill the linked
  provider login without a new gesture, but only in that tab, on the provider's https domains,
  within 5 minutes, once per page, three pages per chain, never a re-prompt item. Auto-submit is
  off by default.
- **Re-prompt items** need the master password again, granted once per open popup, held in worker
  memory for that popup's port only and dropped on close or lock (`src/background/reprompt.ts`);
  in a full-view tab the grant also expires after 5 minutes.
- **Page-load autofill** (`autofillOnPageLoad`, off by default): top page only, secure pages
  only, empty fields only, never a re-prompt item, a frame, or a one-time code.
- **WebAuthn** checks the relying party ID against the origin from the message sender
  (`src/background/passkeys.ts`). Passkey prompts only pick or save on trusted clicks or keys;
  the page script holds no secrets and only relays.

### 3. Locked profile → disk

Nothing readable about the vault may persist while locked.

- **No vault secrets in plaintext on disk**: decrypted items and unwrapped keys live only in
  worker memory and `storage.session`. The refresh token and equivalent domains are encrypted with
  the user key. Locking clears the unlocked session; logout removes the cached vault.
- **Account metadata is readable on disk**: the IndexedDB cache keeps the server's sync response,
  where item contents are encrypted but the profile (email, organization names) and item metadata
  (ids, types, dates) are not. `storage.local` holds settings, the server address, and the email.
- **PIN unlock ([ADR 0005](adr/0005-pin-and-biometric-unlock.md))**: the PIN is stored only
  encrypted with the user key; the PIN-wrapped key stays in `storage.session` unless the user
  opted into across-restart PIN unlock. Every attempt is counted _before_ the KDF runs; five wrong
  PINs delete the wrapped key until the master password is entered.
- **Settings that weaken the master password's protection need it again**: setting or changing a
  PIN, letting it do more, biometric unlock, and skipping passkey verification
  (`src/background/handlers.ts`). Someone at an unlocked browser can't set their own way in.
- **Two-step login ([ADR 0006](adr/0006-two-step-login-in-tabs.md))**: pending state lives in the
  worker and `storage.session` only — hash and stretched key, or device request keys, never the
  password — for at most 15 minutes. Security key and Duo answers count only from the tab the
  worker opened, on the server's own connector page.
- **Biometric unlock**: WebAuthn runs only in Vibepass's own extension window, never a page or
  the popup. The worker takes the PRF answer only in a one-shot message from that window's URL
  and never stores it (`src/background/biometric.ts`).
- **Logs**: `no-console` is an ESLint error in `src/`; `src/shared/log.ts` takes short static
  messages and never vault data, keys, or passwords. Error envelopes carry a `code` and
  `details` that must hold no secrets.

### 4. Vault server → network

The user chooses the server; Vibepass treats it as authenticated-by-HTTPS but not trustworthy of
contents.

- **HTTPS required for remote servers**; the server origin is requested at runtime via
  `optional_host_permissions`, not pre-granted.
- **A compromised or buggy server can lie**: change matching metadata, withhold updates, serve a
  malicious sync. The SDK's decrypt failures and revision checks surface this; the client cannot
  detect a server that consistently returns consistent lies.
- **Attachments** are downloaded with origin checks; encrypted uploads go from the offscreen
  document (`src/background/attachments.ts`, `upload.ts`).

### 5. Worker restarts and suspension

MV3 workers die; state that must survive lives in the right store.

- The unlocked user key, PIN gate, and pending logins are in `storage.session` (memory-grade,
  cleared when the browser closes). Locking clears the unlocked user key; PIN- and
  biometric-wrapped keys stay so those unlocks work. The vault cache in IndexedDB holds encrypted
  items and readable account metadata (boundary 3). Offline unlock works from the cached vault.

### 6. Updates and packaging

- Dependencies are pinned to exact versions with a lockfile; `npm ci` in CI. The Bitwarden SDK
  pin is exact and upgrades are deliberate: bump, run the official-client crypto vectors
  (`tests/fixtures/official-*.json`), run the live check, read the `PureCrypto` changes.
- The build is three Vite builds from one manifest generator (`scripts/manifest.mjs`); the
  unsigned-package workflow compares two independent builds' SHA-256 checksums. CSP is `'self'`
  plus `'wasm-unsafe-eval'` for the bundled SDK and nothing else.

### 7. Write path

Writes are the sharpest tool: a bug can destroy or expose vault data.

- Every write re-encrypts from the server's copy and keeps cipher fields Vibepass doesn't
  understand, so editing never drops data ([ADR 0002](adr/0002-write-path.md)).
- `tests/encrypt.test.ts` checks round trips against Bitwarden's own cipher code; never weaken it.
- All writes sit behind the off-by-default `allowEdits` setting, checked in the worker.
- **Saving from a page names shared destinations**: the save banner and passkey prompt say which
  logins belong to an organization and where a new one goes, and never default to a shared login
  while there is another choice. A member could plant a login for a site to collect what others
  save on it. The save carries the place that was shown, so a sync that changes the default can't
  redirect it; if that place is gone, the prompt asks again.
- **SSH keys**: the editor sees only the public key and fingerprint; a generated or imported
  private key waits in worker memory until saved or the vault locks (`src/background/ssh-keys.ts`).

## Threat agents and rough likelihood

| Agent                                  | Wants                                          | Vibepass's answer                                                                                                          |
| -------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Malicious or compromised web page      | Read the vault, force fills, phish with the UI | Router sender checks, gesture-only fills, origin and item matching, re-prompt for sensitive items                          |
| Malicious frame or embedder            | Card numbers from the wrong frame              | Frame origin rules, per-frame field values ([ADR 0004](adr/0004-frame-autofill.md))                                        |
| Disk or backup reader                  | Secrets at rest                                | Encrypted items, session-key-only unlock state, encrypted refresh token; account metadata is readable                      |
| Shoulder surfer / stolen locked laptop | The unlocked session                           | Auto-lock on idle and system lock, PIN attempt limits, clipboard clearing                                                  |
| Vault server compromise                | Corrupt or exfiltrate                          | Zero-knowledge ciphertext, HTTPS, decrypt-failure surfacing — cannot fully defend; the server is the user's trust decision |
| Supply chain                           | Backdoor the build                             | Pinned exact versions, lockfile, SDK upgrade ritual, reproducible unsigned packages, GPL-3.0 for reviewability             |
| Other extensions / browser APIs        | Inject into the worker                         | Sender id checks; Vibepass registers no externally reachable hosts                                                         |

## Out of scope

These are outside what the extension can defend, and users should know:

- **A compromised browser or operating system.** Memory isolation is the browser's job; anything
  that can read the worker's memory can read the vault.
- **Software reading the system clipboard** after Vibepass copies a secret (the clipboard timer
  limits the window, not the exposure).
- **A malicious browser update** or a store-signed build that differs from this repo's.
- **The user's server operator**, who sees access logs, timings, and ciphertext.
- **Social engineering at the fill moment**: a page the user trusts enough to fill can use the
  credential. Vibepass reduces the surface (asks on mismatch) but cannot judge intent.

## Known gaps

- Fills match items against the URL the content script reports, not the browser's sender URL
  (boundary 1). This matters only if the page's renderer process is compromised.
- Someone who can read extension storage (developer tools at an unlocked computer) can get around
  the lock while the browser runs. `storage.session` keeps the PIN-wrapped key, so the five-try
  limit doesn't stop guessing outside Vibepass, and in biometric gate mode it keeps the wrapped
  key together with the key that opens it. Biometric unlock with PRF doesn't have this gap.
- The vault cache keeps organization names and other profile fields in plaintext (boundary 3).
- A live check against self-hosted Bitwarden, and Firefox live parity for autofill, editing,
  passkeys, and live sync, are still open release gates.
- A third-party security assessment and assistive-technology testing remain release gates
  (see `docs/REVIEW.md`).
- The autofill site corpus is small; general heuristics in `src/content/fields.ts` and
  `detect.ts` carry the weight until it grows.

## Reporting

Private vulnerability reports go through the process in [SECURITY.md](../SECURITY.md).
