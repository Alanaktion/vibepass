// @ts-check
/**
 * SSH key sync check: creates an SSH key item (cipher type 5) through the API, then syncs
 * declaring exactly the client version Vibepass declares (CLIENT_VERSION in
 * src/api/client.ts) and asserts the server hands the item back with its key fields
 * intact. Servers filter type-5
 * ciphers out of sync for clients they consider too old to understand them, so this is the
 * oracle for "does a current server give Vibepass its SSH keys" — if the declared version
 * ever falls behind the server's cutoff, this check is the one that goes red. Dev and test
 * use only; it writes to the vault, so only run it against a throwaway server.
 *
 *   node scripts/dev/ssh-sync-check.mjs <serverUrl> <email>
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';

const password = process.env.VIBEPASS_TEST_PASSWORD;
const [serverUrl, email] = process.argv.slice(2);
if (!serverUrl || !email || !password) {
  console.error('Set VIBEPASS_TEST_PASSWORD and run: ssh-sync-check.mjs <serverUrl> <email>');
  process.exit(2);
}
const base = serverUrl.replace(/\/+$/, '');

// Declare the same client version the extension declares, read from its source so the two
// cannot drift apart.
const clientSource = await readFile(new URL('../../src/api/client.ts', import.meta.url), 'utf8');
const clientVersion = /export const CLIENT_VERSION = '([^']+)'/.exec(clientSource)?.[1] ?? '';
if (!clientVersion) throw new Error('CLIENT_VERSION not found in src/api/client.ts');

const require = createRequire(import.meta.url);
const { instance } = await WebAssembly.instantiate(
  await readFile(require.resolve('@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.wasm')),
  {
    './bitwarden_wasm_internal_bg.js': /** @type {WebAssembly.ModuleImports} */ (
      /** @type {unknown} */ (glue)
    ),
  },
);
glue.__wbg_set_wasm(instance.exports);
const pc = glue.PureCrypto;
const enc = new TextEncoder();
const b64 = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString('base64');

/** @param {string} path @param {RequestInit} [init] */
async function call(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('Bitwarden-Client-Version', clientVersion);
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${String(res.status)} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// Log in the way the extension does (browser client, Chrome device type).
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
const token = await call('/identity/connect/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', 'Device-Type': '2' },
  body: new URLSearchParams({
    grant_type: 'password',
    username: email,
    password: masterPasswordHash,
    scope: 'api offline_access',
    client_id: 'browser',
    deviceType: '2',
    deviceIdentifier: webcrypto.randomUUID(),
    deviceName: 'chrome',
  }).toString(),
});
const userId = JSON.parse(
  Buffer.from(token.access_token.split('.')[1], 'base64url').toString(),
).sub;
const auth = { authorization: `Bearer ${token.access_token}` };
const json = { ...auth, 'content-type': 'application/json' };
const userKey = pc.decrypt_user_key_with_master_password(token.Key, password, salt, kdf);

// A throwaway keypair, generated for this check and used nowhere else.
const PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACA/pd5//o0DQmyIdZzqxCyJQ+cTfGI2Rgl+T7Z3+mPhmwAAAKDuMPqi7jD6
ogAAAAtzc2gtZWQyNTUxOQAAACA/pd5//o0DQmyIdZzqxCyJQ+cTfGI2Rgl+T7Z3+mPhmw
AAAEDA0CdMIfeqkSFVXSXbG3mfU6RO/s9hAOpwiB5OQNjBNj+l3n/+jQNCbIh1nOrELIlD
5xN8YjZGCX5Ptnf6Y+GbAAAAGHZpYmVwYXNzLWNpQGV4YW1wbGUudGVzdAECAwQF
-----END OPENSSH PRIVATE KEY-----`;
const PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID+l3n/+jQNCbIh1nOrELIlD5xN8YjZGCX5Ptnf6Y+Gb vibepass-ci@example.test';
const FINGERPRINT = 'SHA256:plYuNz5NPLmFYJ8hjYzOst+5kZ29YRmfsc4MKMlXNkA';

// Per-cipher key, wrapped with the user key, the way the official clients write items.
const cipherKey = pc.make_user_key_aes256_cbc_hmac();
const e = (/** @type {string} */ value) => pc.symmetric_encrypt_string(value, cipherKey);
const created = await call('/api/ciphers', {
  method: 'POST',
  headers: json,
  body: JSON.stringify({
    encryptedFor: userId,
    type: 5,
    name: e(`CI SSH key ${String(Date.now())}`),
    notes: null,
    favorite: false,
    reprompt: 0,
    folderId: null,
    organizationId: null,
    key: pc.wrap_symmetric_key(cipherKey, userKey),
    login: null,
    secureNote: null,
    card: null,
    identity: null,
    sshKey: {
      privateKey: e(PRIVATE_KEY),
      publicKey: e(PUBLIC_KEY),
      keyFingerprint: e(FINGERPRINT),
    },
    fields: [],
  }),
});

const sync = await call('/api/sync?excludeDomains=true', { headers: auth });
const found = (sync.ciphers ?? []).find((/** @type {any} */ c) => c.id === created.id);
const present = found?.type === 5 && Boolean(found.sshKey?.privateKey);

// Presence alone isn't enough: decrypt what came back (unwrapping the synced cipher key
// with the user key, as a client would) and compare all three fields with what was
// created, so altered or incomplete key data can't pass.
const mismatched = [];
if (present) {
  const syncedKey = pc.unwrap_symmetric_key(found.key, userKey);
  const fields = /** @type {[string, string][]} */ ([
    ['privateKey', PRIVATE_KEY],
    ['publicKey', PUBLIC_KEY],
    ['keyFingerprint', FINGERPRINT],
  ]);
  for (const [field, expected] of fields) {
    let actual;
    try {
      actual = pc.symmetric_decrypt_string(found.sshKey[field], syncedKey);
    } catch {
      actual = null;
    }
    if (actual !== expected) mismatched.push(field);
  }
}
const ok = present && mismatched.length === 0;
console.log(
  `${ok ? 'PASS' : 'FAIL'}  SSH key item syncs back at declared client version ${clientVersion}`,
);
if (!present) {
  console.error(
    'The server accepted the type-5 cipher but left it out of sync. Servers do this when ' +
      'the declared Bitwarden-Client-Version is below their SSH-key cutoff; Vibepass ' +
      'declares ' +
      clientVersion +
      ' (src/api/client.ts).',
  );
} else if (mismatched.length > 0) {
  console.error(
    `The SSH key item synced back, but these fields did not round-trip: ${mismatched.join(', ')}.`,
  );
}
process.exit(ok ? 0 : 1);
