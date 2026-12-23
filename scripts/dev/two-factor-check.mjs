// Dev-only Playwright script, excluded from typecheck and lint (Playwright is not a dependency).
/**
 * Two-step login check: "log in with device" and a WebAuthn security key, through the real
 * popup and the server's own connector page, in Chromium with a virtual authenticator.
 *
 *   node scripts/dev/two-factor-check.mjs <serverUrl> <email> [screenshotDir]
 *
 * Use a fresh account from register-account.mjs on a throwaway server: the script turns on
 * WebAuthn two-step login for it. WebAuthn needs a secure origin that matches the server's
 * DOMAIN, so run Vaultwarden with DOMAIN=http://localhost:8000 and pass that URL.
 */
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';

const require = createRequire(import.meta.url);
/** @type {typeof import('playwright')} */
const { chromium } = require('playwright');

const password = process.env.VIBEPASS_TEST_PASSWORD;
const [serverUrl, email, shots] = process.argv.slice(2);
const shot = async (/** @type {import('playwright').Page} */ page, /** @type {string} */ name) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};
if (!serverUrl || !email || !password) {
  console.error('Set VIBEPASS_TEST_PASSWORD and run: two-factor-check.mjs <serverUrl> <email>');
  process.exit(2);
}
const base = serverUrl.replace(/\/+$/, '');
const root = fileURLToPath(new URL('../..', import.meta.url));
const results = /** @type {[string, boolean][]} */ ([]);
const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

// --- The "other device": an API session with the account's keys -------------------------
const { instance } = await WebAssembly.instantiate(
  await readFile(require.resolve('@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.wasm')),
  { './bitwarden_wasm_internal_bg.js': /** @type {any} */ (glue) },
);
glue.__wbg_set_wasm(instance.exports);
const pc = glue.PureCrypto;
const enc = new TextEncoder();
const b64 = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString('base64');

/** @param {string} path @param {RequestInit} [init] */
async function call(path, init = {}) {
  // Vaultwarden 1.38+ refuses logins without a client-version header.
  const headers = new Headers(init.headers);
  headers.set('Bitwarden-Client-Version', '2025.8.0');
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${String(res.status)} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const prelogin = await call('/identity/accounts/prelogin', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email }),
});
const salt = email.trim().toLowerCase();
const kdf =
  prelogin.kdf === 1
    ? {
        argon2id: {
          iterations: prelogin.kdfIterations,
          memory: prelogin.kdfMemory,
          parallelism: prelogin.kdfParallelism,
        },
      }
    : { pBKDF2: { iterations: prelogin.kdfIterations } };
const masterKey = pc.derive_kdf_material(enc.encode(password), enc.encode(salt), kdf);
const hashKey = await webcrypto.subtle.importKey('raw', masterKey, 'PBKDF2', false, ['deriveBits']);
const masterPasswordHash = b64(
  new Uint8Array(
    await webcrypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(password), iterations: 1 },
      hashKey,
      256,
    ),
  ),
);
const otherDevice = webcrypto.randomUUID();
const token = await call('/identity/connect/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'password',
    username: email,
    password: masterPasswordHash,
    scope: 'api offline_access',
    client_id: 'web',
    deviceType: '9',
    deviceIdentifier: otherDevice,
    deviceName: 'two-factor-check',
  }).toString(),
});
const json = { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' };
const userKey = pc.decrypt_user_key_with_master_password(token.Key, password, salt, kdf);

/** Approve (or deny) the newest pending auth request, as the official apps do. */
async function answerPending(/** @type {boolean} */ approve) {
  const pending = await call('/api/auth-requests/pending', { headers: json }).catch(() =>
    call('/api/auth-requests', { headers: json }),
  );
  const list = pending.data ?? pending;
  const request = list.at(-1);
  if (!request) throw new Error('No pending auth request');
  const key = pc.encapsulate_key_unsigned(userKey, Buffer.from(request.publicKey, 'base64'));
  await call(`/api/auth-requests/${request.id}`, {
    method: 'PUT',
    headers: json,
    body: JSON.stringify({
      key,
      masterPasswordHash: null,
      deviceIdentifier: otherDevice,
      requestApproved: approve,
    }),
  });
  return request;
}

// --- The extension -------------------------------------------------------------------------
const ext = await mkdtemp(join(tmpdir(), 'vibepass-ext-'));
await cp(join(root, 'dist/chrome'), ext, { recursive: true });
const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest));

