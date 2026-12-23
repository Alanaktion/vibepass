/**
 * The Phase 2 write gate: items Vibepass encrypts must read back the same in the official
 * clients, and items the official clients write must read back the same in Vibepass, for every
 * field type, without losing fields Vibepass doesn't edit.
 *
 * "The official clients" here is Bitwarden's own cipher code: the SDK's CiphersClient, which the
 * web vault, browser extension, and mobile apps use to encrypt and decrypt items. It runs from
 * the same pinned package, initialized with the fixture account's keys.
 */
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';
import type {
  Cipher,
  CipherView,
  Fido2CredentialFullView,
  PasswordManagerClient,
} from '@bitwarden/sdk-internal';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CipherResponse } from '../src/api/types';
import {
  KdfType,
  decryptUserKeyWithPassword,
  encryptString,
  generateSshKey,
  makeCipherKey,
  sdk,
  toBase64,
  unwrapKey,
  wrapKey,
  type SshKeyPair,
  type SymmetricKey,
} from '../src/crypto';
import { decryptCipher } from '../src/vault/decrypt';
import {
  PASSWORD_HISTORY_LIMIT,
  UnmovableCipherError,
  UnsupportedCipherError,
  encryptDraft,
  rehomeCipher,
  newDraft,
  toDraft,
  type CipherRequest,
} from '../src/vault/encrypt';
import { createPasskey, signAssertion, type NewPasskeyInput } from '../src/vault/passkey';
import { CipherType, FieldType, UriMatch, type ItemDraft } from '../src/vault/types';
import { officialVaults, type OfficialVaultFixture } from './fixtures';
import { ORG_ID, orgVault } from './fixtures/org';

/** The SDK's enums are separate TypeScript enums with the same numbers. */
const asSdk = (value: number): never => value as never;

const NOW = new Date('2026-11-25T12:00:00Z');
const NEW_ID = '0b7f4f2e-5d0a-4c55-9d43-6f1f1c2b9a01';

async function userKeyOf(fixture: OfficialVaultFixture): Promise<SymmetricKey> {
  const unlock = fixture.sync.userDecryption!.masterPasswordUnlock!;
  const kdf =
    unlock.kdf.kdfType === KdfType.Argon2id
      ? {
          type: KdfType.Argon2id as const,
          iterations: unlock.kdf.iterations,
          memoryMiB: unlock.kdf.memory!,
          parallelism: unlock.kdf.parallelism!,
        }
      : { type: KdfType.PBKDF2_SHA256 as const, iterations: unlock.kdf.iterations };
  return decryptUserKeyWithPassword(
    unlock.masterKeyEncryptedUserKey,
    fixture.password,
    unlock.salt,
    kdf,
  );
}

/** Bitwarden's own client, unlocked with the fixture account's user key. */
async function officialClient(
  fixture: OfficialVaultFixture,
  userKey: SymmetricKey,
): Promise<PasswordManagerClient> {
  await sdk();
  const client = new glue.PasswordManagerClient(
    { get_access_token: () => Promise.resolve(undefined) },
    null,
    new glue.ManagedSettingsClient(),
  );
  const unlock = fixture.sync.userDecryption!.masterPasswordUnlock!;
  await client.crypto().initialize_user_crypto({
    userId: fixture.sync.profile.id as never,
    kdfParams:
      unlock.kdf.kdfType === KdfType.Argon2id
        ? {
            argon2id: {
              iterations: unlock.kdf.iterations,
              memory: unlock.kdf.memory!,
              parallelism: unlock.kdf.parallelism!,
            },
          }
        : { pBKDF2: { iterations: unlock.kdf.iterations } },
    email: fixture.email,
    accountCryptographicState: { V1: { private_key: fixture.sync.profile.privateKey as never } },
    method: { decryptedKey: { decrypted_user_key: toBase64(userKey) } },
  });
  return client;
}

/** What a server stores and returns for a create or update request. */
function asStored(request: CipherRequest, id: string): CipherResponse {
  const stored = {
    ...request,
    id,
    revisionDate: NOW.toISOString(),
    creationDate: NOW.toISOString(),
    deletedDate: null,
    edit: true,
    viewPassword: true,
    organizationUseTotp: true,
    collectionIds: [],
    attachments: null,
  } as Record<string, unknown>;
  for (const key of ['lastKnownRevisionDate', 'encryptedFor', 'attachments2']) {
    Reflect.deleteProperty(stored, key);
  }
  return stored as unknown as CipherResponse;
}

