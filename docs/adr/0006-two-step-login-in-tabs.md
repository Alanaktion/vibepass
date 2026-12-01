# ADR 0006: Security keys, Duo, and log in with device

Date: 2026-12-01. Status: accepted.

## Context

Alan asked for the two-step methods Vibepass lacked: WebAuthn/FIDO2 security keys, Duo, and
Bitwarden's "log in with device". Authenticator, email, and YubiKey OTP already worked by
typing a code into the popup.

## Decisions

**The worker holds a login between steps.** After the password (or a device request), the
worker keeps a `PendingLogin` (`src/storage/pending-login.ts`) in memory and `storage.session`
for up to 15 minutes: the master password hash and stretched master key (never the password),
or the device request's RSA private key, access code, and later the user key. The popup closes
whenever the user goes to find a code, a security key prompt, or Duo, and Chrome may restart
the worker meanwhile; reopening the popup lands on the same step (`vault:pending-login`). This
also means emailed codes no longer need the password typed again. `storage.session` already
holds the unlocked user key, so this adds no new place secrets live. Start over, logout, a new
login, success, and the 15-minute limit all clear it.

**Security keys use the server's own connector page.** The server checks that the assertion's
origin is its own, so an extension page can't read the key, even with the server host as RP id
(the origin would be `chrome-extension://`). Every Bitwarden web vault, and Vaultwarden's
bundled one, serves `webauthn-fallback-connector.html` for this: the worker opens it in a tab
with the server's challenge (Bitwarden's v2 parameters), the page reads the key and posts
`{ command: 'webAuthnResult', data, remember }` to its own window, and our content script
forwards it. The iframe connector would keep everything in one window, but servers send
`frame-ancestors` that allow only Bitwarden's own extension ids. The worker accepts the answer
only from the tab it opened, from that tab's top frame, on the server's connector URL. The
passkey stand-in steps aside on connector pages and whenever no account is logged in, so the
browser's own prompt reads the key.

**Duo uses the Universal Prompt redirect.** The worker opens Duo's `AuthUrl` (checked the way
Bitwarden's redirect connector checks it: https, `api-*.duosecurity.com` or `duofederal.com`,
`/oauth/v1/authorize`, no credentials or port) and watches that tab with `tabs.onUpdated`.
When Duo sends it back to the server's `duo-redirect-connector.html?code=…&state=…`, the token
is `code|state`. Host permission for the server is enough to see that URL; no `tabs`
permission. The old iframe Duo prompt (no `AuthUrl`) gets a clear error.

After a tab finishes, the worker closes it and opens the popup (Chrome; Firefox only allows
that on a user gesture, so the user clicks the icon). A refused answer stays on the step with
the error.

**Log in with device follows Bitwarden's flow.** The SDK makes a one-time RSA key pair and
later decrypts the user key the approving device encrypted to it
(`decapsulate_key_unsigned`). The fingerprint phrase is Bitwarden's: SHA-256 of the public key,
HKDF-Expand with the lowercased email, five words from the EFF long list in Bitwarden's order
(`src/crypto/wordlist.ts`, taken from the official web vault build). The popup polls every
3 seconds while open instead of joining the anonymous SignalR hub, the same trade-off as sync.
Servers (Bitwarden and Vaultwarden alike) only take requests from a device identifier that
logged in before, so the popup offers it only when `/api/devices/knowndevice` says so; this
needed the install's device id to be made race-free.

## Consequences

- `scripts/dev/two-factor-check.mjs` runs device login and a security key end to end against
  Vaultwarden with Chrome's virtual authenticator (10 of 10 on 1.37.5). Duo is covered by unit
  tests only: it needs a Duo account.
- Not done: Bitwarden's admin approval and trusted-device (SSO) flows, which build on the same
  auth requests; logging in with a passkey instead of the password.