const context = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), 'vp-')), {
  channel: 'chromium',
  ignoreDefaultArgs: ['--disable-extensions'],
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [worker] = context.serviceWorkers();
worker ??= await context.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;
const popupUrl = `chrome-extension://${extId}/popup/index.html`;

/** A virtual security key on a page, optionally holding an existing credential. */
async function virtualKey(/** @type {import('playwright').Page} */ page, credential) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'usb',
      hasResidentKey: false,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  if (credential) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
  return { cdp, authenticatorId };
}

const popup = await context.newPage();
await popup.setViewportSize({ width: 380, height: 560 });
try {
  // 1. Log in with device, through the popup's setup screen. Servers take device requests
  // only from browsers that logged in before, so log in with the password once first.
  await popup.goto(popupUrl);
  await popup.getByLabel('Server URL').fill(base);
  await popup.getByRole('button', { name: 'Continue' }).click();
  await popup.getByLabel('Email').fill(email);
  const offeredEarly = await popup
    .getByRole('button', { name: 'Log in with another device' })
    .isVisible({ timeout: 1500 })
    .catch(() => false);
  check('device login not offered on a new browser', !offeredEarly);
  await popup.getByLabel('Master password').fill(password);
  await popup.getByRole('button', { name: 'Log in' }).click();
  await popup.getByLabel('Search vault').waitFor();
  await popup.evaluate(() =>
    chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:logout', payload: undefined }),
  );
  await popup.goto(popupUrl);
  await popup.waitForTimeout(1500);
  if (
    await popup
      .getByLabel('Server URL')
      .isVisible({ timeout: 2000 })
      .catch(() => false)
  ) {
    await popup.getByLabel('Server URL').fill(base);
    await popup.getByRole('button', { name: 'Continue' }).click();
  }
  await popup.getByLabel('Email').fill(email);
  await popup.getByRole('button', { name: 'Log in with another device' }).click();
  const phraseEl = popup.getByLabel('Fingerprint phrase');
  await phraseEl.waitFor();
  const phrase = (await phraseEl.textContent())?.trim() ?? '';
  await shot(popup, 'device-approval');
  check('device login shows a five-word phrase', phrase.split('-').length === 5);
  const request = await answerPending(true);
  // The approving device derives the same phrase from the request's public key.
  // Bitwarden's phrase, worked out independently of the extension's code.
  const fingerprintPhrase = async (/** @type {string} */ mail, /** @type {Buffer} */ key) => {
    const words = /'([a-z -]+)'\.split/
      .exec(await readFile(join(root, 'src/crypto/wordlist.ts'), 'utf8'))[1]
      .split(' ');
    const hash = new Uint8Array(await webcrypto.subtle.digest('SHA-256', key));
    const hmac = await webcrypto.subtle.importKey(
      'raw',
      hash,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const info = Buffer.concat([Buffer.from(mail.toLowerCase()), Buffer.from([1])]);
    let n = BigInt(
      `0x${Buffer.from(await webcrypto.subtle.sign('HMAC', hmac, info)).toString('hex')}`,
    );
    const out = [];
    for (let i = 0; i < 5; i++) {
      out.push(words[Number(n % 7776n)]);
      n /= 7776n;
    }
    return out.join('-');
  };
  check(
    'phrase matches the request the other device sees',
    (await fingerprintPhrase(email, Buffer.from(request.publicKey, 'base64'))) === phrase,
  );
  await popup.getByLabel('Search vault').waitFor({ timeout: 20_000 });
  check('approved on the other device, popup logs in', true);
  await popup.evaluate(() =>
    chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:logout', payload: undefined }),
  );

  // 2. Turn on WebAuthn two-step login with a virtual key, on a page of the server's origin.
  const vaultPage = await context.newPage();
  await vaultPage.goto(`${base}/`);
  const key = await virtualKey(vaultPage);
  // Vaultwarden hands out a verification token with the current settings, then the challenge.
  const current = await call('/api/two-factor/get-webauthn', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ masterPasswordHash }),
  });
  const verify = { masterPasswordHash, userVerificationToken: current.userVerificationToken };
  const challenge = await call('/api/two-factor/get-webauthn-challenge', {
    method: 'POST',
    headers: json,
    body: JSON.stringify(verify),
  });
  const options = challenge.options ?? challenge.Options ?? challenge;
  const deviceResponse = await vaultPage.evaluate(async (o) => {
    const bytes = (/** @type {string} */ s) =>
      Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const url = (/** @type {ArrayBuffer} */ b) =>
      btoa(String.fromCharCode(...new Uint8Array(b)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const cred = /** @type {PublicKeyCredential} */ (
      await navigator.credentials.create({
        publicKey: {
          ...o,
          challenge: bytes(o.challenge),
          user: { ...o.user, id: bytes(o.user.id) },
          excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ ...c, id: bytes(c.id) })),
        },
      })
    );
    const r = /** @type {AuthenticatorAttestationResponse} */ (cred.response);
    return {
      id: cred.id,
      rawId: url(cred.rawId),
      type: cred.type,
      extensions: cred.getClientExtensionResults(),
      response: {
        AttestationObject: url(r.attestationObject),
        clientDataJson: url(r.clientDataJSON),
      },
    };
  }, options);
  await call('/api/two-factor/webauthn', {
    method: 'PUT',
    headers: json,
    body: JSON.stringify({ id: 1, name: 'Virtual key', deviceResponse, ...verify }),
  });
  const { credentials } = await key.cdp.send('WebAuthn.getCredentials', {
    authenticatorId: key.authenticatorId,
  });
  await vaultPage.close();
  check('WebAuthn two-step login turned on', credentials.length === 1);

  // 3. Log in with the master password; the popup offers the security key.
  await popup.goto(popupUrl);
  await popup.waitForTimeout(1500);
  if (
    await popup
      .getByLabel('Server URL')
      .isVisible()
      .catch(() => false)
  ) {
    await popup.getByLabel('Server URL').fill(base);
    await popup.getByRole('button', { name: 'Continue' }).click();
  }
  await popup.getByLabel('Email').fill(email);
  await popup.getByLabel('Master password').fill(password);
  await popup.getByRole('button', { name: 'Log in' }).click();
  const useKey = popup.getByRole('button', { name: 'Use security key' });
  await useKey.waitFor();
  check('popup offers the security key first', true);
  await shot(popup, 'security-key');

  // The worker opens the connector; give that tab the same key before the page asks for it.
  const tabOpened = context.waitForEvent('page');
  await useKey.click();
  const connector = await tabOpened;
  await shot(popup, 'security-key-waiting');
  await virtualKey(connector, credentials[0]);
  await connector.waitForLoadState();
  check(
    'connector page is the server’s own',
    connector.url().startsWith(`${base}/webauthn-fallback-connector.html?`),
  );
  // A reopened popup lands on the same step.
  const second = await context.newPage();
  await second.goto(popupUrl);
  await second.getByRole('button', { name: 'Use security key' }).waitFor();
  check('reopened popup is still on the security key step', true);
  await second.close();

  const closed = connector.waitForEvent('close', { timeout: 20_000 });
  // Vaultwarden adds the U2F appid extension, which Chrome refuses on plain-http origins such
  // as this test server's (real servers are https). Drop it for the test only.
  await connector.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) => {
      if (options?.publicKey?.extensions) delete options.publicKey.extensions.appid;
      return get(options);
    };
  });
  await connector.getByRole('button').first().click();
  await closed;
  check('key read on the server page; the tab closes itself', true);
  const status = /** @type {any} */ (
    await popup.evaluate(() =>
      chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:status', payload: undefined }),
    )
  ).data;
  check('logged in with the security key', status.state === 'unlocked');
} catch (error) {
  console.error(error);
  check('no unexpected errors', false);
} finally {
  await context.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${String(results.length - failed)}/${String(results.length)} passed`);
process.exit(failed ? 1 : 0);
