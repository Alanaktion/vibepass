// Dev-only Playwright script, excluded from typecheck and lint (Playwright is not a dependency).
/**
 * Live check for organization writes: drives the built Chrome extension (dist/chrome) against a
 * local Vaultwarden seeded by seed-vault.mjs (which makes the "Acme" organization), creates an
 * item in a collection, moves the seeded personal login (an older item with no key of its own,
 * with an attachment) into the organization, and changes an item's collections, all through the
 * popup. Every write is read back with Bitwarden's own cipher code from a separate login. Dev and
 * test use only; it writes to the vault, so run it against a freshly registered account.
 *
 *   node scripts/dev/org-write-check.mjs <serverUrl> <email> [screenshotDir]
 */
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAttachment } from './attachment-port.mjs';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';

const require = createRequire(import.meta.url);
/** @type {typeof import('playwright')} */
const { chromium } = require('playwright');

const password = process.env.VIBEPASS_TEST_PASSWORD;
const [serverUrl, email, shots] = process.argv.slice(2);
if (!serverUrl || !email || !password) {
  console.error('Set VIBEPASS_TEST_PASSWORD and run: write-check.mjs <serverUrl> <email>');
  process.exit(2);
}
const base = serverUrl.replace(/\/+$/, '');
const root = fileURLToPath(new URL('../..', import.meta.url));
/** Unique per run, so the check can run again on the same vault. */
const stamp = String(Date.now());
const changed = `changed-on-the-site-${stamp}`;
const results = /** @type {[string, boolean][]} */ ([]);
const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

// ---- Bitwarden's own client code, logged in separately, to read back what Vibepass wrote ----

const { instance } = await WebAssembly.instantiate(
  await readFile(require.resolve('@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.wasm')),
  { './bitwarden_wasm_internal_bg.js': /** @type {any} */ (glue) },
);
glue.__wbg_set_wasm(instance.exports);
const pc = glue.PureCrypto;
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

/** Log in like an official client and keep a token plus an unlocked SDK client. */
async function officialLogin() {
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
      deviceName: 'org-write-check',
    }).toString(),
  });
  const userKey = pc.decrypt_user_key_with_master_password(token.Key, password, salt, kdf);
  const auth = { authorization: `Bearer ${token.access_token}` };
  const sync = await call('/api/sync?excludeDomains=true', { headers: auth });
  const client = new glue.PasswordManagerClient(
    { get_access_token: () => Promise.resolve(undefined) },
    null,
    new glue.ManagedSettingsClient(),
  );
  await client.crypto().initialize_user_crypto({
    userId: sync.profile.id,
    kdfParams: kdf,
    email,
    accountCryptographicState: { V1: { private_key: sync.profile.privateKey } },
    method: { decryptedKey: { decrypted_user_key: Buffer.from(userKey).toString('base64') } },
  });
  await client.crypto().initialize_org_crypto({
    organizationKeys: new Map(
      (sync.profile.organizations ?? []).map((/** @type {any} */ o) => [o.id, o.key]),
    ),
  });
  return { auth, client, userKey };
}

const official = await officialLogin();

/** The server's current copy, decrypted by the official client code. */
async function officialRead() {
  const sync = await call('/api/sync?excludeDomains=true', { headers: official.auth });
  const views = new Map();
  for (const c of sync.ciphers) views.set(c.id, await official.client.vault().ciphers().decrypt(c));
  const folders = new Map(
    sync.folders.map((/** @type {any} */ f) => [
      f.id,
      pc.symmetric_decrypt_string(f.name, official.userKey),
    ]),
  );
  return { sync, views, folders };
}

// A second collection, so there is a choice to make.
const sync0 = await call('/api/sync?excludeDomains=true', { headers: official.auth });
const orgId = sync0.profile.organizations[0].id;
const orgKey = pc.decapsulate_key_unsigned(
  sync0.profile.organizations[0].key,
  pc.unwrap_decapsulation_key(sync0.profile.privateKey, official.userKey),
);
const design = await call(`/api/organizations/${orgId}/collections`, {
  method: 'POST',
  headers: { ...official.auth, 'content-type': 'application/json' },
  body: JSON.stringify({
    name: pc.symmetric_encrypt_string('Design', orgKey),
    groups: [],
    users: [],
  }),
});
const engineering = sync0.collections.find(
  (/** @type {any} */ c) => pc.symmetric_decrypt_string(c.name, orgKey) === 'Engineering',
).id;

const pages = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>Blank</title>');
});
await new Promise((resolve) => pages.listen(8090, '127.0.0.1', () => resolve(undefined)));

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
  permissions: ['clipboard-read', 'clipboard-write'],
});
let [worker] = context.serviceWorkers();
worker ??= await context.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;
const popupUrl = `chrome-extension://${extId}/popup/index.html`;
const popup = await context.newPage();
await popup.setViewportSize({ width: 360, height: 600 });
await popup.goto(popupUrl);

/** @returns {Promise<any>} */
const send = (/** @type {string} */ type, /** @type {unknown} */ payload) =>
  popup.evaluate(
    ([t, p]) => chrome.runtime.sendMessage({ source: 'vibepass', type: t, payload: p }),
    /** @type {const} */ ([type, payload]),
  );

