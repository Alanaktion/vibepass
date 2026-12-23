/**
 * SSH key pairs, from Bitwarden's SDK so they are stored exactly as the official clients store
 * them (OpenSSH private key format, SHA-256 fingerprint). Both functions are stateless.
 */
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';
import type { SshKeyView } from '@bitwarden/sdk-internal';
import type { SshKeyAlgorithm } from '../vault/types';
import { sdk } from './sdk';

/** A whole key pair. The private key never leaves the worker except to reveal or copy it. */
export interface SshKeyPair {
  /** Unencrypted, in OpenSSH format. */
  privateKey: string;
  publicKey: string;
  keyFingerprint: string;
}

/** Why a key couldn't be imported, in terms the UI can explain. */
export type SshImportProblem = 'unreadable' | 'passphrase-needed' | 'wrong-passphrase' | 'type';

export class SshImportError extends Error {
  constructor(readonly problem: SshImportProblem) {
    super(`Could not import the SSH key: ${problem}`);
    this.name = 'SshImportError';
  }
}

const SDK_ALGORITHM = { ed25519: 'Ed25519', rsa3072: 'Rsa3072', rsa4096: 'Rsa4096' } as const;

const toPair = (view: SshKeyView): SshKeyPair => ({
  privateKey: view.privateKey,
  publicKey: view.publicKey,
  // The SDK calls it `fingerprint`; the servers call it `keyFingerprint`.
  keyFingerprint: view.fingerprint,
});

/** Make a new key pair. RSA can take several seconds: it searches for large primes. */
export async function generateSshKey(algorithm: SshKeyAlgorithm): Promise<SshKeyPair> {
  await sdk();
  return toPair(glue.generate_ssh_key(SDK_ALGORITHM[algorithm]));
}

/**
 * Read a private key (OpenSSH or PKCS#8, with or without a passphrase) and derive its public key
 * and fingerprint. The result has no passphrase; the vault's own encryption protects it.
 */
export async function importSshKey(text: string, passphrase?: string): Promise<SshKeyPair> {
  await sdk();
  // Stray blank lines and indentation around a pasted key would make the parser refuse it.
  const key = `${text.trim().replace(/\r\n?/g, '\n')}\n`;
  try {
    return toPair(glue.import_ssh_key(key, passphrase));
  } catch (error) {
    switch ((error as { variant?: unknown }).variant) {
      case 'PasswordRequired':
        throw new SshImportError('passphrase-needed');
      case 'WrongPassword':
        throw new SshImportError('wrong-passphrase');
      case 'UnsupportedKeyType':
        throw new SshImportError('type');
      default:
        throw new SshImportError('unreadable');
    }
  }
}