const officialDecrypt = (client: PasswordManagerClient, cipher: CipherResponse) =>
  client
    .vault()
    .ciphers()
    .decrypt(cipher as unknown as Cipher);

/** The same key in the SDK's view, which calls the fingerprint by a shorter name. */
const officialSshKey = (pair: SshKeyPair) => ({
  privateKey: pair.privateKey,
  publicKey: pair.publicKey,
  fingerprint: pair.keyFingerprint,
});

function passkeyInput(): NewPasskeyInput {
  return {
    rpId: 'passkeys.example.com',
    rpName: 'Example',
    userHandle: 'dXNlci1oYW5kbGU',
    userName: 'alice@example.com',
    userDisplayName: 'Alice',
    discoverable: true,
    challenge: 'Y2hhbGxlbmdl',
    origin: 'https://passkeys.example.com',
    credProps: false,
    now: NOW,
  };
}

function fullLoginDraft(): ItemDraft {
  return {
    ...newDraft(CipherType.Login),
    name: 'Round trip ✓',
    notes: 'Notes with ünïcødé and\nnew lines',
    favorite: true,
    reprompt: true,
    login: {
      username: 'round@example.com',
      password: 'p@ss w0rd “quoted”',
      totp: 'otpauth://totp/Example:round?secret=JBSWY3DPEHPK3PXP&issuer=Example',
      uris: [
        { uri: 'https://round.example.com/login', match: null },
        { uri: 'https://other.example.org', match: UriMatch.Host },
      ],
    },
    fields: [
      { name: 'PIN', value: '1234', type: FieldType.Hidden, linkedId: null },
      { name: 'Account', value: 'A-42', type: FieldType.Text, linkedId: null },
      { name: 'Admin', value: 'true', type: FieldType.Boolean, linkedId: null },
      { name: 'Linked', value: '', type: FieldType.Linked, linkedId: 101 },
    ],
  };
}

