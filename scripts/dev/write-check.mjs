// Dev-only Playwright script, excluded from typecheck and lint (Playwright is not a dependency).
/**
 * Live check for Phase 2 writes: drives the built Chrome extension (dist/chrome) against a local
 * Vaultwarden seeded by seed-vault.mjs, with real mouse and keyboard input, then reads every
 * write back with Bitwarden's own cipher code (the SDK's CiphersClient, which the official
 * clients use) from a separate login, so "the official clients see the same thing" is checked
 * against a real server, not just in unit tests. Dev and test use only; it writes to the vault.
 *
 *   node scripts/dev/write-check.mjs <serverUrl> <email> [screenshotDir] [--personal]
 *     [--partial-broken]
 *
 * --personal: the vault was seeded without the organization item and attachment
 * (license-free self-hosted Bitwarden), so those sections are skipped.
 * --partial-broken: the server fails PUT /ciphers/{id}/partial (Bitwarden Lite on SQLite;
 * see docs/PLAN.md), so moving/favoriting is expected to report that server error and
 * leave the item unchanged instead of succeeding.
 *
 * The page server listens on 127.0.0.1:8090, which is what seed-vault.mjs saved the logins for.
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
const personal = process.argv.includes('--personal');
const partialBroken = process.argv.includes('--partial-broken');
const [serverUrl, email, shots] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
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
      deviceName: 'write-check',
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

// ---- Local pages ----

const PAGE_STYLE =
  '<style>body{font:15px system-ui;margin:40px}input{display:block;margin:6px 0 12px;padding:6px}</style>';
const SIGNUP = `<!doctype html><title>Sign up</title>${PAGE_STYLE}
<h1>Create an account</h1>
<form method="post" action="/welcome">
<label>Username <input id="u" name="username"></label>
<label>Password <input id="a" name="password" type="password"></label>
<label>Confirm password <input id="b" name="confirm" type="password"></label>
<button id="go">Create account</button></form>`;
const LOGIN = `<!doctype html><title>Sign in</title>${PAGE_STYLE}
<form method="post" action="/welcome">
<label>Email <input id="u" name="email" type="email" autocomplete="username"></label>
<label>Password <input id="p" name="password" type="password" autocomplete="current-password"></label>
<button id="go">Sign in</button></form>`;
const WELCOME = `<!doctype html><title>Welcome</title>${PAGE_STYLE}<h1>Welcome</h1><p>Signed in.</p>`;
const pages = createServer((req, res) => {
  if (req.method === 'POST') {
    req.resume();
    res.writeHead(303, { location: '/welcome' });
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  const url = req.url ?? '';
  res.end(url.startsWith('/signup') ? SIGNUP : url.startsWith('/login') ? LOGIN : WELCOME);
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

  // Writes are off until the user turns them on.
  const off = await send('folder:create', { name: 'Nope' });
  check('writes refused while editing is off', off.code === 'writes-off');
  await popup.getByRole('button', { name: 'Settings' }).click();
  await popup.getByRole('button', { name: 'Vault', exact: true }).click();
  await popup.getByLabel('Let Vibepass edit my vault (new)', { exact: true }).click();
  await popup.getByRole('button', { name: 'Turn on editing' }).click();
  await popup.waitForFunction(() => true);
  check('editing turned on in settings', (await send('settings:get')).data.allowEdits === true);
  // Escape leaves the Vault page, then settings.
  await popup.keyboard.press('Escape');
  await popup.keyboard.press('Escape');

  // New login through the popup, with a generated password.
  await popup.getByRole('button', { name: 'New item' }).click();
  await popup.getByRole('menuitem', { name: 'Login' }).click();
  await popup.getByLabel('Name', { exact: true }).fill('Created by Vibepass');
  await popup.getByLabel('Username', { exact: true }).fill('new-user@example.test');
  await popup.getByRole('button', { name: 'Generate a password' }).click();
  await popup.getByLabel('One-time password key', { exact: true }).fill('JBSWY3DPEHPK3PXP');
  // The popup page is its own active tab here, so no website is filled in for us.
  await popup.getByRole('button', { name: 'Add website' }).click();
  await popup.getByLabel('Website 1', { exact: true }).fill('https://created.example.test/login');
  await popup.getByLabel('Notes', { exact: true }).fill('Notes with ünïcødé ✓');
  await popup.getByRole('button', { name: 'Add field' }).click();
  await popup.getByLabel('Field 1 name', { exact: true }).fill('PIN');
  await popup.getByLabel('Field 1 type', { exact: true }).selectOption({ label: 'Hidden' });
  await popup.getByLabel('Field 1 value', { exact: true }).fill('4321');
  await popup.keyboard.press('Control+s');
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  const created = (await send('vault:search', { query: 'Created by Vibepass' })).data[0];
  const generated = (await send('vault:reveal', { id: created.id, fieldId: 'login.password' }))
    .data;
  let server = await officialRead();
  let view = server.views.get(created.id);
  check(
    'new login reads back in the official client',
    view?.name === 'Created by Vibepass' &&
      view.login?.username === 'new-user@example.test' &&
      view.login?.password === generated &&
      generated.length === 20 &&
      view.login?.totp === 'JBSWY3DPEHPK3PXP' &&
      view.login?.uris?.[0]?.uri === 'https://created.example.test/login' &&
      view.notes === 'Notes with ünïcødé ✓' &&
      view.fields?.[0]?.name === 'PIN' &&
      view.fields?.[0]?.value === '4321' &&
      view.fields?.[0]?.type === 1 &&
      Boolean(server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id)?.key),
  );

  // Edit the password in the popup: the old one goes to the password history.
  await popup.getByRole('button', { name: 'Edit' }).click();
  await popup.getByLabel('Password', { exact: true }).fill('a new password 1');
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  server = await officialRead();
  view = server.views.get(created.id);
  check(
    'edit keeps the old password in history',
    view?.login?.password === 'a new password 1' &&
      view.passwordHistory?.[0]?.password === generated,
  );

  // A new card through the popup, with the master password re-prompt on.
  await popup.keyboard.press('Escape');
  await popup.getByLabel('Search vault', { exact: true }).waitFor();
  await popup.getByRole('button', { name: 'New item' }).click();
  await popup.getByRole('menuitem', { name: 'Card' }).click();
  await popup.getByLabel('Name', { exact: true }).fill('Vibepass card');
  await popup.getByLabel('Cardholder name', { exact: true }).fill('Alice Example');
  await popup.getByLabel('Number', { exact: true }).fill('5555 5555 5555 4444');
  await popup.getByLabel('Expiration month', { exact: true }).selectOption('7');
  await popup.getByLabel('Expiration year', { exact: true }).fill('31');
  await popup.getByLabel('Security code', { exact: true }).fill('321');
  await popup.getByLabel('Ask for my master password before showing or filling').check();
  if (shots) await popup.screenshot({ path: join(shots, 'card-edit.png') });
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('dialog', { name: 'Master password required' }).waitFor({ timeout: 3000 });
  // Opening the new protected item asks once.
  await popup.getByLabel('Master password', { exact: true }).fill(password);
  await popup.getByRole('button', { name: 'Continue' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  const card = (await send('vault:search', { query: 'Vibepass card' })).data[0];
  server = await officialRead();
  view = server.views.get(card.id);
  check(
    'new card reads back in the official client',
    view?.type === 3 &&
      view.reprompt === 1 &&
      view.card?.cardholderName === 'Alice Example' &&
      view.card.brand === 'Mastercard' &&
      view.card.number === '5555555555554444' &&
      view.card.expMonth === '7' &&
      view.card.expYear === '2031' &&
      view.card.code === '321',
  );

  // The same popup reveals, copies, and edits the protected card without asking again.
  await popup.getByRole('button', { name: 'Reveal Number' }).click();
  await popup.getByText('5555555555554444').waitFor({ timeout: 3000 });
  await popup.getByRole('button', { name: 'Edit' }).click();
  await popup.getByLabel('Security code', { exact: true }).fill('654');
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  check(
    'protected card: asked once, then not again while the popup is open',
    (await popup.getByRole('dialog', { name: 'Master password required' }).count()) === 0,
  );
  server = await officialRead();
  check('card edit saved', server.views.get(card.id)?.card?.code === '654');

  // A new popup is a new session: it asks again.
  await popup.reload();
  await popup.getByLabel('Search vault', { exact: true }).waitFor();
  const asked = await send('vault:item', { id: card.id });
  check('a reopened popup asks again', asked.code === 'reprompt-required');

  // A new identity through the popup.
  await popup.getByRole('button', { name: 'New item' }).click();
  await popup.getByRole('menuitem', { name: 'Identity' }).click();
  await popup.getByLabel('Name', { exact: true }).fill('Vibepass identity');
  await popup.getByLabel('Title', { exact: true }).selectOption('Dr');
  await popup.getByLabel('First name', { exact: true }).fill('Alice');
  await popup.getByLabel('Last name', { exact: true }).fill('Exämple');
  await popup.getByLabel('Email', { exact: true }).fill('alice@example.test');
  await popup.getByLabel('Address line 1', { exact: true }).fill('1 Main St');
  await popup.getByLabel('City or town', { exact: true }).fill('Springfield');
  await popup.getByLabel('Postal code', { exact: true }).fill('97477');
  await popup.getByLabel('Passport number', { exact: true }).fill('X1234567');
  if (shots) await popup.screenshot({ path: join(shots, 'identity-edit.png'), fullPage: true });
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'identity-view.png'), fullPage: true });
  const identity = (await send('vault:search', { query: 'Vibepass identity' })).data[0];
  server = await officialRead();
  view = server.views.get(identity.id);
  check(
    'new identity reads back in the official client',
    view?.type === 4 &&
      view.identity?.title === 'Dr' &&
      view.identity.firstName === 'Alice' &&
      view.identity.lastName === 'Exämple' &&
      view.identity.email === 'alice@example.test' &&
      view.identity.address1 === '1 Main St' &&
      view.identity.city === 'Springfield' &&
      view.identity.postalCode === '97477' &&
      view.identity.passportNumber === 'X1234567' &&
      view.identity.ssn == null,
  );
  await popup.keyboard.press('Escape');

  // A new SSH key through the popup: generated in the worker, its private key never shown.
  await popup.getByRole('button', { name: 'New item' }).click();
  await popup.getByRole('menuitem', { name: 'SSH key' }).click();
  await popup.getByLabel('Name', { exact: true }).fill('Vibepass SSH key');
  if (shots) await popup.screenshot({ path: join(shots, 'ssh-new.png'), fullPage: true });
  await popup.getByRole('button', { name: 'Generate' }).click();
  await popup.getByText('SHA256:').waitFor();
  const madeFingerprint = await popup.getByText('SHA256:').textContent();
  const editorHtml = await popup.content();
  if (shots) await popup.screenshot({ path: join(shots, 'ssh-generated.png'), fullPage: true });
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  const ssh = (await send('vault:search', { query: 'Vibepass SSH key' })).data[0];
  server = await officialRead();
  view = server.views.get(ssh.id);
  const madeKey = view?.sshKey;
  check(
    'new SSH key reads back in the official client',
    view?.type === 5 &&
      madeKey?.fingerprint === madeFingerprint &&
      madeKey.publicKey.startsWith('ssh-ed25519 ') &&
      glue.import_ssh_key(madeKey.privateKey).publicKey === madeKey.publicKey &&
      !editorHtml.includes('PRIVATE KEY'),
  );
  await popup.getByRole('button', { name: 'Reveal Private key' }).click();
  await popup.getByText('BEGIN OPENSSH PRIVATE KEY').waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'ssh-revealed.png'), fullPage: true });

  // Replacing it with an imported key, pasted into the editor.
  const importable = glue.generate_ssh_key('Ed25519');
  await popup.getByRole('button', { name: 'Edit' }).click();
  await popup.getByRole('button', { name: 'Replace key' }).click();
  await popup.getByRole('button', { name: 'Import a private key' }).click();
  await popup.getByLabel('Private key').fill('not a key');
  await popup.getByRole('button', { name: 'Import', exact: true }).click();
  await popup.getByText('isn’t a private key').waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'ssh-import.png'), fullPage: true });
  await popup.getByLabel('Private key').fill(importable.privateKey);
  await popup.getByText(importable.fingerprint).waitFor();
  if (shots) await popup.screenshot({ path: join(shots, 'ssh-replaced.png'), fullPage: true });
  await popup.getByLabel('Notes', { exact: true }).fill('imported');
  await popup.getByRole('button', { name: 'Save' }).click();
  await popup.getByRole('button', { name: 'Edit' }).waitFor();
  server = await officialRead();
  view = server.views.get(ssh.id);
  check(
    'edited SSH key reads back in the official client',
    view?.notes === 'imported' &&
      view.sshKey?.fingerprint === importable.fingerprint &&
      view.sshKey.publicKey === importable.publicKey &&
      view.sshKey.privateKey === importable.privateKey,
  );
  await send('vault:sync');
  check(
    'SSH key is still in the vault after a sync',
    (await send('vault:search', { query: 'Vibepass SSH key' })).data[0]?.id === ssh.id,
  );
  await popup.keyboard.press('Escape');

  // Editing a seeded login with a custom field and TOTP (and, unless --personal, an
  // attachment) keeps all of them.
  const local = (await send('vault:search', { query: 'Local Test Site' })).data[0];
  const before = server.views.get(local.id);
  const editable = (await send('vault:edit', { id: local.id })).data;
  editable.draft.notes = 'edited by Vibepass';
  const saved = await send('vault:save', {
    id: local.id,
    draft: editable.draft,
    revisionDate: editable.revisionDate,
  });
  server = await officialRead();
  const after = server.views.get(local.id);
  check(
    personal
      ? 'edit keeps custom fields and TOTP'
      : 'edit keeps attachments, custom fields, and TOTP',
    saved.ok &&
      after?.notes === 'edited by Vibepass' &&
      after.attachments?.length === before.attachments?.length &&
      after.attachments?.[0]?.fileName === before.attachments?.[0]?.fileName &&
      JSON.stringify(after.fields) === JSON.stringify(before.fields) &&
      after.login?.totp === before.login?.totp &&
      after.login?.password === before.login?.password,
  );
  if (!personal) {
    const detail = (await send('vault:item', { id: local.id })).data;
    const file = await readAttachment(popup, local.id, detail.attachments[0]?.id);
    check(
      'attachment still decrypts after the edit',
      Buffer.from(file?.base64 ?? '', 'base64').toString() === 'hello from an attachment\n',
    );

    // Attachments, in the full view (where the file picker works in every browser). The big file is
    // over the 64 MB limit on extension messages.
    const dir = await mkdtemp(join(tmpdir(), 'vp-files-'));
    const big = Buffer.alloc(70 * 1024 * 1024, 'vibepass ');
    await writeFile(join(dir, 'big.bin'), big);
    const full = await context.newPage();
    await full.goto(`${popupUrl}?full=1&view=edit&id=${local.id}`);
    /** Pick a file: a path, or content for names the container's locale can't put on disk. */
    const attach = async (/** @type {any} */ file) => {
      const chooser = full.waitForEvent('filechooser');
      await full.getByRole('button', { name: 'Add file' }).click();
      await (await chooser).setFiles(file);
    };
    await full.getByLabel('Notes', { exact: true }).fill('typed before the upload');
    await attach({
      name: 'Tax ünïcode.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(`attached ${stamp}`),
    });
    await full.getByRole('button', { name: 'Delete Tax ünïcode.txt' }).waitFor();
    /** The attachment's content as an official client reads it. @param {string} name */
    const officialFile = async (name) => {
      server = await officialRead();
      const found = server.views
        .get(local.id)
        ?.attachments?.find((/** @type {any} */ a) => a.fileName === name);
      if (!found) return null;
      const meta = await call(`/api/ciphers/${local.id}/attachment/${found.id}`, {
        headers: official.auth,
      });
      const data = new Uint8Array(await (await fetch(meta.url)).arrayBuffer());
      const key = Buffer.from(found.key, 'base64');
      return { id: found.id, plain: Buffer.from(pc.symmetric_decrypt_filedata(data, key)) };
    };
    const small = await officialFile('Tax ünïcode.txt');
    check(
      'added attachment reads back in the official client',
      small?.plain.toString() === `attached ${stamp}`,
    );
    const smallAgain = await readAttachment(popup, local.id, small?.id ?? '');
    check(
      'Vibepass downloads the added attachment',
      Buffer.from(smallAgain.base64, 'base64').toString() === `attached ${stamp}`,
    );

    // Record the progress texts, and stop the first try on the way.
    await full.evaluate(() => {
      const seen = /** @type {string[]} */ ([]);
      Object.assign(window, { seen });
      new MutationObserver(() => {
        const text = document.querySelector('.upload .small')?.textContent;
        if (text && seen.at(-1) !== text) seen.push(text);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await attach(join(dir, 'big.bin'));
    if (shots) await full.screenshot({ path: join(shots, 'attachment-upload.png') });
    await full.getByRole('button', { name: 'Stop' }).click();
    await full.getByRole('button', { name: 'Add file' }).waitFor();
    await full.waitForTimeout(1500);
    check('a stopped upload leaves nothing behind', (await officialFile('big.bin')) === null);
    await attach(join(dir, 'big.bin'));
    await full.getByRole('button', { name: 'Delete big.bin' }).waitFor({ timeout: 60_000 });
    const seen = await full.evaluate(() => /** @type {any} */ (window).seen);
    check(
      'the upload shows progress',
      seen.some((/** @type {string} */ t) => /^Uploading… [1-9]\d?%$/.test(t)),
    );
    const bigFile = await officialFile('big.bin');
    check('a 70 MB attachment reads back', bigFile?.plain.equals(big) === true);
    if (shots) await full.screenshot({ path: join(shots, 'attachments.png') });

    // Download it from the item, through the browser.
    const reader = await context.newPage();
    await reader.goto(`${popupUrl}?full=1&view=item&id=${local.id}`);
    const downloading = reader.waitForEvent('download', { timeout: 60_000 });
    await reader.getByRole('button', { name: 'Download big.bin' }).click();
    const downloaded = await readFile(await (await downloading).path());
    check('a 70 MB attachment downloads', downloaded.equals(big));
    await reader.close();

    // Delete both; the edit typed before the uploads still saves, with no conflict.
    for (const name of ['big.bin', 'Tax ünïcode.txt']) {
      await full.getByRole('button', { name: `Delete ${name}` }).click();
      await full.getByRole('button', { name: 'Delete file' }).click();
      await full.getByRole('button', { name: `Delete ${name}` }).waitFor({ state: 'detached' });
    }
    await full.getByRole('button', { name: 'Save', exact: true }).click();
    await full.getByRole('button', { name: 'Edit', exact: true }).waitFor();
    server = await officialRead();
    const kept = server.views.get(local.id);
    check(
      'deleted attachments are gone, and the open edit saved',
      kept?.notes === 'typed before the upload' &&
        kept.attachments?.length === 1 &&
        kept.attachments[0].fileName === 'hello.txt',
    );
    await full.close();

    // An organization item, encrypted with the organization key.
    const wiki = (await send('vault:search', { query: 'Team Wiki' })).data[0];
    const wikiEdit = (await send('vault:edit', { id: wiki.id })).data;
    wikiEdit.draft.name = 'Team Wiki (edited)';
    const wikiSaved = await send('vault:save', {
      id: wiki.id,
      draft: wikiEdit.draft,
      revisionDate: wikiEdit.revisionDate,
    });
    server = await officialRead();
    check(
      'organization item edit reads back in the official client',
      wikiSaved.ok &&
        server.views.get(wiki.id)?.name === 'Team Wiki (edited)' &&
        server.views.get(wiki.id)?.login?.password === 'team-secret-1',
    );

    // The same item's collections, from the item view (issue #5): add one, then leave the other.
    const wikiRaw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === wiki.id);
    const orgKey = pc.decapsulate_key_unsigned(
      server.sync.profile.organizations[0].key,
      pc.unwrap_decapsulation_key(server.sync.profile.privateKey, official.userKey),
    );
    const extraName = `Extra ${stamp}`;
    const extra = await call(`/api/organizations/${wikiRaw.organizationId}/collections`, {
      method: 'POST',
      headers: { ...official.auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: pc.symmetric_encrypt_string(extraName, orgKey),
        groups: [],
        users: [],
      }),
    });
    await send('vault:sync', undefined);
    await popup.reload();
    await popup.getByLabel('Search vault', { exact: true }).fill('Team Wiki (edited)');
    await popup.getByText('Team Wiki (edited)', { exact: true }).first().click();
    await popup.getByRole('button', { name: 'Change collections' }).click();
    await popup.getByLabel(extraName, { exact: true }).check();
    if (shots) await popup.screenshot({ path: join(shots, 'collections.png') });
    await popup.getByRole('button', { name: 'Save', exact: true }).click();
    await popup.getByText('Collections changed').waitFor();
    server = await officialRead();
    const inBoth = server.sync.ciphers.find((/** @type {any} */ c) => c.id === wiki.id);
    check(
      'item added to a second collection',
      [...inBoth.collectionIds].sort().join() ===
        [...wikiRaw.collectionIds, extra.id].sort().join() && inBoth.name === wikiRaw.name,
    );
    await popup.getByRole('button', { name: 'Change collections' }).click();
    await popup.getByLabel('Engineering', { exact: true }).uncheck();
    await popup.getByRole('button', { name: 'Save', exact: true }).click();
    await popup.getByText(`Acme · ${extraName}`, { exact: true }).waitFor();
    server = await officialRead();
    const inExtra = server.sync.ciphers.find((/** @type {any} */ c) => c.id === wiki.id);
    check(
      'item removed from its first collection, and still opens',
      inExtra.collectionIds.join() === extra.id &&
        server.views.get(wiki.id)?.login?.password === 'team-secret-1',
    );
    const none = await send('vault:set-collections', { id: wiki.id, collectionIds: [] });
    check('the last collection can’t be removed', /at least one collection/.test(none.error));
    await popup.getByRole('button', { name: 'Back' }).click();
  }

  // Another client changes the item; saving the stale copy is a conflict, then overwrite works.
  const stale = (await send('vault:edit', { id: created.id })).data;
  const raw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id);
  // Both servers allow a second of slack between revisions before they call a copy stale.
  await new Promise((r) => setTimeout(r, 2000));
  const other = { ...raw, favorite: !raw.favorite, lastKnownRevisionDate: raw.revisionDate };
  delete other.attachments;
  other.encryptedFor = server.sync.profile.id;
  await call(`/api/ciphers/${created.id}`, {
    method: 'PUT',
    headers: { ...official.auth, 'content-type': 'application/json' },
    body: JSON.stringify(other),
  });
  stale.draft.name = 'Mine wins';
  const conflict = await send('vault:save', {
    id: created.id,
    draft: stale.draft,
    revisionDate: stale.revisionDate,
  });
  const overwrite = await send('vault:save', {
    id: created.id,
    draft: stale.draft,
    revisionDate: stale.revisionDate,
    overwrite: true,
  });
  server = await officialRead();
  check(
    'server conflict is reported, and overwrite saves',
    conflict.code === 'conflict' &&
      overwrite.ok &&
      server.views.get(created.id)?.name === 'Mine wins',
  );

  // Folders and moving items.
  const folder = (await send('folder:create', { name: 'Vibepass folder' })).data;
  const organized = await send('vault:organize', {
    id: created.id,
    folderId: folder.id,
    favorite: true,
  });
  await send('folder:rename', { id: folder.id, name: 'Renamed folder' });
  server = await officialRead();
  const movedRaw = server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id);
  if (partialBroken) {
    // Bitwarden Lite on SQLite fails the partial update behind organize (UpdatePartialAsync
    // without SQL Server), so the move reports the server error and the item stays put;
    // folder writes themselves still work. If organize ever succeeds here, the server
    // fixed partial updates and this flag should come off.
    console.log(
      organized.ok
        ? 'organize unexpectedly succeeded; --partial-broken may no longer be needed'
        : `organize error (expected): ${String(organized.error)}`,
    );
    check(
      'folder create and rename; move refused by the known partial-update failure',
      organized.ok === false &&
        typeof organized.error === 'string' &&
        organized.error.length > 0 &&
        server.folders.get(folder.id) === 'Renamed folder' &&
        movedRaw?.folderId !== folder.id &&
        movedRaw?.favorite !== true,
    );
  } else {
    check(
      'folder create, rename, and move',
      server.folders.get(folder.id) === 'Renamed folder' &&
        movedRaw.folderId === folder.id &&
        movedRaw.favorite === true,
    );
  }
  await send('folder:delete', { id: folder.id });
  server = await officialRead();
  check(
    'deleting a folder keeps its items',
    !server.folders.has(folder.id) && server.views.has(created.id),
  );

  // Trash, restore, delete for good.
  await send('vault:trash-item', { id: created.id });
  server = await officialRead();
  const trashed = server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id);
  const trashList = (await send('vault:trash')).data;
  check(
    'move to trash',
    Boolean(trashed?.deletedDate) && trashList.some((/** @type {any} */ t) => t.id === created.id),
  );
  await send('vault:restore', { id: created.id });
  server = await officialRead();
  check(
    'restore from trash',
    !server.sync.ciphers.find((/** @type {any} */ c) => c.id === created.id)?.deletedDate,
  );
  await send('vault:trash-item', { id: created.id });
  await send('vault:delete-forever', { id: created.id });
  server = await officialRead();
  check('delete for good', !server.views.has(created.id));

  // Sign up on a page: the inline menu suggests a password, the banner saves the login.
  const site = await context.newPage();
  await site.setViewportSize({ width: 900, height: 600 });
  await site.goto('http://127.0.0.1:8090/signup');
  await site.click('#u');
  await site.keyboard.type(`signup-${stamp}`);
  // The username field shows saved logins for the site; Tab moves on, as a user would.
  await site.keyboard.press('Tab');
  await site.waitForTimeout(750);
  await site.keyboard.press('ArrowDown');
  await site.keyboard.press('Enter');
  await site.waitForTimeout(400);
  const [a, b] = await site.evaluate(() => [
    /** @type {HTMLInputElement} */ (document.getElementById('a')).value,
    /** @type {HTMLInputElement} */ (document.getElementById('b')).value,
  ]);
  check('sign-up field gets a generated password, confirm too', a.length >= 12 && a === b);
  const history = (await send('generator:history')).data;
  check('generated password is in the history', history[0]?.password === a);
  await site.click('#go');
  await site.waitForURL('**/welcome');
  await site.locator('vibepass-banner').waitFor({ timeout: 5000 });
  await site.waitForTimeout(750);
  // The banner is in a closed shadow root: reach it with the keyboard, as a user could.
  await site.keyboard.press('Tab');
  await site.keyboard.press('Control+a');
  await site.keyboard.type(`Signup ${stamp}`);
  await site.keyboard.press('Enter');
  await site.waitForTimeout(800);
  const signup = (await send('vault:search', { query: `Signup ${stamp}` })).data.find(
    (/** @type {any} */ h) => h.name === `Signup ${stamp}`,
  );
  const signupPw = signup
    ? (await send('vault:reveal', { id: signup.id, fieldId: 'login.password' })).data
    : null;
  check(
    'save banner saves the new login',
    signup?.subtitle === `signup-${stamp}` && signupPw === a,
  );

  // Sign in with a changed password: the banner offers to update the saved login.
  await site.goto('http://127.0.0.1:8090/login');
  await site.click('#u');
  await site.keyboard.press('Escape');
  await site.keyboard.type('alice@example.test');
  await site.click('#p');
  await site.keyboard.press('Escape');
  await site.keyboard.type(changed);
  await site.keyboard.press('Enter');
  await site.waitForURL('**/welcome');
  await site.locator('vibepass-banner').waitFor({ timeout: 5000 });
  await site.waitForTimeout(750);
  await site.keyboard.press('Tab');
  await site.keyboard.press('Enter');
  await site.waitForTimeout(800);
  server = await officialRead();
  const updated = server.views.get(local.id);
  check(
    'update banner changes the password, old one in history',
    updated?.login?.password === changed &&
      updated.passwordHistory?.[0]?.password === before.login?.password,
  );

  // Already saved: no banner.
  await site.goto('http://127.0.0.1:8090/login');
  await site.click('#u');
  await site.keyboard.press('Escape');
  await site.keyboard.type('alice@example.test');
  await site.click('#p');
  await site.keyboard.press('Escape');
  await site.keyboard.type(changed);
  await site.keyboard.press('Enter');
  await site.waitForURL('**/welcome');
  await site.waitForTimeout(1000);
  check(
    'no banner for a login that is already saved',
    (await site.locator('vibepass-banner').count()) === 0,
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
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${String(results.length - failed.length)}/${String(results.length)} checks passed`);
process.exit(failed.length ? 1 : 0);
