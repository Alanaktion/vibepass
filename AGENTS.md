# AGENTS.md

Guide for coding agents (and people) working in this repo. Read this first, then
[docs/PLAN.md](docs/PLAN.md) for where the project is and what comes next.

## What Vibepass is

A fast, keyboard-first browser extension (Chrome and Firefox, Manifest V3) for **self-hosted
Bitwarden and Vaultwarden** servers. Users keep their existing server and vault; Vibepass gives
them a 1Password-style experience on top: quick find, inline autofill, and a calm item view.
Nothing to migrate.

The guiding decision (Alan, 2026-11-24): **a 1Password-like UX on a Bitwarden core.** Reuse
proven Bitwarden code wherever it does not limit the UX. In practice that means Bitwarden's
official SDK does the crypto, and everything the user touches (popup, search, autofill, inline
menu, message protocol) is ours.

## Status and long-term goals

The phased plan, milestones, and exit criteria live in [docs/PLAN.md](docs/PLAN.md). Keep its
status notes current when you finish a milestone.

| Phase            | Goal                                     | State (2026-11-25)                                         |
| ---------------- | ---------------------------------------- | ---------------------------------------------------------- |
| 0. Spike         | Log in, sync, decrypt a real vault       | Done on Vaultwarden; self-hosted Bitwarden still to verify |
| 1. MVP           | Read-only daily driver                   | Built; Alan's 2-week daily-use trial is the exit gate      |
| 2. Write support | Save, update, edit, generate, organize   | Built behind a setting; Alan's lifecycle trial is the gate |
| 3. Beta          | Quality, breadth, security for others    | Inline search, form types, first site rule and corpus      |
| 4. v1            | Chrome Web Store and Firefox Add-ons     | Onboarding and unsigned review packages built              |
| Later            | Passkeys, cards/identities, Safari, etc. | Basic passkeys; card and identity editing and form fill    |

Known gaps carried forward: a live check against self-hosted Bitwarden, Firefox live testing of
autofill, editing, passkeys, and live sync, a live Duo check, and expanding the autofill
corpus beyond the first three forms.

Autofill on awkward sites: don't reverse-engineer a site first. Check Bitwarden's
[Map the Web](https://github.com/bitwarden/map-the-web) (refresh `src/data/` with
`NODE_USE_ENV_PROXY=1 node scripts/dev/update-site-data.mjs`), then fix the general heuristic in
`src/content/fields.ts` or `detect.ts`, and only then add a patch to
`src/content/site-rules.json` in the same forms-map format, with a corpus page in
`tests/fixtures/autofill-pages.json` ([ADR 0003](docs/adr/0003-published-site-data.md)).

Rules that hold in every phase:

- **Writes are proven, then opt-in.** Every write path re-encrypts from the server's copy and
  keeps cipher fields Vibepass doesn't understand, so editing never drops data
  ([ADR 0002](docs/adr/0002-write-path.md)). `tests/encrypt.test.ts` checks round trips with
  Bitwarden's own cipher code; never weaken it. Writes stay behind the off-by-default
  `allowEdits` setting, checked in the worker.
- **Both servers, always.** Server-facing features are tested against Bitwarden and Vaultwarden.
- **Secrets stay in the worker** (see Security rules).
- **Budgets are tests.** Search under 100 ms on 5,000 items; unlock to filled form under 3 s.

## Architecture

