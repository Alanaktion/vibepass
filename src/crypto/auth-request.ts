/**
 * "Log in with device": the requesting side of Bitwarden's auth requests.
 *
 * This browser makes a one-time RSA key pair and sends the public key to the server. A device
 * that is already logged in shows the fingerprint phrase, and when the user approves there, it
 * encrypts the user key to that public key. We decrypt it with the private key, which never
 * leaves the worker. RSA and the decryption come from the SDK; the phrase is Bitwarden's
 * `getFingerprint` (SHA-256 of the public key, HKDF-Expand with the email, five words).
 */
import { hkdfExpand } from './kdf';
import { sdk } from './sdk';
import type { EncString, PrivateKey, SymmetricKey } from './types';
import { EFF_LONG_WORDLIST } from './wordlist';

export interface AuthRequestKeys {
  /** PKCS#8 DER. Kept only while the request is pending, in memory and `storage.session`. */
  privateKey: PrivateKey;
  /** SPKI DER, sent to the server and shown as the fingerprint phrase. */
  publicKey: Uint8Array;
}

export async function makeAuthRequestKeys(): Promise<AuthRequestKeys> {
  const crypto = await sdk();
  const privateKey = crypto.rsa_generate_keypair();
  return { privateKey, publicKey: crypto.rsa_extract_public_key(privateKey) };
}

/** The public key of a pending request, from its private key (never trust the server's copy). */
export async function authRequestPublicKey(privateKey: PrivateKey): Promise<Uint8Array> {
  return (await sdk()).rsa_extract_public_key(privateKey);
}

/** The user key the approving device encrypted to our public key. */
export async function decryptAuthRequestKey(
  encrypted: EncString,
  privateKey: PrivateKey,
): Promise<SymmetricKey> {
  return (await sdk()).decapsulate_key_unsigned(encrypted, privateKey);
}

/** Bitwarden's access code: 25 letters and digits, the request's password at the token step. */
export function makeAccessCode(length = 25): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  // Reject bytes past the last full multiple of the alphabet, so every character is equally likely.
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < limit && out.length < length) out += alphabet.charAt(byte % alphabet.length);
    }
  }
  return out;
}

/** The words both devices show, so the user can tell it's their own request. */
export async function fingerprintPhrase(email: string, publicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest('SHA-256', publicKey as Uint8Array<ArrayBuffer>),
  );
  const material = await hkdfExpand(digest, email.trim().toLowerCase());
  return hashPhrase(material).join('-');
}

/** Big-endian number from the bytes, then base-7776 digits from the lowest: Bitwarden's order. */
export function hashPhrase(hash: Uint8Array, minimumEntropy = 64): string[] {
  const size = BigInt(EFF_LONG_WORDLIST.length);
  const bitsPerWord = Math.log2(EFF_LONG_WORDLIST.length);
  let words = Math.ceil(minimumEntropy / bitsPerWord);
  if (words * bitsPerWord > hash.length * 4) throw new Error('Not enough entropy for a phrase');
  let value = 0n;
  for (const byte of hash) value = (value << 8n) | BigInt(byte);
  const phrase: string[] = [];
  while (words-- > 0) {
    phrase.push(EFF_LONG_WORDLIST[Number(value % size)] ?? '');
    value /= size;
  }
  return phrase;
}
