# Vibepass

A fast, keyboard-first browser extension for **self-hosted Bitwarden and Vaultwarden** servers.
It uses your existing server and vault, with a 1Password-style experience: quick find, inline
autofill, and a calm item view. Nothing to migrate.

> **Status: Phase 2 (write support), new.** Everything from Phase 1 (quick find, item details,
> TOTP codes, autofill, auto-lock, clipboard clearing, background sync, two-step login,
> organization items), plus creating, editing, and organizing items, a password generator, and
> saving logins from web pages. Editing is **off by default**: turn on "Let Vibepass edit my
> vault" in Settings, Vault. Until then Vibepass never writes to your vault.

## Using it

- **Open:** Ctrl+Shift+Space (⌘⇧Space on macOS), or click the toolbar icon. Items saved for the
  current site are listed first.
- **In the list:** type to search (fuzzy, across names, usernames, websites, and notes). Up and
  Down move, Enter fills the selected login into the page, Shift+Enter or Right opens it.
  Ctrl+C copies the username, Ctrl+Shift+C the password, Ctrl+Alt+C the one-time password
  (⌘ on macOS).
- **Inline suggestions:** type in a username field to narrow the menu by login name or username.
  From a password field, press Alt+Down or click “Search these logins” to filter inside the menu.
  Arrow keys move through the results. Enter fills the highlighted login and Escape closes the menu.
  Base-domain matching honors the enabled equivalent-domain groups from your server.
- **In an item:** click a masked value or focus it and press Enter or Space to copy it.
  Use the eye icon to reveal or hide it and the copy icon to copy a field.
- **Two-step login:** authenticator app, email, YubiKey OTP, security keys and passkeys
  (WebAuthn/FIDO2), and Duo (Universal Prompt). For a security key, Vibepass opens your
  server's own key page in a tab; for Duo, Duo's page. Finish there and Vibepass logs in and
  closes the tab (in Firefox, click the toolbar icon afterwards). If the popup closes while you
  fetch a code, reopening it lands on the same step for up to 15 minutes.
- **Log in with another device:** once this browser has logged in to your account, the login
  screen offers to have a device where you're already logged in (Bitwarden's apps or web vault)
  approve the login instead of typing the master password. Both show the same five-word phrase;
  approve only if they match.
- **Full view:** the expand button in the popup's bottom bar (or on an item) opens the vault in
  a tab: categories, folders, and vaults on the left, the list in the middle, and the open item
  on the right. It stays open while you edit, asks before discarding unsaved changes, and with
  editing on, lets you check items to favorite, move to a folder, or trash them together. It has
  no current-site context, so it copies and opens rather than fills. "Open the full view" can
  get a shortcut in the browser's extension shortcuts.
- **Fill without the popup:** Ctrl+Shift+L (⌘⇧L) fills the best match for the page. If the
  vault is locked or nothing matches, the popup opens instead.
- **Cards and identities:** on a checkout or address form, the inline menu lists your cards
  (on card fields) or identities (on name, address, and contact fields), and the popup puts them
  first under "Suggested for this form". Enter fills the whole form you're in: card number,
  name, expiry (drop-downs or one MM/YY box, in the format the field asks for), and security
  code; or names, street, city, state, ZIP, country, email, and phone, matching drop-downs by
  name or code. On a checkout with shipping and billing addresses, only the section you're in
  is filled. Cards with master password re-prompt fill from the popup.
- **Choosing what the inline menu shows:** Settings, Autofill, "Show suggestions for" has a box
  each for passwords (logins, and strong passwords on sign-up forms), cards, and identities, so
  the menu can be just for passwords. "Show autofill suggestions" turns the menu off entirely.
