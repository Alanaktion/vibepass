/**
 * SSH key pairs that were generated or imported in the editor but not saved yet.
 *
 * The editor gets only the public key, the fingerprint, and a random handle; the private key
 * waits here, in worker memory, until the item is saved or the vault locks. A save names the
 * handle, so the private key never travels to the popup and back.
 */
import type { SshKeyPair } from '../crypto';
import type { SshKeyDraft } from '../vault/types';

/** Trying a few keys in one sitting is normal; the oldest is dropped past this. */
export const PENDING_LIMIT = 10;

export class PendingSshKeys {
  private readonly keys = new Map<string, SshKeyPair>();

  /** Keep a key pair, and return what the editor may see of it. */
  add(pair: SshKeyPair): SshKeyDraft {
    const pending = crypto.randomUUID();
    this.keys.set(pending, pair);
    for (const oldest of this.keys.keys()) {
      if (this.keys.size <= PENDING_LIMIT) break;
      this.keys.delete(oldest);
    }
    return { publicKey: pair.publicKey, keyFingerprint: pair.keyFingerprint, pending };
  }

  get(pending: string): SshKeyPair {
    const pair = this.keys.get(pending);
    if (!pair) throw new Error('That new key is gone. Generate or import it again.');
    return pair;
  }

  /** The key was saved. Kept until then, so a failed save can be tried again. */
  delete(pending: string): void {
    this.keys.delete(pending);
  }

  clear(): void {
    this.keys.clear();
  }
}
