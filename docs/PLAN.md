# Vibepass build plan

How we get from the current scaffold to a public v1, phase by phase. This follows the roadmap in
the project spec (Spike, MVP, Write support, Beta, v1, Later) and adds the concrete milestones and
exit criteria for each phase, based on what is already in the repo.

Last updated: 2026-11-26 (basic passkeys pulled forward from Later).

## Pre-signing progress

- Search and autofill honor enabled equivalent-domain groups from sync, including offline.
  Passkeys retain their relying-party checks.
- The inline menu filters login names and usernames in its search box or as the user types a username. A polite
  live region announces results and keyboard selection. Manual screen-reader validation is pending.
- The detector uses Bitwarden's field heuristics and bundles Bitwarden's Map the Web forms map
  (32 sites on 2026-11-27) with our own patches in the same format
  ([ADR 0003](adr/0003-published-site-data.md)). Apple's password rules feed the generator and
  its shared-credential groups rank in quick find. The CI corpus has seven sanitized pages; the
  top-50 target still needs more real pages.
- Setup explains server access before the browser prompt and shows a dismissible shortcut and
  fill tour after login.
- CI has a pinned Vaultwarden compatibility job, a weekly latest-version run, and a workflow
  for reproducible unsigned packages. A Bitwarden Lite compatibility job (release tags,
  manual dispatch, weekly) covers the personal vault against the real server; license-free
  self-hosted Bitwarden has no organizations or premium features, so orgs, collections, and
  attachments stay Vaultwarden-covered. Privacy, threat model, permission justifications,
  server coverage, feedback, and disclosure materials are linked from the README.
- A temporary Firefox 153 add-on passed login, five-item sync, lock, unlock, and search against
  Vaultwarden 1.37.5. The repeatable smoke test runs in the compatibility workflow.
- Release gates still include self-hosted Bitwarden and Firefox live parity, daily-use trials,
  a third-party review, signed distribution, and beta feedback.

## Where we are

The scaffold (commit `c08dcb8`) gives us:

- Vite builds for Chrome and Firefox from one manifest generator (`scripts/manifest.mjs`), with
  minimal permissions, runtime-requested host access, and a CSP ready for Argon2 WASM.
- A background worker with a typed message router (`src/shared/messages.ts`,
  `src/background/router.ts`) that always answers with an `{ ok, data | error }` envelope.
- A Preact popup shell with setup, lock, and quick find screens.
- A content script that only counts password fields.
- Typed stubs for the API client, crypto (KDF, keys, EncString), session key store, IndexedDB
  vault cache, and a substring search placeholder.
- CI running typecheck, lint, format check, tests, and both builds.

Nothing talks to a real server yet, and no crypto is implemented.

## Guiding rules for every phase

- **Read-only until proven.** No code path writes to a vault until encrypt/decrypt round-trips
  match the official clients on recorded test vectors (Phase 2 gate).
- **Both servers, always.** Every server-facing feature is tested against current self-hosted
  Bitwarden and Vaultwarden before the phase exits.
- **Secrets stay in the worker.** Popup and content scripts get decrypted values only on demand,
  for the one item the user acted on. No plaintext in `storage.local`, IndexedDB, or logs.
- **Budgets are tests.** Search under 100 ms and unlock-to-fill under 3 s are measured in CI or a
  repeatable benchmark, not eyeballed.

## Phase overview

| Phase            | Goal                                            | Exit criteria (short)                                             |
| ---------------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| 0. Spike         | Unlock and read a real vault                    | Real vault unlocks and is searchable on Bitwarden and Vaultwarden |
| 1. MVP           | A read-only daily driver                        | Alan uses it daily for 2 weeks without falling back               |
| 2. Write support | Full login lifecycle                            | Save, update, edit, generate, and organize without another client |
| 3. Beta          | Quality, breadth, and security for other people | 20+ beta users, no critical security findings                     |
| 4. v1            | Ship it                                         | Listed on the Chrome Web Store and Firefox Add-ons                |
| Later            | Features driven by beta feedback                | Prioritized backlog                                               |

Two workstreams run across all phases and start early because they take the longest to pay off:
the **autofill page corpus** and the **server compatibility suite** (see the end of this doc).

---

## Phase 0: Spike