- **Fill on page load** (off by default, like Bitwarden's "autofill on page load"): Settings,
  Autofill. When a page with a login form loads, Vibepass fills the best login saved for it
  without a click. Only on secure pages (https, or localhost), only into the top page (never
  frames), only into empty fields, never for items with master password re-prompt, and never
  a one-time code. Focus stays where it was. A compromised page could read a login filled this
  way before you notice, which is why it's off by default and asks before turning on.
- **Embedded forms:** card fields inside a payment provider's frame (Stripe, Braintree, Adyen,
  Square, Shopify, and others) fill too, also when each field is its own frame. Each frame gets
  only its own field: the card number's frame never sees the security code. Logins fill inside
  a frame from another site when the login is saved for that site. Fill these from the popup or
  the shortcut, or from the inline menu on a field of the page itself (the name on the card);
  the inline menu doesn't open inside the frames yet.
- Apart from fill on page load, Vibepass only fills on your gesture, and only for items saved for that site: for a login in
  a frame, the frame's own site. It asks before filling anything else, or an https login into
  an http page. Cards and identities have no websites, so they fill into any page's form, but
  Vibepass asks before filling a card or address into a page without a secure connection, and
  before filling a card or address into a frame from another site that isn't a known payment
  provider. Frames that are hidden, see-through, or covered are never filled.
- Copied secrets are cleared from the clipboard after 30 seconds, and the vault locks after 15
  minutes idle or when your computer locks. Both are in Settings (gear icon), "Lock and
  unlock".
- **Filter and sort:** the menu above the list shows all items or one kind (logins, secure
  notes, cards, identities, SSH keys), and the sort button orders it by title (A to Z or Z to
  A, favorites first) or by date created or modified (newest or oldest first, grouped by
  month). Both stay as you left them the next time you open Vibepass. Items suggested for the
  current page or form stay at the top either way.
- **Settings** (gear icon) opens to your account (Lock now, Log out) and four pages: Autofill,
  Lock and unlock, Vault, and Keyboard shortcuts. Escape goes back a page. Keyboard shortcuts
  shows the browser-wide shortcuts as the browser has them now, a button to change them, and
  the keys that work inside Vibepass and in the inline menu.
- **Editing** (after turning it on in Settings, Vault): the + button starts a new login (for the current
  site), secure note, card, identity, or SSH key. Cards fill in the brand from the number; card
  numbers, security codes, and identity documents stay masked in the editor until you show them.
  SSH keys can be generated (Ed25519 or RSA) or imported by pasting a private key, with its
  passphrase if it has one; the private key shows only when you reveal it on the item. In an
  item, the pencil (or E) edits it and the star favorites it; the folder menu and
  "Move to trash" are under the fields. In the editor, Ctrl+S (⌘S) saves and Escape cancels.
  If the item changed on another device since you opened it, Vibepass asks before saving over
  it. Folders and the trash (restore, or delete for good) are in Settings, Vault.
- **Attachments:** the editor lists an item's files. "Add file" encrypts a file and uploads it
  with progress (500 MB at most; you can stop it, and the largest files need about 3 GB of free
  memory while they upload), and the trash button deletes one for good,
  after a confirmation. Both happen right away, without saving the item. Browsers close the popup
  when a file picker opens, so from the popup "Add file" continues in the full view. On
  Bitwarden, adding files needs a premium account or an organization that allows it.
- **Organizations:** if you belong to one, the editor's "Saved in" picker saves a new item to an
  organization instead of your own vault, in the collections you tick (only collections you can
  add items to are offered). Picking an organization for one of your own items moves it there,
  after a confirmation; like Bitwarden, items can't move back out. An organization item's
  collections can be changed from the same place, or without opening the editor from the
  collections button under the item's fields. An item has to stay in at least one collection.
- **Vaults in this browser:** Settings, Vault, "Vaults in this browser" turns My vault and each
  organization on or off for this browser profile only, like 1Password's vault toggles. A
  turned-off vault is hidden from search and never offered or filled on websites, and new items
  save to a vault that is on. Handy for a work profile that should only see the Work
  organization. A new organization starts off until you turn it on. Items still sync, and other
  browsers and devices keep their own choice. It isn't a lock: anyone who unlocks Vibepass can
  turn a vault back on.
- **Generator:** the key button opens the password and passphrase generator. It remembers your
  options, and every password it makes is kept in an encrypted history, so a password used on a
  site but never saved isn't lost.