describe.each(Object.entries(officialVaults))('round trips (%s)', (_name, fixture) => {
  let userKey: SymmetricKey;
  let official: PasswordManagerClient;
  const context = () => ({ ownerKey: userKey, userId: fixture.sync.profile.id, now: NOW });

  beforeAll(async () => {
    userKey = await userKeyOf(fixture);
    official = await officialClient(fixture, userKey);
  });

  it('a new login reads back the same in the official client', async () => {
    const draft = fullLoginDraft();
    const request = await encryptDraft(draft, null, null, context());
    expect(request.key).toMatch(/^2\./);
    expect(request.encryptedFor).toBe(fixture.sync.profile.id);
    const view = await officialDecrypt(official, asStored(request, NEW_ID));

    expect(view.name).toBe(draft.name);
    expect(view.notes).toBe(draft.notes);
    expect(view.favorite).toBe(true);
    expect(view.reprompt).toBe(1);
    expect(view.login?.username).toBe(draft.login!.username);
    expect(view.login?.password).toBe(draft.login!.password);
    expect(view.login?.totp).toBe(draft.login!.totp);
    // The official client drops a website whose checksum doesn't match.
    expect(view.login?.uris?.map((u) => [u.uri, u.match ?? null])).toEqual([
      ['https://round.example.com/login', null],
      ['https://other.example.org', UriMatch.Host],
    ]);
    expect(view.fields?.map((f) => [f.name, f.value ?? null, f.type, f.linkedId ?? null])).toEqual([
      ['PIN', '1234', FieldType.Hidden, null],
      ['Account', 'A-42', FieldType.Text, null],
      ['Admin', 'true', FieldType.Boolean, null],
      ['Linked', null, FieldType.Linked, 101],
    ]);

    // And Vibepass reads its own write the same way.
    const ours = await decryptCipher(asStored(request, NEW_ID), userKey);
    expect(toDraft(ours)).toEqual({ ...draft, folderId: null });
  });

  it('a Sign in with login (no password, provider fields) reads back in the official client', async () => {
    const draft: ItemDraft = {
      ...newDraft(CipherType.Login),
      name: 'Netlify',
      login: {
        username: 'alice@example.com',
        password: '',
        totp: '',
        uris: [{ uri: 'https://app.netlify.com', match: null }],
      },
      fields: [
        {
          name: 'Sign in with',
          value: 'github:3f0c2a1e-0000-4000-8000-000000000001',
          type: FieldType.Text,
          linkedId: null,
        },
        { name: 'Sign in with', value: 'google', type: FieldType.Text, linkedId: null },
      ],
    };
    const request = await encryptDraft(draft, null, null, context());
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.login?.username).toBe('alice@example.com');
    expect(view.login?.password ?? null).toBeNull();
    expect(view.fields?.map((f) => [f.name, f.value ?? null, f.type])).toEqual([
      ['Sign in with', 'github:3f0c2a1e-0000-4000-8000-000000000001', FieldType.Text],
      ['Sign in with', 'google', FieldType.Text],
    ]);
  });

  it('a new secure note reads back in the official client', async () => {
    const draft = { ...newDraft(CipherType.SecureNote), name: 'Note', notes: 'body' };
    const request = await encryptDraft(draft, null, null, context());
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.type).toBe(CipherType.SecureNote);
    expect(view.secureNote).toEqual({ type: 0 });
    expect(view.notes).toBe('body');
  });

  it('an edit keeps every field it does not change, and records the old password', async () => {
    const base = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    // A field from a newer client, which Vibepass doesn't know about, must survive.
    (base as unknown as Record<string, unknown>).futureField = { keep: 'me' };
    const previous = await decryptCipher(base, userKey);
    const draft = toDraft(previous);
    draft.name = 'Renamed';
    draft.login!.password = 'a brand new password';

    const request = await encryptDraft(draft, base, previous, context());
    expect(request.futureField).toEqual({ keep: 'me' });
    expect(request.key).toBe(base.key);
    expect(request.lastKnownRevisionDate).toBe(base.revisionDate);
    expect(request.id).toBeUndefined();
    for (const key of ['bankAccount', 'driversLicense', 'passport', 'sshKey', 'card']) {
      expect(Object.hasOwn(request, key)).toBe(Object.hasOwn(base, key));
    }

    const view = await officialDecrypt(official, asStored(request, base.id));
    expect(view.name).toBe('Renamed');
    expect(view.login?.password).toBe('a brand new password');
    expect(view.login?.username).toBe(previous.login?.username);
    expect(view.login?.totp).toBe(previous.login?.totp);
    expect(view.notes).toBe(previous.notes);
    expect(view.login?.uris?.map((u) => u.uri)).toEqual(previous.login?.uris.map((u) => u.uri));
    expect(view.passwordHistory?.[0]?.password).toBe(previous.login?.password);
    expect(Date.parse(view.login!.passwordRevisionDate!)).toBe(NOW.getTime());
  });

  it('keeps password history at the official limit', async () => {
    let cipher = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    for (let i = 0; i < PASSWORD_HISTORY_LIMIT + 2; i++) {
      const previous = await decryptCipher(cipher, userKey);
      const draft = toDraft(previous);
      draft.login!.password = `password ${String(i)}`;
      cipher = asStored(await encryptDraft(draft, cipher, previous, context()), cipher.id);
    }
    const view = await officialDecrypt(official, cipher);
    expect(view.passwordHistory).toHaveLength(PASSWORD_HISTORY_LIMIT);
    expect(view.passwordHistory?.[0]?.password).toBe(`password ${String(PASSWORD_HISTORY_LIMIT)}`);
  });

  it('reads items the official client writes, for every field type', async () => {
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    const view: CipherView = await officialDecrypt(official, base);
    view.name = 'Written by the official client';
    view.notes = 'official notes';
    view.login!.password = 'official password';
    view.fields = [
      { name: 'Hidden', value: 'h1dden', type: asSdk(FieldType.Hidden) },
      { name: 'Flag', value: 'false', type: asSdk(FieldType.Boolean) },
      { name: 'Link', type: asSdk(FieldType.Linked), linkedId: asSdk(100) },
    ];
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const ours = await decryptCipher(cipher as unknown as CipherResponse, userKey);
    expect(ours.name).toBe('Written by the official client');
    expect(ours.notes).toBe('official notes');
    expect(ours.login?.password).toBe('official password');
    expect(ours.login?.username).toBe(view.login?.username);
    expect(ours.fields).toEqual([
      { name: 'Hidden', value: 'h1dden', type: FieldType.Hidden, linkedId: null },
      { name: 'Flag', value: 'false', type: FieldType.Boolean, linkedId: null },
      { name: 'Link', value: null, type: FieldType.Linked, linkedId: 100 },
    ]);
  });

  it('editing a card keeps its card details', async () => {
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    const view: CipherView = await officialDecrypt(official, base);
    view.type = asSdk(CipherType.Card);
    delete view.login;
    view.card = {
      cardholderName: 'Alice Example',
      brand: 'Visa',
      number: '4111111111111111',
      expMonth: '4',
      expYear: '2030',
      code: '123',
    };
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const card = cipher as unknown as CipherResponse;
    const previous = await decryptCipher(card, userKey);
    const draft = toDraft(previous);
    draft.name = 'Travel card';
    draft.notes = 'edited in Vibepass';
    const request = await encryptDraft(draft, card, previous, context());
    const after = await officialDecrypt(official, asStored(request, card.id));
    expect(after.name).toBe('Travel card');
    expect(after.card).toEqual(view.card);
    expect(after.login).toBeUndefined();
  });

  it('a new card reads back the same in the official client', async () => {
    const draft: ItemDraft = {
      ...newDraft(CipherType.Card),
      name: 'Travel card',
      reprompt: true,
      card: {
        cardholderName: 'Alice Example',
        brand: 'Visa',
        number: '4111111111111111',
        expMonth: '4',
        expYear: '2030',
        code: '123',
      },
    };
    const request = await encryptDraft(draft, null, null, context());
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.type).toBe(CipherType.Card);
    expect(view.reprompt).toBe(1);
    expect(view.card).toEqual(draft.card);
    expect(view.login).toBeUndefined();
    const ours = await decryptCipher(asStored(request, NEW_ID), userKey);
    expect(toDraft(ours)).toEqual(draft);
  });

  it('a new identity reads back the same in the official client', async () => {
    const draft = newDraft(CipherType.Identity);
    draft.name = 'Me';
    Object.assign(draft.identity!, {
      title: 'Dr',
      firstName: 'Alice',
      lastName: 'Exämple',
      address1: '1 Main St',
      city: 'Springfield',
      state: 'OR',
      postalCode: '97477',
      country: 'US',
      email: 'alice@example.com',
      phone: '+1 555 0100',
      ssn: '123-45-6789',
      passportNumber: 'X1234567',
      licenseNumber: 'D-42',
    });
    const request = await encryptDraft(draft, null, null, context());
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.type).toBe(CipherType.Identity);
    for (const [key, value] of Object.entries(draft.identity!)) {
      expect([key, view.identity?.[key as keyof typeof view.identity] ?? '']).toEqual([key, value]);
    }
    const ours = await decryptCipher(asStored(request, NEW_ID), userKey);
    expect(toDraft(ours)).toEqual(draft);
  });

  it('edits card details the official client wrote, keeping fields it does not know', async () => {
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    const view: CipherView = await officialDecrypt(official, base);
    view.type = asSdk(CipherType.Card);
    delete view.login;
    view.card = {
      cardholderName: 'Alice Example',
      brand: 'Visa',
      number: '4111111111111111',
      expMonth: '4',
      expYear: '2030',
      code: '123',
    };
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const card = structuredClone(cipher) as unknown as CipherResponse;
    (card.card as Record<string, unknown>).futureCardField = 'keep';
    const previous = await decryptCipher(card, userKey);
    const draft = toDraft(previous);
    draft.card = { ...draft.card!, expMonth: '12', expYear: '2031', code: '987', brand: '' };
    const request = await encryptDraft(draft, card, previous, context());
    expect((request.card as Record<string, unknown>).futureCardField).toBe('keep');
    const after = await officialDecrypt(official, asStored(request, card.id));
    expect(after.card).toEqual({
      cardholderName: 'Alice Example',
      brand: undefined,
      number: '4111111111111111',
      expMonth: '12',
      expYear: '2031',
      code: '987',
    });
  });

  it('edits an identity the official client wrote', async () => {
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    const view: CipherView = await officialDecrypt(official, base);
    view.type = asSdk(CipherType.Identity);
    delete view.login;
    view.identity = {
      title: 'Mx',
      firstName: 'Sam',
      lastName: 'Example',
      email: 'sam@example.com',
      ssn: '000-11-2222',
    };
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const identity = cipher as unknown as CipherResponse;
    const previous = await decryptCipher(identity, userKey);
    const draft = toDraft(previous);
    expect(draft.identity).toMatchObject({ title: 'Mx', firstName: 'Sam', ssn: '000-11-2222' });
    draft.identity = { ...draft.identity!, email: '', city: 'Portland' };
    const request = await encryptDraft(draft, identity, previous, context());
    const after = await officialDecrypt(official, asStored(request, identity.id));
    expect(after.identity).toMatchObject({
      title: 'Mx',
      firstName: 'Sam',
      lastName: 'Example',
      city: 'Portland',
      ssn: '000-11-2222',
    });
    expect(after.identity?.email ?? null).toBeNull();
  });

  it('a new SSH key reads back the same in the official client', async () => {
    const pair = await generateSshKey('ed25519');
    const draft: ItemDraft = { ...newDraft(CipherType.SshKey), name: 'Server', notes: 'prod' };
    const request = await encryptDraft(draft, null, null, context(), { sshKey: pair });
    for (const value of Object.values(request.sshKey as Record<string, string>)) {
      expect(value).toMatch(/^2\./);
    }
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.type).toBe(CipherType.SshKey);
    expect(view.notes).toBe('prod');
    expect(view.sshKey).toEqual(officialSshKey(pair));
    expect(view.login).toBeUndefined();
    const ours = await decryptCipher(asStored(request, NEW_ID), userKey);
    expect(ours.sshKey).toEqual(pair);
    expect(toDraft(ours)).toEqual({
      ...draft,
      sshKey: { publicKey: pair.publicKey, keyFingerprint: pair.keyFingerprint, pending: null },
    });
  });

  it('edits an SSH key the official client wrote, keeping fields it does not know', async () => {
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    const pair = await generateSshKey('ed25519');
    const view: CipherView = await officialDecrypt(official, base);
    view.type = asSdk(CipherType.SshKey);
    delete view.login;
    view.sshKey = officialSshKey(pair);
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const item = structuredClone(cipher) as unknown as CipherResponse;
    // The official clients rename the SDK's `fingerprint` when they send it to the server.
    const { fingerprint, ...rest } = cipher.sshKey!;
    item.sshKey = { ...rest, keyFingerprint: fingerprint! } as NonNullable<
      CipherResponse['sshKey']
    >;
    (item.sshKey as unknown as Record<string, unknown>).futureSshField = 'keep';
    const previous = await decryptCipher(item, userKey);
    expect(previous.sshKey).toEqual(pair);

    // Renaming it sends the key back exactly as it came.
    const draft = { ...toDraft(previous), name: 'Renamed' };
    const renamed = await encryptDraft(draft, item, previous, context());
    expect(renamed.sshKey).toEqual(item.sshKey);

    const next = await generateSshKey('ed25519');
    const request = await encryptDraft(draft, item, previous, context(), { sshKey: next });
    expect((request.sshKey as Record<string, unknown>).futureSshField).toBe('keep');
    const after = await officialDecrypt(official, asStored(request, item.id));
    expect(after.name).toBe('Renamed');
    expect(after.sshKey).toEqual(officialSshKey(next));
  });

  it('a passkey Vibepass saves reads back the same in the official client', async () => {
    const { passkey } = await createPasskey(passkeyInput());
    const base = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    const previous = await decryptCipher(base, userKey);
    const request = await encryptDraft(toDraft(previous), base, previous, context(), {
      passkey: { add: passkey },
    });
    const stored = asStored(request, base.id);
    const view = await officialDecrypt(official, stored);
    expect(view.login?.fido2Credentials).toHaveLength(1);
    const theirs = view.login!.fido2Credentials![0]!;
    expect(theirs).toMatchObject({
      credentialId: passkey.credentialId,
      keyType: 'public-key',
      keyAlgorithm: 'ECDSA',
      keyCurve: 'P-256',
      keyValue: passkey.keyValue,
      rpId: 'passkeys.example.com',
      userHandle: passkey.userHandle,
      userName: 'alice@example.com',
      counter: '0',
      rpName: 'Example',
      userDisplayName: 'Alice',
      discoverable: 'true',
    });
    expect(Date.parse(theirs.creationDate)).toBe(NOW.getTime());
    // Everything else on the login is untouched.
    expect(view.login?.password).toBe(previous.login?.password);

    // A counter update changes only the counter.
    const withPasskey = await decryptCipher(stored, userKey);
    expect(withPasskey.login?.passkeys).toEqual([passkey]);
    const bumped = await encryptDraft(toDraft(withPasskey), stored, withPasskey, context(), {
      passkey: { counter: { credentialId: passkey.credentialId, value: 7 } },
    });
    const after = await officialDecrypt(official, asStored(bumped, base.id));
    expect(after.login?.fido2Credentials?.[0]).toMatchObject({ ...theirs, counter: '7' });

    // An ordinary edit keeps the passkey.
    const edited = toDraft(withPasskey);
    edited.name = 'Renamed with a passkey';
    const plain = await encryptDraft(edited, stored, withPasskey, context());
    const kept = await officialDecrypt(official, asStored(plain, base.id));
    expect(kept.login?.fido2Credentials?.[0]?.keyValue).toBe(passkey.keyValue);
  });

  it('signs with a passkey the official client saved', async () => {
    const { passkey } = await createPasskey(passkeyInput());
    const base = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!;
    let view: CipherView = await officialDecrypt(official, base);
    view = official
      .vault()
      .ciphers()
      .set_fido2_credentials(view, [
        { ...passkey, counter: '3', discoverable: 'true', creationDate: NOW.toISOString() },
      ] as unknown as Fido2CredentialFullView[]);
    const { cipher } = await official.vault().ciphers().encrypt(view);
    const ours = await decryptCipher(cipher as unknown as CipherResponse, userKey);
    expect(ours.login?.passkeys).toEqual([
      { ...passkey, counter: 3, creationDate: expect.any(String) as string },
    ]);
    expect(Date.parse(ours.login!.passkeys[0]!.creationDate)).toBe(NOW.getTime());
    const assertion = await signAssertion(ours.login!.passkeys[0]!, {
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://passkeys.example.com',
      counter: 4,
    });
    expect(assertion.userHandle).toBe(passkey.userHandle);
  });

  it('edits an item from Bitwarden, which sends a copy of the fields as `data`', async () => {
    const base = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    const raw = base as unknown as Record<string, unknown>;
    raw.data = JSON.stringify({ Name: base.name, Username: base.login?.username });
    const previous = await decryptCipher(base, userKey);
    expect(previous.canEdit).toBe(true);
    const request = await encryptDraft(toDraft(previous), base, previous, context());
    // Bitwarden prefers `data` over the edited fields, and adds `uri` to the websites.
    expect(request).not.toHaveProperty('data');
    expect(request.login).toMatchObject({ uri: null });

    raw.data = JSON.stringify({ format_version: 1 });
    expect((await decryptCipher(base, userKey)).canEdit).toBe(false);
  });

  it('refuses to re-encrypt an item in a format it does not understand', async () => {
    const base = structuredClone(fixture.sync.ciphers[0]!) as unknown as Record<string, unknown>;
    base.data = 'sealed-blob';
    const cipher = base as unknown as CipherResponse;
    await expect(encryptDraft(newDraft(CipherType.Login), cipher, null, context())).rejects.toThrow(
      UnsupportedCipherError,
    );
  });
});