**Goal:** prove we can authenticate, sync, and decrypt a real vault from self-hosted Bitwarden and
Vaultwarden, and show it in a read-only popup.

> **Status (2026-11-25): done on Vaultwarden; self-hosted Bitwarden still to verify.**
>
> - SDK checked and adopted, repo licensed GPL-3.0 ([ADR 0001](adr/0001-crypto-sdk.md)).
> - Crypto, API client, login, offline unlock, session restore, encrypted cache, and a read-only
>   popup are in. Tests decrypt vaults written by the official web vault (PBKDF2 and Argon2id).
> - Live check: the built extension in a real Chromium MV3 service worker logged in to a local
>   Vaultwarden 1.37.5, synced, searched, locked, rejected a wrong password, unlocked, survived a
>   forced worker restart, and logged out. Login plus sync took about 0.8 s; unlock 0.3 to 0.8 s.
> - Not yet verified: self-hosted Bitwarden (its image could not be pulled in the build
>   environment), Firefox in a live browser, and two-step login (shows a clear error for now).
>   These carry into Phase 1, along with running the local-server check in CI.
> - Update: Alan confirmed the Firefox build against his production Vaultwarden, and two-step
>   login shipped in Phase 1.

### Decisions to make first

**Decided (2026-11-24): reuse Bitwarden's SDK for crypto.** The goal is a 1Password-like
experience on the Bitwarden core, so reusing proven code is preferred wherever it does not limit
the UX. The SDK sits behind `src/crypto/` (and, where it helps, parts of `src/api/`) as an
implementation detail; the UI, search, autofill engine, and message protocol stay ours.

1. **Confirm the SDK can be used.** Before writing code against it, check which Bitwarden SDK
   package fits (the internal client SDK vs. the public one), its license terms for a
   third-party client, and whether it builds for the browser as WASM. If the license or
   packaging rules it out, fall back to reimplementing crypto against test vectors. Record the
   outcome in `docs/adr/0001-crypto-sdk.md`.
2. **Fit it to MV3.** Confirm the WASM loads under our CSP (`'wasm-unsafe-eval'` only), in the
   Chrome service worker and Firefox background script, and measure bundle size and init time
   against the 3 s unlock-to-fill budget. If the SDK covers Argon2id, no separate Argon2 package
   is needed.
3. **Keep the UX unconstrained.** Use the SDK for key derivation, EncString encrypt/decrypt, and
   key management. Do not adopt its state or sync layers if they would dictate how the popup,
   search, or autofill behave.
4. **License** for the repo, chosen to be compatible with the SDK's terms.

### Milestones

1. **Test harness.** Docker Compose for local Bitwarden (self-hosted) and Vaultwarden, seeded
   with a test account and a known vault. Test vectors exported from the official clients under
   `tests/crypto/vectors/`.
2. **Crypto core** (`src/crypto/`): a thin wrapper over the SDK for PBKDF2-SHA256 and Argon2id
   master key derivation, key stretching, EncString decrypt, user key unwrapping, and
   organization key decrypt. Our own tests still check the wrapper against official-client
   vectors, so an SDK upgrade that changes behavior fails CI.
3. **API client** (`src/api/`): prelogin, token login (password grant), refresh, sync, and a
   clear error for 2FA challenges (full 2FA UI comes in Phase 1).
4. **Unlock flow** in the worker: setup screen saves server URL and email, requests host
   permission, logs in, syncs, decrypts summaries into `VaultState`, and stores the user key in
   `storage.session` so a worker restart does not re-lock.
5. **Encrypted cache:** the raw sync response in IndexedDB, so a locked extension can unlock
   offline with the master password.
6. **Read-only popup:** list and search decrypted names, usernames, and URIs.

### Exit criteria

- A real vault unlocks on both current self-hosted Bitwarden and Vaultwarden, with PBKDF2 and
  Argon2id accounts.
- Crypto tests pass against official-client vectors in CI.
- Item counts and decrypted names match the official web vault for the seeded test vault.
- Lock clears every decrypted value and the session key.

---

## Phase 1: MVP

**Goal:** a read-only extension good enough to replace the official one for daily logins.