- **On web pages:** on a sign-up or change-password field, the inline menu offers "Use a strong
  password" (following the site's `passwordrules`, or Apple's published rules for sites that
  don't declare them). After you sign in, sign up,
  or change a password, a small banner offers to save the login or update the saved password.
  You can edit the name before saving, pick which login to update, or say "Never for this site".
- **Unlock with a PIN:** Settings, Lock and unlock, "Set up PIN…". By default the PIN works until the
  browser restarts, then the master password is needed once; "Ask for my master password after
  the browser restarts" can be turned off. Five wrong PINs in a row turn PIN unlock off until
  the next master password unlock, which turns it back on without asking for the PIN again.
  Optionally, the PIN also answers items with master password re-prompt. Setting or changing the
  PIN, or letting it do more, asks for the master password.
- **Touch ID and Windows Hello:** Settings, Lock and unlock, "Unlock with Touch ID". Vibepass saves a passkey
  named "Vibepass unlock" for your vault server's domain and unlocks with it, without
  Bitwarden's desktop app. Unlocking opens a small window for the browser's prompt. Needs Chrome
  or Edge 122+ or Firefox 150+ (Firefox only with a server that has a domain name).
  - Where the passkey store supports PRF (iCloud Keychain or Google Password Manager, on macOS
    15+; Windows Hello with the February 2026 update), its PRF output unlocks the vault key
    directly, including after a browser restart.
  - Otherwise (Chrome's built-in store on a Mac without iCloud Keychain), Touch ID works as a
    gate: unlock once with the master password or PIN after the browser starts, and after that
    Touch ID unlocks. The key it guards lives only in memory (`storage.session`), like the PIN's
    default mode.
  - The passkey shows in your password manager, and the web vault's "Log in with passkey" may
    offer it, where it won't work.
- **Passkeys:** when a site asks to sign in with a passkey and your vault has one for it
  (saved by Vibepass or any Bitwarden client), Vibepass shows its own prompt: pick the passkey,
  or choose "Use another device or security key" to get the browser's usual sheet. With editing
  on, sites that make a new passkey get "Save a passkey for this site?", saved as a new login or
  onto a login you already have for the site. If Vibepass is locked it offers to unlock first.
  While it's on, Vibepass tells sites a passkey authenticator is available, since some (such as
  Microsoft) hide passkey sign-in on devices without one.
  "Use passkeys saved in Vibepass" in Settings, Autofill turns this off. Not yet: passkeys in the inline
  menu (sites that only offer them as autofill suggestions), cross-origin iframes, and items
  with master password re-prompt.
- **Sign in with GitHub, Google, and others:** for a site you sign in to through another
  account, add the provider under "Sign in with" in the login's editor, and optionally pick the
  provider login to use (a login saved for github.com, say). On the site, Fill (or Enter, or the
  inline menu) clicks the site's "Continue with GitHub" button instead of typing a password; if
  Vibepass can't find the button, it says so and you click it yourself. Each provider is saved as
  an ordinary text custom field named `Sign in with`, value `github` or `github:<item id>`, so
  the item syncs and opens as usual in Bitwarden's own apps. Vibepass doesn't offer to save a
  password onto these logins. With saving on, clicking a site's "Continue with GitHub" button
  and coming back signed in offers "Save “Sign in with GitHub” for this site?", as a new login or
  onto a login you already have there, linked to one of your GitHub logins or any account.
  From the popup, Sign in on such a login opens the site if you're elsewhere, clicks the
  provider's button, and fills the linked GitHub login on GitHub's sign-in page, waiting for you
  at account choosers and two-step prompts. "Submit “Sign in with” logins" in Settings,
  Autofill also submits the provider's form, only for sign-ins you started in Vibepass. Known providers: GitHub, Google, Apple, Microsoft, Facebook,
  Slack, Discord, X, Amazon, and Okta (remembered, never clicked); any other name is kept as
  typed.