try {
  await popup.getByLabel('Server URL', { exact: true }).fill(serverUrl);
  await popup.getByRole('button', { name: 'Continue' }).click();
  await popup.getByLabel('Email', { exact: true }).fill(email);
  await popup.getByLabel('Master password', { exact: true }).fill(password);
  await popup.getByRole('button', { name: 'Log in' }).click();
  await popup.getByLabel('Search vault', { exact: true }).waitFor();
  await popup.getByRole('button', { name: 'Settings' }).click();
  await popup.getByRole('button', { name: 'Vault', exact: true }).click();
  await popup.getByLabel('Let Vibepass edit my vault (new)', { exact: true }).click();
  await popup.getByRole('button', { name: 'Turn on editing' }).click();
  // Escape leaves the Vault page, then settings.
  await popup.keyboard.press('Escape');
  await popup.keyboard.press('Escape');
  await popup.getByLabel('Search vault', { exact: true }).waitFor();

  const { targets } = (await send('vault:save-targets')).data;
  check(
    'the organization is offered with both collections',
    targets.length === 1 &&
      targets[0].name === 'Acme' &&
      targets[0].collections.map((/** @type {any} */ c) => c.name).join() === 'Design,Engineering',
  );

  // New login, saved into the Design collection.
  await popup.getByRole('button', { name: 'New item' }).click();
  await popup.getByRole('menuitem', { name: 'Login' }).click();
  await popup.getByLabel('Name', { exact: true }).fill('Shared by Vibepass');
  await popup.getByLabel('Username', { exact: true }).fill('team@vibepass.test');
  await popup.getByLabel('Password', { exact: true }).fill('org-secret-1');
  await popup.getByLabel('Saved in').selectOption({ label: 'Acme' });
  await popup.getByLabel('Design', { exact: true }).check();
  if (shots) await popup.screenshot({ path: join(shots, 'new-in-org.png') });
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'org-item.png') });
  const created = (await send('vault:search', { query: 'Shared by Vibepass' })).data[0];
  let server = await officialRead();
  let raw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id);
  let view = server.views.get(created.id);
  check(
    'new organization item reads back in the official client',
    raw?.organizationId === orgId &&
      raw.collectionIds.join() === design.id &&
      Boolean(raw.key) &&
      view?.name === 'Shared by Vibepass' &&
      view.login?.password === 'org-secret-1',
  );

  // Add it to Engineering as well.
  await popup.getByRole('button', { name: 'Edit' }).click();
  check(
    'an organization item can’t leave its organization',
    await popup.getByLabel('Saved in').isDisabled(),
  );
  await popup.getByLabel('Engineering', { exact: true }).check();
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  server = await officialRead();
  raw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id);
  check(
    'collections changed on the server',
    [...raw.collectionIds].sort().join() === [design.id, engineering].sort().join() &&
      server.views.get(created.id)?.login?.password === 'org-secret-1',
  );

  // Move the seeded personal login (no item key, with an attachment) into the organization.
  await popup.keyboard.press('Escape');
  await popup.getByLabel('Search vault', { exact: true }).waitFor();
  const local = (await send('vault:search', { query: 'Local Test Site' })).data[0];
  const before = server.views.get(local.id);
  const beforeRaw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === local.id);
  await popup.getByLabel('Search vault', { exact: true }).fill('Local Test Site');
  await popup.getByText('Local Test Site', { exact: true }).first().click();
  await popup.getByRole('button', { name: 'Edit' }).click();
  await popup.getByLabel('Saved in').selectOption({ label: 'Acme' });
  await popup.getByLabel('Engineering', { exact: true }).check();
  if (shots) await popup.screenshot({ path: join(shots, 'move-picker.png') });
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Move', exact: true }).waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'move-confirm.png') });
  await popup.getByRole('button', { name: 'Move', exact: true }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  server = await officialRead();
  raw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === local.id);
  view = server.views.get(local.id);
  check('older item had no key of its own before the move', !beforeRaw.key);
  check(
    'moved item reads back the same in the official client',
    raw?.organizationId === orgId &&
      raw.collectionIds.join() === engineering &&
      Boolean(raw.key) &&
      view?.name === before.name &&
      view.login?.password === before.login?.password &&
      view.login?.totp === before.login?.totp &&
      view.fields?.[0]?.value === before.fields?.[0]?.value &&
      view.notes === before.notes &&
      raw.favorite === beforeRaw.favorite,
  );
  const meta = await call(`/api/ciphers/${local.id}/attachment/${raw.attachments[0].id}`, {
    headers: official.auth,
  });
  const file = new Uint8Array(await (await fetch(meta.url)).arrayBuffer());
  const fileKey = Buffer.from(view.attachments[0].key, 'base64');
  check(
    'moved attachment still opens',
    view.attachments[0].fileName === 'hello.txt' &&
      new TextDecoder().decode(pc.symmetric_decrypt_filedata(file, fileKey)) ===
        'hello from an attachment\n',
  );
  const opened = await readAttachment(popup, local.id, raw.attachments[0].id);
  check(
    'Vibepass opens the moved attachment',
    opened.ok && Buffer.from(opened.base64, 'base64').toString() === 'hello from an attachment\n',
  );
} catch (error) {
  // First line only: Playwright's call log can echo typed values, such as the password.
  console.error(String(error instanceof Error ? error.message : error).split('\n')[0]);
  if (shots) await popup.screenshot({ path: join(shots, 'failure.png'), fullPage: true });
  check('unexpected error', false);
} finally {
  await context.close();
  pages.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`${String(results.length - failed)}/${String(results.length)} passed`);
process.exit(failed ? 1 : 0);