> **Status (2026-11-25): built; daily-use trial next.**
>
> - All eight milestones are in, with 105 unit tests (search, matching, TOTP vectors, detection,
>   autofill, clipboard, auto-lock, two-step login, organizations, popup) and a live check
>   (`scripts/dev/live-check.mjs`, seeded by `scripts/dev/seed-vault.mjs`) that passed 22 of 22
>   against Vaultwarden 1.37.5 in Chromium: login and sync 0.86 s, unlock to filled form
>   0.33 s, authenticator two-step login with "remember this browser", attachments,
>   organization items, re-prompt, autofill, and clipboard clearing.
> - Search benchmark: 5,000 items index in about 80 ms; the slowest query takes about 16 ms.
> - Deferred, with reasons:
>   - ~~**Live updates via the notifications hub.**~~ Done 2026-12-01: the worker holds a
>     SignalR (MessagePack over WebSocket) connection while unlocked and syncs on each push,
>     about 0.3 s from a change on another device; 5-minute polling stays as the fallback.
>     `scripts/dev/live-sync-check.mjs` passes 7/7 on Vaultwarden 1.37.5, including a worker
>     restart. Not yet checked against self-hosted Bitwarden or live in Firefox.
>   - ~~**WebAuthn and Duo two-step login.**~~ Done 2026-12-01 with log in with device
>     ([ADR 0006](adr/0006-two-step-login-in-tabs.md)): security keys on the server's own
>     connector page, Duo's Universal Prompt, and approval from another device.
>   - **Equivalent domains** (google.com and youtube.com as one login) are not applied yet.
>   - **Corpus pass rate** (top 50 sites) needs the page corpus, which doesn't exist yet.
> - Still open from Phase 0: a live check against self-hosted Bitwarden, Firefox for the new
>   Phase 1 features, and running the live check in CI.

### Milestones

1. **Quick find.** Replace the substring placeholder with MiniSearch (fuzzy on name, username,
   URL, notes). Current-site matches first, ranked by registrable-domain match quality. Keyboard
   model: shortcut opens, arrows move, Enter fills, chords copy username, password, and TOTP.
   Benchmark under 100 ms on a 5,000-item vault.
2. **Item detail view.** Large title, favicon, labeled fields with copy and reveal, website links,
   notes, custom fields, and attachment download. Sensitive fields masked by default.
3. **TOTP.** Generate codes with a countdown; copy or fill on request.
4. **Autofill v1** for standard single-page logins: field detection heuristics in the content
   script, fill on user gesture only (popup Enter or keyboard shortcut), matching by registrable
   domain and port, refusing cross-origin iframes (since 2026-11-28, frames fill under the rules
   in [ADR 0004](adr/0004-frame-autofill.md)). Secrets go to the content script only at fill
   time.
5. **Auto-lock and clipboard.** Lock on idle (`chrome.idle` / alarms), browser close, and system
   lock. Clear the clipboard after the configured timeout.
6. **Sync.** Background sync on unlock and on an interval, with a manual refresh. Live updates
   via the notifications hub where available, falling back to polling. Visible state only on
   error.
7. **Login challenges.** UI for 2FA (authenticator, email, and others the servers support) and
   new-device verification.
8. **Organizations, read-only.** Decrypt and show organization items and collections.

### Exit criteria

- Alan uses Vibepass as the only extension for 2 weeks without falling back.
- Unlock to filled form under 3 seconds on a real login page.
- Autofill works on the top 50 sites in the corpus that use standard login forms.
- Auto-lock and clipboard clearing verified by tests.

---

## Phase 2: Write support

**Goal:** manage the full login lifecycle without opening another client.