Manifest V3, TypeScript, Preact, and
[webextension-polyfill](https://github.com/mozilla/webextension-polyfill) for a promise-based
`browser.*` API on both browsers. Licensed **GPL-3.0-only**, because it ships Bitwarden's GPL SDK.

```
src/
  background/  Service worker. Owns auth, sync, and the decrypted vault in memory.
    index.ts     Registers listeners (messages, alarms, commands)
    router.ts    Typed dispatch; always replies { ok, data | error }; rejects other extensions
    handlers.ts  One thin handler per message type
    service.ts   VaultService: owns the order of operations (login, unlock, sync, lock, writes)
    autofill.ts  Fill on gesture (top page and frames), and the save/update banner's decisions
    payment-frames.ts Payment providers whose frames may get a card without asking
    passkeys.ts  Passkey sign-in and save: origin checks, picking, signing
    sign-in-chain.ts "Sign in with" chains: open the site, click the provider, fill its login
    reprompt.ts  Master password re-prompt, asked once per open popup
    ssh-keys.ts  New SSH keys waiting for the editor to save them
    autolock.ts  Idle and system-lock auto-lock
    clipboard.ts Clears copied secrets after the timeout
    attachments.ts Attachment transfers with a page, in pieces over a port; upload.ts sends the
                 encrypted file from the offscreen document, which can report progress
    live-sync.ts Notifications hub (SignalR over WebSocket): pushes trigger a sync; polling stays
  popup/       Preact UI: setup, lock, quick find, item view, editor, generator, folders, trash,
               settings; full/ is the full view's three-pane layout (issue #15)
  content/     Content script: field detection (detect.ts, with Bitwarden's heuristics in
               fields.ts and site maps in autocomplete.ts), card and address forms (forms.ts),
               filling, frames (frame.ts: every frame reports and fills for itself),
               inline menu (menu.ts), save
               banner (banner.ts); passkey prompt (passkey.ts, document start) and the
               page-world stand-in for navigator.credentials (webauthn-page.ts)
  data/        Published site data, refreshed by scripts/dev/update-site-data.mjs: Bitwarden's
               Map the Web forms map, Apple's password rules and shared-credential groups
  offscreen/   Chrome-only offscreen document: writes the clipboard and uploads encrypted
               attachments for the worker
  api/         Bitwarden server API client: login, sync, cipher and folder writes; signalr.ts
               decodes the notifications hub's MessagePack frames
  crypto/      Thin wrapper over Bitwarden's SDK (WASM): KDF, keys, EncString, generator
  storage/     Settings (storage.local), session key (storage.session), vault cache (IndexedDB)
  search/      MiniSearch quick find, current site first
  vault/       VaultState, decryption, encryption (encrypt.ts), URI matching (tldts), TOTP,
               passkey authenticator (passkey.ts)
  shared/      Message protocol, messaging helper, browser wrapper, errors, logger
scripts/
  build.mjs    One Vite build per entry point, then writes manifest.json per browser
  manifest.mjs Generates the Chrome and Firefox manifests
  dev/         Local Vaultwarden helpers: register, seed, live-check, inline-menu-check,
               write-check, org-write-check, passkey-check, form-fill-check, frame-fill-check
tests/         Vitest (happy-dom) tests and fixtures
docs/          PLAN.md (phased plan) and adr/ (architecture decisions)
```

### Message passing

The popup and content scripts never hold the vault. They call `sendMessage()`
(`src/shared/messaging.ts`) with a typed message from `src/shared/messages.ts`, and the
background worker answers. To add a message:

1. Add it to `MessageMap` and `MESSAGE_TYPES` in `src/shared/messages.ts`.
2. Add a handler in `src/background/handlers.ts`. TypeScript flags a missing handler.
3. Keep the handler thin; put sequencing and state in `VaultService` (`src/background/service.ts`).

Errors the UI must react to (two-step login, re-prompt, fill mismatch, locked) are
`CodedError`s with an `ErrorCode` from `src/shared/errors.ts`. The router carries `code` and
`details` across the boundary, so `details` must never hold secrets.

### Crypto

Crypto comes from `@bitwarden/sdk-internal` (GPL-3.0), **pinned to an exact version**. Only its
stateless `PureCrypto` API is used, and only from inside `src/crypto/`; the rest of the code
imports `src/crypto` and never the SDK directly. Do not adopt the SDK's state, sync, or client
layers: they would dictate how the UI behaves. The one exception is the password generator
(`src/crypto/generator.ts`), reached through an SDK client that never gets keys or vault data.
Tests may use the SDK's stateful `CiphersClient` as an oracle for the official clients. Two pieces stay on Web Crypto because `PureCrypto`
doesn't expose them (the master password hash and the HKDF stretch). Rationale and fallback plan
are in [docs/adr/0001-crypto-sdk.md](docs/adr/0001-crypto-sdk.md).

`src/crypto/sdk.ts` loads the `.wasm` on first use (copied to `dist/<browser>/sdk/` by the build),
because MV3 service workers allow neither dynamic `import()` nor top-level await. The CSP allows
`'wasm-unsafe-eval'` for this and nothing else beyond `'self'`.

SDK upgrades are deliberate: bump the pin, run the tests (which decrypt vaults written by the
official web vault, `tests/fixtures/official-*.json`), run the live check, and read the
`PureCrypto` changes.

### Build

`scripts/build.mjs` runs three Vite builds into `dist/<browser>/` because each entry needs a
different format: the popup is an HTML page, the background is one ES module, and the content
script is a classic IIFE. The manifest differs per browser only where it must (Chrome
`background.service_worker`, Firefox `background.scripts` and `browser_specific_settings.gecko`).
`__BROWSER__` is defined at build time for the few browser-specific branches.

## Security rules

These are not style preferences. A change that breaks one is a bug.

- Decrypted data and keys live only in background memory, and the unlocked user key in
  `storage.session`. Never plaintext in `storage.local`, IndexedDB, or logs.
- Popup and content scripts get decrypted values only on demand, for the one item the user acted
  on. The inline menu gets names and usernames, never secrets.
- Autofill happens only on a user gesture, and only for items saved for that site; anything
  else (mismatch, https item on an http page) asks first. The one exception is the opt-in,
  off-by-default `autofillOnPageLoad` setting (Bitwarden parity, asked for by Alan 2026-12-02):
  the top page's best saved login, on a secure page, into empty fields only, never a re-prompt
  item, a frame, or a one-time code (`pageLoaded` in `src/background/autofill.ts`). In frames
  ([ADR 0004](docs/adr/0004-frame-autofill.md)): a login only where the frame's own origin
  matches it; a card or address only into visible https frames from the page's own site or a
  known payment provider (`src/background/payment-frames.ts`), others ask first; each frame
  gets only the values for its own fields. The inline menu and save banner stay top-frame
  only. A "Sign in with" chain ([ADR 0007](docs/adr/0007-sign-in-with-providers.md)), started
  by a gesture on a provider login, may fill its linked provider login without a new gesture:
  only in that tab, on the provider's https domains, within 5 minutes, once per page and three
  pages per chain, never a re-prompt item; it submits only with the off-by-default
  `signInWithAutoSubmit` setting (`src/background/sign-in-chain.ts`). Re-prompt items
  need the master password again, once per open popup: the worker keeps the grant in memory for
  that popup's port only (`src/background/reprompt.ts`) and drops it on close or lock; in a
  full-view tab the grant also ends after 5 minutes. Content scripts can never hold one.
- SSH keys: the editor gets the public key and fingerprint only. A generated or imported private
  key waits in worker memory until saved or the vault locks (`src/background/ssh-keys.ts`).
- Full view ([ADR 0009](docs/adr/0009-full-view.md)): the popup's page in a tab. It has no
  current-site context and never fills; the worker refuses a fill aimed at the sender's own tab.
- `no-console` is an error in `src/`. Use `log` from `src/shared/log.ts` with short static
  messages, and never pass it vault data, keys, or passwords.
- Keep permissions minimal. Host access to the server is requested at runtime via
  `optional_host_permissions`; `privacy` only when the user turns off the browser's password
  manager. Justify any new permission in the commit message.
- The refresh token is stored encrypted with the user key.
- PIN unlock ([ADR 0005](docs/adr/0005-pin-and-biometric-unlock.md)): the PIN is stored only
  encrypted with the user key; the PIN-wrapped user key stays in `storage.session` unless the
  user chose PIN unlock across restarts. Every PIN attempt is counted before the KDF runs, and
  after five wrong ones the PIN-wrapped key is deleted until the master password is entered.
- Settings that weaken what the master password protects (setting a PIN, letting it do more,
  biometric unlock, skipping passkey verification) need it again, checked in the worker
  (`verifyPassword` in `src/background/handlers.ts`). A PIN is never enough.
- Two-step login ([ADR 0006](docs/adr/0006-two-step-login-in-tabs.md)): a login waiting for its
  second step lives in the worker and `storage.session` only (hash and stretched key, or the
  device request's keys; never the password), for at most 15 minutes. Security key and Duo
  answers count only from the tab the worker opened, on the server's own connector page.
- Biometric unlock: WebAuthn runs only in Vibepass's own extension window, never the popup or a
  page, with the vault server's host as RP id when it has one (ADR 0005); the worker sends the request over a port only that window can open, and takes the answer
  (PRF output) only in a one-shot message from that window's URL, also in a restarted worker
  (`src/background/biometric.ts`);
  the PRF output is never stored.
- Passkeys: the page script holds no secrets and only relays; the worker takes the origin from
  the message sender, checks the RP id against it, and signs. Private keys never leave the
  worker. Only trusted clicks or keys in Vibepass's prompt pick or save a passkey.
- Vault scopes ([ADR 0008](docs/adr/0008-vault-scopes.md)): items in a vault this profile
  turned off are filtered in `VaultState`, so every query, fill, and write by id misses them.
  Read items through `items`, `summary`, and `raw`; `allItems` is only for saying something is
  hidden. Not a security boundary.
- The save banner gets a submitted password from the page only when the worker says saving is
  on; it waits in worker memory (never on disk) until the user answers, and is dropped on lock.
- Ask Alan before landing anything risky: changes to crypto, the write path, or permissions.

## How to code here

- **TypeScript, strict.** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and
  `verbatimModuleSyntax` are on: use `import type` for types, and handle `undefined` from index
  access instead of asserting it away. ESLint is typescript-eslint `strictTypeChecked`;
  non-null assertions are allowed only in tests. Prefix intentionally unused names with `_`.
- **Formatting:** Prettier (single quotes, trailing commas, 100 columns), 2-space indent, LF.
  Run `npm run format` rather than hand-formatting.
- **UI:** Preact function components with hooks (`react-hooks` lint rules apply). Keyboard first:
  every action in the popup and inline menu must work without a mouse.
- **Dependencies:** pin exact versions (no `^` or `~`). Prefer no new runtime dependency; if one is
  bundled, add it to `THIRD_PARTY_NOTICES.md` with its license, and it must be GPL-3.0 compatible.
- **Comments:** explain why, not what. Short doc comments on exported types and functions, as in
  `src/shared/messages.ts`.
- **Write UI copy** in plain, calm words. Error messages say what happened and what to do.
- **Docs move with code.** Update `README.md` for user-visible behavior and `docs/PLAN.md` status
  notes when a milestone lands. Record significant decisions as a new `docs/adr/NNNN-*.md`.

## Tests and checks

Node 22.18 or newer (`.nvmrc`). Install with `npm ci`.

| Command             | What it does                                                      |
| ------------------- | ----------------------------------------------------------------- |
| `npm run check`     | Typecheck, lint, format check, and tests. Run before every commit |
| `npm run build`     | Builds `dist/chrome` and `dist/firefox` (CI runs this too)        |
| `npm test`          | Vitest only; `npx vitest run tests/<file>` for one file           |
| `npm run typecheck` | `tsc --noEmit`                                                    |
| `npm run lint`      | ESLint                                                            |
| `npm run format`    | Prettier, write mode                                              |
| `npm run dev`       | Watch build for Chrome (`dev:firefox` for Firefox)                |

CI (`.github/workflows/ci.yml`) runs `npm run check` and `npm run build` on every push to `main`
and every pull request.

Writing tests:

- Tests live in `tests/*.test.ts(x)`. `tests/setup.ts` replaces `webextension-polyfill` with an
  in-memory fake; `tests/setup-sdk.ts` loads the real SDK `.wasm` from `node_modules`.
- `tests/helpers.ts` has a fake Bitwarden server (two-step login, new-device verification,
  offline mode, revision bumps) and service builders. Use it rather than mocking `fetch` ad hoc.
- Crypto and decrypt tests run against vaults written by the official web vault
  (`tests/fixtures/official-*.json`). Never weaken them to make a change pass.
- KDF tests are slow by design (600k PBKDF2 rounds, Argon2id); the timeout is 20 s.

Live checks against a real server (need Docker and Playwright, which is not a project
dependency; Playwright is preinstalled in Claude cloud sessions). Start a local Vaultwarden, then:

```sh
# Bash: enter the disposable account password without echo or command history.
read -rs -p 'Test account password: ' VIBEPASS_TEST_PASSWORD
export VIBEPASS_TEST_PASSWORD
# For --two-factor, set VIBEPASS_TEST_TOTP_FILE to a new file in a private directory.
node scripts/dev/register-account.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/seed-vault.mjs http://127.0.0.1:8000 live@example.test \
  http://127.0.0.1:8090/login            # --two-factor on a second account tests 2FA
npm run build:chrome
node scripts/dev/live-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/inline-menu-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/write-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/org-write-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/passkey-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/form-fill-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/frame-fill-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/biometric-check.mjs http://127.0.0.1:8000 live@example.test
node scripts/dev/live-sync-check.mjs http://127.0.0.1:8000 live@example.test
# Needs port 443 (root): maps github.com and app.site.test to a local https stand-in.
node scripts/dev/sign-in-with-check.mjs http://127.0.0.1:8000 live@example.test
# Security keys need a secure origin matching the server's DOMAIN: run Vaultwarden with
# -e DOMAIN=http://localhost:8000 and use a fresh account (it turns on WebAuthn two-step login).
node scripts/dev/two-factor-check.mjs http://localhost:8000 fresh@example.test
```

See the README for the full Docker command. Vaultwarden rate-limits logins (about 10 a minute),
so wait between repeated runs (or start it with `-e LOGIN_RATELIMIT_MAX_BURST=1000`), and run
with `NO_PROXY='*'` behind a proxy. Run the live checks for changes to login, sync, unlock,
autofill, the inline menu, passkeys, or anything that writes (`write-check.mjs`, `org-write-check.mjs`,
`passkey-check.mjs`, `form-fill-check.mjs`, `frame-fill-check.mjs`, `live-sync-check.mjs`, and `sign-in-with-check.mjs` write to the vault, so only against a throwaway
server).

## Workflow

- For now Alan wants changes pushed straight to `main` (no pull request), as long as
  `npm run check` and `npm run build` pass. Ask first for risky work (crypto, vault writes,
  permissions).
- Commit messages: a short, plain summary line in the imperative or as a feature name
  ("Rank current-site matches by most specific domain"), with a body for the why when it isn't
  obvious.
