// Dev-only Playwright script, excluded from typecheck and lint (Playwright is not a dependency).
/**
 * Live sync check: logs the built Chrome extension (dist/chrome) in to a local server, then
 * changes the vault from a second "device" over the API and times how long the extension takes
 * to show it, with no popup sync and no poll. Also stops the service worker and checks that
 * the hub reconnects when it wakes. Writes to the vault (moves one item to the trash and back),
 * so use a throwaway account seeded by seed-vault.mjs.
 *
 *   node scripts/dev/live-sync-check.mjs <serverUrl> <email>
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
const [serverUrl, email] = process.argv.slice(2);
if (!serverUrl || !email || !password) {
  console.error('Set VIBEPASS_TEST_PASSWORD and run: live-sync-check.mjs <serverUrl> <email>');
  process.exit(2);
}
const base = serverUrl.replace(/\/+$/, '');
const root = fileURLToPath(new URL('../..', import.meta.url));
const results = /** @type {[string, boolean][]} */ ([]);
const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

// ---- A second device: logs in over the API and changes the vault ----

const { instance } = await WebAssembly.instantiate(
  await readFile(require.resolve('@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.wasm')),
  { './bitwarden_wasm_internal_bg.js': /** @type {any} */ (glue) },
);
glue.__wbg_set_wasm(instance.exports);
const enc = new TextEncoder();

/** @param {string} path @param {RequestInit} [init] */
async function call(path, init = {}) {
  // Vaultwarden 1.38+ refuses logins without a client-version header.
  const headers = new Headers(init.headers);
  headers.set('Bitwarden-Client-Version', '2025.8.0');
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${String(res.status)}`);
  return text ? JSON.parse(text) : null;
}

async function otherDevice() {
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
  const masterKey = glue.PureCrypto.derive_kdf_material(
    enc.encode(password),
    enc.encode(salt),
    kdf,
  );
  const hashKey = await webcrypto.subtle.importKey('raw', masterKey, 'PBKDF2', false, [
    'deriveBits',
  ]);
  const hash = Buffer.from(
    await webcrypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(password), iterations: 1 },
      hashKey,
      256,
    ),
  ).toString('base64');
  const token = await call('/identity/connect/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username: email,
      password: hash,
      scope: 'api offline_access',
      client_id: 'web',
      deviceType: '9',
      deviceIdentifier: webcrypto.randomUUID(),
      deviceName: 'live-sync-check',
    }).toString(),
  });
  return { authorization: `Bearer ${token.access_token}` };
}

const auth = await otherDevice();
const sync = await call('/api/sync?excludeDomains=true', { headers: auth });
const target = sync.ciphers.find((/** @type {any} */ c) => !c.deletedDate && !c.organizationId);
if (!target) throw new Error('Seed the vault first');

// ---- The extension ----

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
const popup = await context.newPage();
await popup.goto(`chrome-extension://${extId}/popup/index.html`);

// Record the worker's status broadcasts, which is how an open popup sees changes.
await popup.evaluate(() => {
  /** @type {any} */ (window).statuses = [];
  chrome.runtime.onMessage.addListener((/** @type {any} */ m) => {
    if (m?.type === 'event:status')
      /** @type {any} */ (window).statuses.push({ at: Date.now(), ...m.payload });
  });
});

/** Wait for a broadcast status with `field` equal to `value`, after `since`. Returns ms, or null. */
async function waitForStatus(
  /** @type {[string, unknown]} */ test,
  /** @type {number} */ since,
  timeout = 15_000,
) {
  try {
    const at = await popup.waitForFunction(
      ([t, s]) => {
        const hit = /** @type {any} */ (window).statuses.find(
          (/** @type {any} */ x) => x.at >= s && x[t[0]] === t[1],
        );
        return hit?.at;
      },
      /** @type {const} */ ([test, since]),
      { timeout, polling: 50 },
    );
    return /** @type {number} */ (await at.jsonValue()) - since;
  } catch {
    return null;
  }
}

try {
  await popup.getByLabel('Server URL').fill(serverUrl);
  await popup.getByRole('button', { name: 'Continue' }).click();
  await popup.getByLabel('Email').fill(email);
  await popup.getByLabel('Master password').fill(password);
  await popup.getByRole('button', { name: 'Log in' }).click();
  await popup.getByLabel('Search vault').waitFor();
  const connected = await waitForStatus(['liveSync', true], 0);
  check('connects to the notifications hub after login', connected !== null);
  const before = /** @type {any} */ (
    await popup.evaluate(() =>
      chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:status' }),
    )
  ).data.itemCount;

  let start = Date.now();
  await call(`/api/ciphers/${target.id}/delete`, { method: 'PUT', headers: auth });
  let ms = await waitForStatus(['itemCount', before - 1], start);
  check(`trashing on another device shows up (${String(ms)} ms)`, ms !== null && ms < 5_000);

  start = Date.now();
  await call(`/api/ciphers/${target.id}/restore`, { method: 'PUT', headers: auth });
  ms = await waitForStatus(['itemCount', before], start);
  check(`restoring on another device shows up (${String(ms)} ms)`, ms !== null && ms < 5_000);

  // Stop the worker, as Chrome does to idle MV3 workers; the next event restarts it.
  const cdp = await context.newCDPSession(popup);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await new Promise((r) => setTimeout(r, 1_000));
  await popup.reload();
  await popup.evaluate(() => {
    /** @type {any} */ (window).statuses = [];
    chrome.runtime.onMessage.addListener((/** @type {any} */ m) => {
      if (m?.type === 'event:status')
        /** @type {any} */ (window).statuses.push({ at: Date.now(), ...m.payload });
    });
  });
  // Any message wakes the worker; it restores the unlocked session and reconnects.
  const woke = /** @type {any} */ (
    await popup.evaluate(() =>
      chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:status' }),
    )
  ).data;
  check('worker restarted still unlocked', woke.state === 'unlocked');
  const reconnected = await popup
    .waitForFunction(
      async () =>
        (await chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:status' })).data
          .liveSync === true,
      undefined,
      { timeout: 15_000, polling: 200 },
    )
    .catch(() => null);
  check('hub reconnects after a worker restart', reconnected !== null);
  // Skip the popup-open sync window so only a push can explain the change.
  start = Date.now();
  await call(`/api/ciphers/${target.id}/delete`, { method: 'PUT', headers: auth });
  ms = await waitForStatus(['itemCount', before - 1], start);
  check(`changes arrive after the restart (${String(ms)} ms)`, ms !== null && ms < 5_000);
  await call(`/api/ciphers/${target.id}/restore`, { method: 'PUT', headers: auth });

  await popup.evaluate(() =>
    chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:lock' }),
  );
  const locked = /** @type {any} */ (
    await popup.evaluate(() =>
      chrome.runtime.sendMessage({ source: 'vibepass', type: 'vault:status' }),
    )
  ).data;
  check('locking reports live sync off', locked.liveSync === false);
} finally {
  await context.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${String(results.length - failed)}/${String(results.length)} passed`);
process.exit(failed ? 1 : 0);