> **Status (2026-11-25): built, behind the off-by-default "Let Vibepass edit my vault" setting.**
>
> - All six milestones are in. Decisions are in [ADR 0002](adr/0002-write-path.md).
> - **Gate:** `tests/encrypt.test.ts` checks round trips with Bitwarden's own cipher code (the
>   SDK's `CiphersClient`, used by the official clients) in both directions, for every field
>   type, on PBKDF2 and Argon2id accounts, and that edits keep fields Vibepass doesn't edit
>   (unknown fields, card details, attachments, passkeys). It runs in CI with the other 170+
>   tests.
> - **Live:** `scripts/dev/write-check.mjs` passed 18 of 18 against Vaultwarden 1.37.5 in
>   Chromium, reading every write back with Bitwarden's cipher code from a separate login:
>   create (popup), edit with password history, edit keeping attachments, custom fields, and
>   TOTP, an organization item, a server-side conflict and overwrite, folders, trash and
>   restore, a sign-up page with the generated password and the save banner, and the update
>   banner. The Phase 1 live check (19 of 19) and inline menu check (15 of 15) still pass.
> - Not yet: self-hosted Bitwarden live (its image can't be pulled in the build environment),
>   Firefox live testing, and running the live checks in CI.
> - **Organization writes (2026-12-01):** new items can be saved to an organization's
>   collections (`POST /ciphers/create`), personal items moved in (`PUT /ciphers/{id}/share`),
>   and an organization item's collections changed (`collections_v2`, falling back to the
>   original route). A moved item keeps its own key, rewrapped with the organization key, as
>   the official clients do; an older item without one gets a new key and every EncString on it
>   is re-encrypted (`rehomeCipher` in `src/vault/encrypt.ts`). Round trips with
>   `CiphersClient` and the organization key in `tests/encrypt.test.ts`;
>   `org-write-check.mjs` passed 8 of 8 on Vaultwarden 1.37.5, including moving the seeded
>   keyless login with its attachment.
> - **Self-hosted Bitwarden (2026-12-23):** `write-check.mjs` run against Bitwarden Lite 2026.11.3
>   on SQLite, without attachments and organizations (they need a license). It found and fixed
>   items being read-only there, repeated websites, and an unrecognized conflict message. Moving
>   or favoriting an item from its view fails there with a server error of Bitwarden's own
>   (`UpdatePartialAsync` without SQL Server).
> - **SSH keys (2026-12-23, issue #3):** generated (Ed25519, RSA 3072 and 4096) or imported
>   (OpenSSH and PKCS#8, with or without a passphrase) in the editor; the private key stays in
>   the worker until revealed or copied. Round trips with `CiphersClient` in both directions, and
>   `write-check.mjs` creates, replaces, and syncs one on Vaultwarden 1.37.5. The reported client
>   version is now 2025.8.0, because servers hide SSH keys from older clients. Older PEM
>   ("BEGIN RSA PRIVATE KEY") files need converting first: the SDK can't read them.
> - **Collections from the item view (2026-12-23, issue #5):** a dialog under the item's fields
>   changes its collections with `collections_v2` alone, with no re-encryption. Permissions
>   follow Bitwarden's: "Edit items" and "Manage collection" can add and remove, "Edit items,
>   hidden passwords" can only add. An item left only in collections the user can't see drops
>   out of the view. Read-only collections the item is in are kept but left out of the request,
>   because Vaultwarden refuses a change that names them. `write-check.mjs` passed 26 of 26 on Vaultwarden 1.37.5.
> - **Cards and identities (2026-11-26):** created and edited in the popup (the + menu offers
>   login, note, card, identity). Round trips with Bitwarden's `CiphersClient` in
>   `tests/encrypt.test.ts`, both directions, keeping unknown card fields. Master password
>   re-prompt is now asked once per open popup (`src/background/reprompt.ts`).
>   `write-check.mjs` passed 23 of 23 against Vaultwarden 1.37.5 with the new card, identity,
>   and re-prompt steps. Form fill for cards and identities followed on 2026-11-28 (below).
> - The editing setting stays off by default until Alan's 2-week lifecycle trial.

### Gate before any write

Encrypt round-trips (encrypt in Vibepass, decrypt in the official clients, and the reverse) pass
for every field type on both servers, using throwaway test vaults. Writes ship behind a setting
until this gate is green in CI.

### Milestones

1. **Encrypt path.** EncString encrypt, cipher serialization that preserves fields we do not
   understand yet (so editing never drops data), and the cipher create/update/delete endpoints.
2. **Save and update banner.** Detect form submit, offer a non-modal "Save" or "Update password"
   banner, let the user pick the item and edit the name before saving.
3. **Edit mode** in the item view: explicit edit, validation, conflict handling when the server
   copy changed since sync (revision date check).
4. **Generator.** Password and passphrase options, remembering last-used settings, available
   inline on password fields and in the popup. Generated passwords are kept in history until
   saved, so a failed save never loses one.
5. **Folders.** Create, rename, move items, delete.
6. **Soft delete and restore** using the server's trash.

### Exit criteria

- Create, save from a form, update a password, edit, move to a folder, and delete all work on
  both servers, and the official web vault shows the same result.
- No data loss on fields Vibepass does not edit (verified by round-trip tests).
- Alan completes the full lifecycle for 2 weeks without another client.

---

## Phase 3: Beta

**Goal:** make it good and safe enough for other people.

> **Pulled forward (2026-11-25): basic versions of milestones 1 and 2**, ahead of Phase 2, so the
> Phase 1 daily-use trial has an inline menu. Deliberately minimal; read-only like the rest.
>
> - **Inline menu (basic):** matching logins under the focused username, password, or one-time
>   code field, in a closed shadow root in the top layer (`src/content/menu.ts`). Arrow keys,
>   Enter, Escape, click; only trusted input picks. It follows scrolled and transformed fields,
>   turns off the browser's form-history dropdown on that field while open (restored on blur),
>   shows one "Unlock Vibepass" row when locked, and has an on/off setting. Picks go through the
>   same match and https checks as any fill; re-prompt items open the popup.
>   Checked by `scripts/dev/inline-menu-check.mjs` (15 of 15 in Chromium against Vaultwarden).
> - **Multi-step and split logins (basic):** a username-only step fills when the field clearly
>   asks for a username; the password step offers the login just filled in that tab first (for
>   5 minutes), and the fill shortcut prefers it too. Split logins take a clearly labelled
>   username from another form.
> - **Sign-up and password-change forms (with Phase 2):** new-password fields offer "Use a
>   strong password" in the inline menu (following `passwordrules`), filling the confirm field
>   too; after a submit, the save banner offers to save the login or update the saved password
>   (a password-change form finds the login by its old password).
> - **Not yet:** screen reader announcements for the menu, search inside
>   the menu, cross-origin iframes, and Firefox testing of the menu.

### Milestones

1. **Inline menu.** A suggestion menu anchored to login fields, rendered in a closed shadow DOM,
   keyboard accessible, positioned correctly in scrolled and transformed layouts.
2. **More form types.** Multi-step logins (username then password), split logins, signup forms
   (with generator), and password-change forms (with update banner).
3. **Per-site overrides** for sites the heuristics get wrong, shipped as data, not code.
   Started: Bitwarden's Map the Web forms map plus `src/content/site-rules.json` patches in its
   format, refreshed with `scripts/dev/update-site-data.mjs` (ADR 0003).
4. **Firefox parity.** The build exists today; this milestone covers full feature and test
   parity, including Firefox-specific shadow DOM, idle, and session storage behavior.
5. **Permissions review.** Revisit the always-on content script on all sites against the minimal
   permission goal, and document why each permission is needed for store review.
6. **Security review.** Threat model doc, dependency audit and pinning, reproducible builds, then
   a third-party review. Fix all critical and high findings.
7. **Beta program.** Signed beta builds, a feedback channel, and opt-in crash reports with no
   vault data (still no telemetry by default).

### Exit criteria

- Closed beta with 20+ users across both servers and both browsers.
- Third-party security review complete with no open critical findings.
- Autofill succeeds on 90% or more of the corpus, including multi-step and signup forms.

---

## Phase 4: v1

**Goal:** public release on the Chrome Web Store and Firefox Add-ons.

### Milestones

1. **Onboarding.** First-run flow: server URL, permission request explained in plain words,
   login, and a short tour of the shortcut and inline menu.
2. **Docs.** User guide, supported server versions, privacy policy, and security disclosure
   policy.
3. **Store packaging.** Listings, screenshots, permission justifications, and a release pipeline
   that builds, signs, and uploads from a tagged commit.
4. **Support process.** Issue templates, a compatibility matrix that the compatibility suite
   keeps current, and a policy for supported server versions.

### Exit criteria

- Public listing live on both stores.
- Release builds are reproducible from a tag.
- Supported server versions are documented and tested in CI.

---

## Later

Prioritized from beta feedback. Candidates from the spec:

- Passkeys (FIDO2 credentials), feature-detected by server version. **Basic support pulled
  forward (2026-11-26):**
  - **Sign in** with passkeys in the vault, in Bitwarden's storage format, so passkeys from the
    official clients work and Vibepass's work there. A page-world script stands in for
    `navigator.credentials.get/create` (top frame, secure pages) and hands anything Vibepass
    can't answer to the browser. Vibepass's own prompt (closed shadow root, trusted input only)
    lists the site's passkeys, with "Use another device or security key" and Cancel. The worker
    checks the origin and RP id from the message sender, never the page, and signs (ES256 on Web
    Crypto; the SDK doesn't expose its authenticator). Locked: the prompt offers to unlock.
  - **Save** new passkeys (with editing on) as a new login or onto a login for the site without
    one; `excludeCredentials` matches are refused. "None" attestation, zero AAGUID, UV and
    backup flags set, counter 0 like the official clients (imported counters keep counting).
  - Checked by `tests/passkey.test.ts`, round trips with Bitwarden's `CiphersClient` in
    `tests/encrypt.test.ts`, and `scripts/dev/passkey-check.mjs` (11 of 11 in Chromium against
    Vaultwarden 1.37.5, with a test site that verifies like a real relying party).
  - **Not yet:** Firefox live testing, conditional (autofill) requests and passkeys in the
    inline menu, cross-origin iframes, re-prompt items, removing a passkey in the editor,
    related origins, and a check against real sites and self-hosted Bitwarden.
- **Autofill for payment and address forms (2026-11-28):** cards fill into card fields and
  identities into address and contact forms, from the inline menu or the popup ("Suggested for
  this form").
  - Detection (`src/content/forms.ts`): the page's autocomplete tokens, then Map the Web's
    address and payment-card maps, then Bitwarden's card and identity keyword lists. Changes
    from Bitwarden: words of four letters or fewer must be whole words ("tel" isn't "hotel"); a
    bare "Name" or "Number" is the cardholder or card number only beside other card fields; a
    fill stays in the user's form, and in one section (shipping or billing). A card's
    "Security code" is never taken for a one-time password.
  - Filling: drop-downs by value or text (months by number or name, two- or four-digit years,
    states and provinces by name or code, countries by name or ISO code via
    `Intl.DisplayNames`); one expiry box follows its format hint (MM/YY, MM/YYYY, YY-MM).
  - Rules: cards and identities have no URLs, so they fill into any page, on the usual gestures
    and top frame only. A card asks first on a page without a secure connection (https or
    localhost). Re-prompt items fill from the popup, with the once-per-popup grant.
  - Checked by `tests/forms.test.ts`, worker tests in `tests/autofill.test.ts`, and
    `scripts/dev/form-fill-check.mjs` (16 of 16 in Chromium against Vaultwarden 1.37.5).
  - **Frames (2026-11-28):** card and address fields in payment providers' frames, also one
    field per frame, and logins embedded from another site
    ([ADR 0004](adr/0004-frame-autofill.md)). Checked by `tests/frames.test.ts` and
    `scripts/dev/frame-fill-check.mjs` (12 of 12 in Chromium against Vaultwarden 1.37.5).
  - **Not yet:** the inline menu inside frames, the save banner for logins in frames, Firefox
    live testing, phone numbers split into parts, birth dates, and saving a card or address
    typed into a form.
- PIN unlock: on main 2026-11-28 ([ADR 0005](adr/0005-pin-and-biometric-unlock.md)), with
  the PIN optionally answering master password re-prompt. Checked by `tests/pin.test.ts`.
- Biometric unlock (Touch ID, Windows Hello) without Bitwarden's desktop app: on main
  2026-11-28 (ADR 0005), a platform passkey's WebAuthn PRF output wraps the user key. Since
  2026-11-30 the passkey is made for the vault server's domain, so it can live in iCloud
  Keychain or Google Password Manager (Chrome's profile authenticator has no PRF), and Firefox
  150+ can use it too. Stores without PRF fall back to gate mode (Touch ID after one unlock per
  browser session). Checked by `tests/biometric.test.ts` and `scripts/dev/biometric-check.mjs` (8 of 8
  in Chromium with a virtual authenticator against Vaultwarden 1.37.5). Not yet: a check on a
  real Mac and Windows machine, and biometrics answering re-prompt.
- Attachments (issue #6), **built 2026-12-23**: add (with progress and Stop) and delete from the
  editor; from the popup, adding continues in the full view, because the file picker closes the
  popup. Files move between page and worker in pieces over a port
  (`src/shared/attachment-port.ts`), since extension messages stop at 64 MB, and Chrome uploads
  from the offscreen document to report progress. Checked by `tests/attachments.test.ts` (with
  the SDK as the oracle) and `write-check.mjs` (30 of 30 on Vaultwarden, including a 70 MB
  file). A 499 MB file went up and down on Vaultwarden 1.37.5, with the extension's process
  peaking near 3.2 GB, because the SDK encrypts a file in one piece. If the browser kills the
  worker mid-upload, the reserved attachment stays on the item, without its file, until it is
  deleted. Not yet: self-hosted Bitwarden and Firefox live, and servers that keep attachments in
  Azure storage.
- "Sign in with" provider logins (issue #11), **built 2026-12-03** ([ADR
  0007](adr/0007-sign-in-with-providers.md)): a `Sign in with` custom field per provider, editor
  and item view, provider button detection and click, the save banner after a provider click,
  and the open-and-fill chain with opt-in auto-submit. Checked by `tests/providers.test.ts`. Not
  yet: a live check against real sites (Netlify, Vercel, GitHub, Google are unreachable from
  the cloud sandbox), curated button rules, popup-window providers (Apple, Google One Tap), and
  buttons in frames.
- Vault scopes per browser profile (issue #13), **built 2026-12-03** ([ADR
  0008](adr/0008-vault-scopes.md)): My vault and each organization can be turned off in
  Settings, Vault; hidden items are left out in the worker (search, inline menu, shortcut, fill
  on page load, Sign in with, TOTP, passkeys), new organizations start hidden, and new items
  save to a shown vault. Checked by `tests/scope.test.ts`. Not yet: collection or folder scopes,
  a collection picker in the save banner, and a live check against Vaultwarden.
- Full view in a tab (issue #15), **built 2026-12-04** ([ADR 0009](adr/0009-full-view.md)):
  sidebar, list, and item side by side; bulk favorite, move to folder, and trash; unsaved-edit
  guard; deep links; 5-minute re-prompt grants in tabs; no fill. Checked by
  `tests/full-view.test.ts`, `tests/full-view-ui.test.tsx`, and the bulk tests in
  `tests/writes.test.ts`. Not yet: a live check against Vaultwarden, bulk move into an
  organization, and keyboard shortcuts for checking items.
- Edge (likely little work beyond the Chrome build) and Safari (a larger port; decide whether to
  support it at all).
- Breach and weak-password alerts.

---

## Cross-cutting workstreams

### Autofill page corpus

Start in Phase 0, because autofill quality is the main reason to switch. Save real login, signup,
and password-change pages as static fixtures (sanitized, no personal data), with expected field
labels. Run the detector against the corpus in CI and track the pass rate per phase.

### Server compatibility suite

Start in Phase 0 with the Docker test harness. Run the API and crypto round-trip tests against
pinned versions of self-hosted Bitwarden and Vaultwarden, plus the latest release on a schedule,
so API changes show up before users report them.

### Performance budgets

Add a benchmark in Phase 1 for search latency and unlock-to-fill time, and fail CI when either
budget regresses.

## Risks to watch

| Risk                          | Where it bites | Mitigation                                                        |
| ----------------------------- | -------------- | ----------------------------------------------------------------- |
| Crypto bugs                   | Phases 0 and 2 | Test vectors, read-only first, write gate, round-trip tests       |
| Autofill quality              | Phases 1 and 3 | Corpus from Phase 0, per-site overrides, track pass rate          |
| Server API drift              | Every phase    | Compatibility suite, pinned supported versions, feature detection |
| MV3 worker lifetime           | Phases 0 and 1 | Session key in `storage.session`, encrypted IndexedDB cache       |
| Store review of password apps | Phase 4        | Minimal permissions, clear justifications, early test submission  |

## Open questions

- Which SDK package and whether its license allows a third-party client (check first in Phase 0).
- Project license (decide in Phase 0).
- Free or paid.
- Whether to support Safari, and how much to invest in passkeys.