describe('moving a personal item into an organization', () => {
  const fixture = officialVaults.pbkdf2;
  let userKey: SymmetricKey;
  let orgKey: SymmetricKey;
  let official: PasswordManagerClient;
  const userId = fixture.sync.profile.id;

  beforeAll(async () => {
    const org = await orgVault();
    userKey = org.userKey;
    orgKey = org.orgKey;
    official = await officialClient(fixture, userKey);
    await official.crypto().initialize_org_crypto({
      organizationKeys: new Map([[ORG_ID as never, org.encOrgKey as never]]),
    });
  });

  /** Save `base` into the organization the way the service does, then store it. */
  async function move(base: CipherResponse): Promise<CipherResponse> {
    const previous = await decryptCipher(base, userKey);
    const moved = await rehomeCipher(base, userKey, orgKey, ORG_ID);
    const request = await encryptDraft(toDraft(previous), moved, previous, {
      ownerKey: orgKey,
      userId,
      now: NOW,
      organizationId: ORG_ID,
    });
    expect(request.organizationId).toBe(ORG_ID);
    return { ...asStored(request, base.id), attachments: moved.attachments ?? null };
  }

  it('creates a new item for an organization with its own key wrapped by the org key', async () => {
    const draft = fullLoginDraft();
    const request = await encryptDraft(draft, null, null, {
      ownerKey: orgKey,
      userId,
      now: NOW,
      organizationId: ORG_ID,
    });
    expect(request.organizationId).toBe(ORG_ID);
    const view = await officialDecrypt(official, asStored(request, NEW_ID));
    expect(view.organizationId).toBe(ORG_ID);
    expect(view.login?.password).toBe(draft.login!.password);
    expect(view.fields?.[0]?.value).toBe('1234');
  });

  it('rewraps an item key, leaving every other value as it was', async () => {
    const base = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    const before = await officialDecrypt(official, base);
    const moved = await rehomeCipher(base, userKey, orgKey, ORG_ID);
    expect(moved.key).not.toBe(base.key);
    expect(moved.name).toBe(base.name);
    expect(moved.login).toEqual(base.login);

    const view = await officialDecrypt(official, await move(base));
    expect(view.organizationId).toBe(ORG_ID);
    expect(view.name).toBe(before.name);
    expect(view.login?.password).toBe(before.login?.password);
    expect(view.login?.username).toBe(before.login?.username);
    expect(view.notes).toBe(before.notes);
  });

  it('gives an older item without its own key a new one, re-encrypting everything on it', async () => {
    // An item from an older client: no item key, every value encrypted with the user key,
    // including a passkey, password history, an attachment, and a field Vibepass doesn't know.
    const passkey = await createPasskey(passkeyInput());
    const fileKey = await makeCipherKey();
    const legacy = {
      id: NEW_ID,
      organizationId: null,
      folderId: null,
      type: CipherType.Login,
      key: null,
      name: await encryptString('Old login', userKey),
      notes: await encryptString('old notes', userKey),
      favorite: false,
      reprompt: 0,
      revisionDate: NOW.toISOString(),
      deletedDate: null,
      edit: true,
      viewPassword: true,
      login: {
        username: await encryptString('old@example.com', userKey),
        password: await encryptString('old password', userKey),
        totp: null,
        uris: [],
        fido2Credentials: [],
      },
      fields: [],
      passwordHistory: [
        {
          password: await encryptString('older password', userKey),
          lastUsedDate: NOW.toISOString(),
        },
      ],
      futureField: { secret: await encryptString('keep me', userKey), plain: '1.5' },
      attachments: [
        {
          id: 'att1',
          fileName: await encryptString('notes.txt', userKey),
          key: await wrapKey(fileKey, userKey),
          size: '10',
          sizeName: '10 Bytes',
          url: 'https://vault.example.com/attachments/att1',
        },
      ],
    } as unknown as CipherResponse;
    // Add the passkey the way Vibepass saves one, so it is encrypted with the user key too.
    const withPasskey = asStored(
      await encryptDraft(
        toDraft(await decryptCipher(legacy, userKey)),
        legacy,
        null,
        {
          ownerKey: userKey,
          userId,
          now: NOW,
        },
        { passkey: { add: passkey.passkey } },
      ),
      NEW_ID,
    );
    const base = { ...withPasskey, attachments: legacy.attachments } as CipherResponse;
    expect(base.key).toBeNull();

    const stored = await move(base);
    expect(stored.key).toMatch(/^2\./);
    const view = await officialDecrypt(official, stored);
    expect(view.name).toBe('Old login');
    expect(view.login?.password).toBe('old password');
    expect(view.passwordHistory?.[0]?.password).toBe('older password');
    expect(view.attachments?.[0]?.fileName).toBe('notes.txt');
    expect(view.attachments?.[0]?.key).toBe(toBase64(fileKey));
    expect(view.login?.fido2Credentials?.[0]).toMatchObject({
      credentialId: passkey.passkey.credentialId,
      keyValue: passkey.passkey.keyValue,
    });

    // Fields Vibepass doesn't know are re-encrypted too; plain values stay as they were.
    const itemKey = await unwrapKey(stored.key!, orgKey);
    const future = (stored as unknown as Record<string, { secret: string; plain: string }>)
      .futureField!;
    expect(future.plain).toBe('1.5');
    expect((await sdk()).symmetric_decrypt_string(future.secret, itemKey)).toBe('keep me');
  });

  it('refuses an older item whose attachment has no key of its own', async () => {
    const base = structuredClone(fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!);
    const legacy = {
      ...base,
      key: null,
      attachments: [{ id: 'a', fileName: base.name, key: null, size: '1', sizeName: '1 B' }],
    } as CipherResponse;
    await expect(rehomeCipher(legacy, userKey, orgKey, ORG_ID)).rejects.toThrow(
      UnmovableCipherError,
    );
  });
});