- **Finding login fields:** Vibepass uses Bitwarden's field-detection keywords and its curated
  [Map the Web](https://github.com/bitwarden/map-the-web) list of sites whose markup hides
  their login fields, plus our own patches in the same format (`src/content/site-rules.json`).
  Quick find also suggests logins saved for sites that Apple's
  [password-manager-resources](https://github.com/apple/password-manager-resources) lists as
  sharing one account (themeforest.net and envato.com), under their own heading; filling one
  asks first, because it isn't saved for the site you're on.
- To stop the browser's own password manager from offering to save or fill passwords, turn on
  "Turn off the browser's password manager" in Settings, Autofill. Vibepass asks for the
  `privacy` permission only then. Browsers have no API for an extension to register as the
  password provider, so this is the closest equivalent (the official Bitwarden extension does
  the same).

## Requirements

- Node.js 22.18 or newer (`.nvmrc` pins 22)
- Chrome 116+ or Firefox 128+

## Getting started

```sh
npm install
npm run build          # builds dist/chrome and dist/firefox
```

Load the unpacked extension:

- **Chrome:** open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and
  select `dist/chrome`.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and
  select `dist/firefox/manifest.json`.

For development, `npm run dev` (Chrome) or `npm run dev:firefox` rebuilds on change. Reload the
extension from the browser's extensions page to pick up changes.

## Scripts

| Script                  | What it does                                         |
| ----------------------- | ---------------------------------------------------- |
| `npm run build`         | Production build for Chrome and Firefox              |
| `npm run build:chrome`  | Production build for Chrome only                     |
| `npm run build:firefox` | Production build for Firefox only                    |
| `npm run dev`           | Watch build for Chrome (`dev:firefox` for Firefox)   |
| `npm run typecheck`     | TypeScript, no emit                                  |
| `npm run lint`          | ESLint (typescript-eslint strict, type-checked)      |
| `npm run format`        | Prettier                                             |
| `npm test`              | Vitest (happy-dom)                                   |
| `npm run check`         | Typecheck, lint, format check, and tests, as CI runs |

## Architecture

Manifest V3, TypeScript, and Preact, with
[webextension-polyfill](https://github.com/mozilla/webextension-polyfill) for a promise-based
`browser.*` API on both browsers.

```
src/
  background/   Service worker: owns auth, sync, and the decrypted vault in memory
    index.ts      Registers listeners (messages, alarms, commands)
    router.ts     Typed message dispatch; always replies with an { ok, data | error } envelope
    handlers.ts   One handler per message type
    service.ts    VaultService: order of operations for login, unlock, sync, and writes
    autofill.ts   Fill on gesture; the save and update banner's decisions
    autolock.ts   Idle and system-lock auto-lock
    clipboard.ts  Clears copied secrets after the timeout (offscreen document in Chrome)
    live-sync.ts  Notifications hub connection: pushes trigger a sync; reconnects with backoff
  popup/        Preact UI: setup, unlock, quick find, item view, editor, generator, folders,
                trash, settings
  offscreen/    Chrome-only offscreen document that writes the clipboard for the worker
  content/      Content scripts: field detection, filling, inline menu, save banner, passkeys
  api/          Bitwarden server API client: login, sync, and cipher and folder writes
  crypto/       Thin wrapper over Bitwarden's SDK (WASM): KDF, keys, EncString, generator
  storage/      Settings (storage.local), session key (storage.session), vault cache (IndexedDB)
  search/       MiniSearch quick find, current site first
  vault/        Vault state, decryption, encryption, URI matching, TOTP
  shared/       Message protocol, messaging helper, browser API wrapper, logger
scripts/
  build.mjs     Runs one Vite build per entry, then writes manifest.json
  manifest.mjs  Generates the per-browser manifest
  dev/          Local Vaultwarden helpers: register an account, seed a vault, live check
tests/          Vitest tests
```

### Message passing

The popup and content scripts never hold the vault. They send typed messages (see
`src/shared/messages.ts`) with `sendMessage()` from `src/shared/messaging.ts`, and the background
worker answers. To add a message, add it to `MessageMap` and `MESSAGE_TYPES`, then add a handler
in `src/background/handlers.ts`; TypeScript will flag a missing handler.

### Build

`scripts/build.mjs` runs one Vite build per entry point into `dist/<browser>/`, because each needs
a different output format: the popup is an HTML page, the background is a single ES module, and
the content scripts are classic IIFEs (content scripts can't be modules). Passkeys add two content
scripts that run at document start: `passkey.js` (the prompt) and `webauthn-page.js`, which runs
in the page's own world to stand in for `navigator.credentials`. The manifest differs per
browser only where it must: Chrome uses `background.service_worker`, Firefox uses
`background.scripts` and `browser_specific_settings.gecko`.

### Security notes

- Decrypted data and keys live only in background memory, and the unlocked key in
  `storage.session`. Never in `storage.local` or IndexedDB in plaintext.
- `no-console` is an error in `src/`; use `src/shared/log.ts`, and never log vault data.
- The background router rejects messages from other extensions.
- Remote servers require HTTPS. Local development can use HTTP on loopback. API requests reject redirects.
- Autofill confirmation applies to the displayed origin. An address saved without a scheme defaults to HTTPS.
- Opening a re-prompted item requires the master password. Its notes are excluded from search.
  The password is asked once per popup: after that, the open popup can reveal, copy, fill, and
  edit protected items until it closes or the vault locks. The grant lives in worker memory,
  tied to the popup's open connection; the popup never keeps the password. In the full view,
  which can stay open for days, the grant also ends 5 minutes after the password is entered. With "Accept my PIN
  for items that ask for the master password" on, the PIN answers instead, and wrong PINs count
  toward the same five-try limit as unlocking.
- Settings that weaken what the master password protects ask for it, never the PIN: setting or
  changing a PIN, letting it work after a restart or on re-prompted items, turning on biometric
  unlock, and skipping identity verification for passkeys.
- PIN unlock uses Bitwarden's construction: the account's KDF (PBKDF2 or Argon2id, salted with
  the email) over the PIN wraps the user key. The PIN itself is stored only encrypted with the
  user key. By default the PIN-wrapped key lives in `storage.session`, so it is gone when the
  browser closes. Keeping PIN unlock across restarts stores it in `storage.local`: a short PIN
  is then only as strong as the KDF against someone who copies the browser profile (the
  five-try limit can't stop an offline guesser), which is why it is off by default.
- Remembered two-step tokens are encrypted. Logging out forgets the current account's token.
- A login waiting for its second step keeps the master password hash and stretched key (or a
  device request's one-time keys) in `storage.session` for at most 15 minutes, never the
  password. Security key and Duo answers count only from the tab Vibepass opened, on your
  server's own page.
- Website icons are opt-in. Enabling them sends the hostname of each displayed site to your vault server.
- Host access to the server is requested at runtime via `optional_host_permissions`.
- The extension CSP allows `'wasm-unsafe-eval'` for Bitwarden's SDK (WASM), and nothing else
  beyond `'self'`.
- The refresh token is stored encrypted with the user key, so it is useless while locked.
  Unlock works offline from the encrypted IndexedDB cache; sync then runs in the background.
- Live sync: while unlocked, the worker listens to the server's notifications hub
  (`/notifications/hub`, SignalR over a WebSocket, the access token in the URL as the official
  clients send it), so changes made on other devices show up within a second. A push only
  triggers the normal sync; no vault data comes over the hub. It reconnects with backoff, and
  the 5-minute revision poll stays on as the fallback. Settings shows "Live updates on" while
  connected. If the server pushes a log-out (password change, "deauthorize sessions"),
  Vibepass logs out like the official clients. Behind a reverse proxy, the hub needs WebSocket
  upgrades passed through.

Passkey registration and sign-in ask for the master password in an extension window when the site requests or prefers user verification. Settings can skip this check for every site. The signed response then reports user presence only, and sites requiring verification may decline it.

### Crypto

Crypto comes from Bitwarden's official SDK, `@bitwarden/sdk-internal` (GPL-3.0), pinned to an
exact version. `src/crypto/sdk.ts` loads its `.wasm` (copied to `dist/<browser>/sdk/` by the
build) on first use, because MV3 service workers can't use dynamic imports or top-level await.
Only its stateless `PureCrypto` API is used, plus the SDK's password generator. See
[docs/adr/0001-crypto-sdk.md](docs/adr/0001-crypto-sdk.md) and
[docs/adr/0002-write-path.md](docs/adr/0002-write-path.md).

Tests check the wrapper against vaults written by the official Bitwarden web vault
(`tests/fixtures/official-*.json`, throwaway accounts on a local Vaultwarden). Writes are checked
the other way too: `tests/encrypt.test.ts` encrypts items in Vibepass and decrypts them with
Bitwarden's own cipher code (the SDK's `CiphersClient`, which the official clients use), and
reads items that code encrypted, for every field type.

### Local test server

```sh
docker run -d --name vw -e SIGNUPS_ALLOWED=true -e I_REALLY_WANT_VOLATILE_STORAGE=true \
  -e DOMAIN=https://localhost:8222 -v "$PWD/ssl:/ssl" \
  -e ROCKET_TLS='{certs="/ssl/cert.pem",key="/ssl/key.pem"}' -p 8222:80 vaultwarden/server
read -rs -p 'Test account password: ' VIBEPASS_TEST_PASSWORD
export VIBEPASS_TEST_PASSWORD
node scripts/dev/register-account.mjs https://localhost:8222 me@example.test argon2id
```

For a full live check of the built extension (needs Playwright, which isn't a project
dependency), seed a known vault and run the checks. Plain http on 127.0.0.1 is fine for this:

```sh
# Bash: enter the disposable account password without echo or command history.
read -rs -p 'Test account password: ' VIBEPASS_TEST_PASSWORD
export VIBEPASS_TEST_PASSWORD
# For --two-factor, set VIBEPASS_TEST_TOTP_FILE to a new file in a private directory.
node scripts/dev/register-account.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/seed-vault.mjs http://127.0.0.1:8000 live@example.test \
  http://127.0.0.1:8090/login            # add --two-factor on a second account to test 2FA
npm run build:chrome
node scripts/dev/live-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/inline-menu-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/write-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/org-write-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/passkey-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/form-fill-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/frame-fill-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/biometric-check.mjs http://127.0.0.1:8000 live@example.test
```

`form-fill-check.mjs` saves a card, a re-prompt card, and an identity, then fills them into
local checkout pages through the inline menu and the popup. `frame-fill-check.mjs` does the same
with card fields and logins in frames from other origins, served over local https (it needs
`openssl`). `write-check.mjs` writes to the vault (create, edit, attachments, conflicts, collections, folders, trash, the save banner)
and reads every write back with Bitwarden's own cipher code from a separate login.
`org-write-check.mjs` creates an item in the seeded organization, changes its collections, and
moves the seeded personal login (with its attachment) into the organization.
`passkey-check.mjs` makes and uses passkeys on a local test site (localhost:8091) that verifies
them like a real one, and also writes. Run all three only against a throwaway test server.

Vaultwarden rate-limits logins (10 a minute by default), so wait a minute between repeated runs.

The web vault needs HTTPS, so create a self-signed `ssl/cert.pem` and `ssl/key.pem` for
`localhost` first, and run Node with `NODE_EXTRA_CA_CERTS=ssl/cert.pem`.

## Roadmap

See [docs/PLAN.md](docs/PLAN.md) for the phased build plan. Phases 0 and 1 are done, with a
basic inline menu and multi-step logins pulled forward from Phase 3. **Phase 2 (write support)**
is built and in its trial: save, update, edit, generate, and organize, behind a setting. Basic
passkey support (sign in, and save with editing on) is pulled forward from "Later". Contributors and coding agents: start
with [AGENTS.md](AGENTS.md).

## Privacy, compatibility, and feedback

See the [privacy policy](docs/PRIVACY.md), [threat model](docs/THREAT_MODEL.md),
[verified server coverage and review materials](docs/REVIEW.md),
and [private security reporting instructions](SECURITY.md). Use the repository’s compatibility
issue template for form or server problems.

## License

GPL-3.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
