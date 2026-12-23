/** Bitwarden's own client code (the SDK), unlocked with a fixture account: the tests' oracle. */
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';
import type { PasswordManagerClient } from '@bitwarden/sdk-internal';
import {
  KdfType,
  decryptUserKeyWithPassword,
  sdk,
  toBase64,
  type SymmetricKey,
} from '../src/crypto';
import type { OfficialVaultFixture } from './fixtures';

export async function userKeyOf(fixture: OfficialVaultFixture): Promise<SymmetricKey> {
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
export async function officialClient(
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
