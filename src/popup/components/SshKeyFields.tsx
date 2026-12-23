/**
 * Editor section for an SSH key: make a new key pair or import one. The private key is never
 * shown here; a new one waits in the worker until the item is saved (src/background/ssh-keys.ts).
 */
import { Copy, Import, RefreshCw, Undo2 } from 'lucide-preact';
import { useLayoutEffect, useState } from 'preact/hooks';
import { isCodedError } from '../../shared/errors';
import { sendMessage } from '../../shared/messaging';
import type { SshKeyAlgorithm, SshKeyDraft } from '../../vault/types';
import { usePopup } from '../context';
import { copyText, errorMessage } from '../lib';
import { SecretInput } from './DetailsEditor';
import { IconButton } from './IconButton';

const ALGORITHMS: { id: SshKeyAlgorithm; label: string }[] = [
  { id: 'ed25519', label: 'Ed25519 (recommended)' },
  { id: 'rsa3072', label: 'RSA 3072-bit' },
  { id: 'rsa4096', label: 'RSA 4096-bit' },
];

/** The last line of a private key file: everything has been pasted. */
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----\s*$/;

interface Props {
  sshKey: SshKeyDraft;
  /** The item is already saved, so a new key takes the place of the one it has. */
  existing: boolean;
  /** An organization doesn't let the user see this item's secrets; its key can't be replaced. */
  restricted: boolean;
  onChange: (sshKey: SshKeyDraft) => void;
  /** Something was started here that a save would leave out: a key being made or imported. */
  onUnfinished: (unfinished: boolean) => void;
}

export function SshKeyFields({ sshKey, existing, restricted, onChange, onUnfinished }: Props) {
  const ctx = usePopup();
  const [algorithm, setAlgorithm] = useState<SshKeyAlgorithm>('ed25519');
  const [busy, setBusy] = useState<'generate' | 'import' | null>(null);
  /** The pasted private key while importing; null when the import box is closed. */
  const [pasted, setPasted] = useState<string | null>(null);
  /** null until the key turns out to have a passphrase. */
  const [passphrase, setPassphrase] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A saved item's key is replaced only after asking for it, not by a stray click.
  const [replacing, setReplacing] = useState(!existing);
  /** The key the item was opened with, to go back to. */
  const [original] = useState(sshKey);

  const unfinished = busy !== null || Boolean(pasted?.trim());
  // A layout effect, so Ctrl+S right after a key arrives sees that it is done.
  useLayoutEffect(() => {
    onUnfinished(unfinished);
    // Only a change matters; the callback is a new function on every render of the editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unfinished]);

  function closeImport() {
    setPasted(null);
    setPassphrase(null);
    setError(null);
  }

  async function generate() {
    setBusy('generate');
    setError(null);
    try {
      onChange(await sendMessage('ssh:generate', { algorithm }));
    } catch (e) {
      setError(errorMessage(e, 'Could not generate a key'));
    } finally {
      setBusy(null);
    }
  }

  async function importKey(privateKey: string) {
    if (busy) return;
    setBusy('import');
    setError(null);
    try {
      onChange(
        await sendMessage('ssh:import', {
          privateKey,
          ...(passphrase === null ? {} : { passphrase }),
        }),
      );
      closeImport();
    } catch (e) {
      if (isCodedError(e, 'ssh-passphrase')) setPassphrase((p) => p ?? '');
      setError(errorMessage(e, 'Could not import that key'));
    } finally {
      setBusy(null);
    }
  }

  async function copyPublicKey() {
    try {
      await copyText(sshKey.publicKey);
      ctx.toast('Public key copied');
    } catch (e) {
      ctx.toast(errorMessage(e, 'Could not copy'));
    }
  }

  return (
    <fieldset>
      <legend>SSH key</legend>
      {sshKey.publicKey && (
        <div class="ssh-key">
          <div class="row input-row">
            <span class="grow muted small">Public key</span>
            <IconButton icon={Copy} label="Copy public key" onClick={() => void copyPublicKey()} />
          </div>
          <code>{sshKey.publicKey}</code>
          <span class="muted small">Fingerprint</span>
          <code>{sshKey.keyFingerprint}</code>
        </div>
      )}
      {existing && sshKey.pending && (
        <p class="muted small">
          Saving replaces the key this item has now. The old key can’t be brought back.
        </p>
      )}
      {existing && replacing && !restricted && pasted === null && (
        <button
          type="button"
          class="ghost add"
          disabled={busy !== null}
          onClick={() => {
            if (sshKey.pending) onChange(original);
            setError(null);
            setReplacing(false);
          }}
        >
          <Undo2 size={14} aria-hidden="true" /> Keep the current key
        </button>
      )}
      {!replacing && !restricted && (
        <button
          type="button"
          class="ghost add"
          onClick={() => {
            setReplacing(true);
          }}
        >
          <RefreshCw size={14} aria-hidden="true" /> Replace key
        </button>
      )}
      {replacing && !restricted && pasted === null && (
        <>
          <div class="labelled">
            <label for="edit-ssh-type">Key type</label>
            <div class="row input-row">
              <select
                id="edit-ssh-type"
                class="grow"
                value={algorithm}
                disabled={busy !== null}
                onChange={(e) => {
                  const picked = ALGORITHMS.find((a) => a.id === e.currentTarget.value);
                  if (picked) setAlgorithm(picked.id);
                }}
              >
                {ALGORITHMS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <button type="button" disabled={busy !== null} onClick={() => void generate()}>
                {busy === 'generate' ? 'Generating…' : 'Generate'}
              </button>
            </div>
          </div>
          {busy === 'generate' && algorithm !== 'ed25519' && (
            <p class="muted small">RSA keys can take several seconds.</p>
          )}
          <button
            type="button"
            class="ghost add"
            disabled={busy !== null}
            onClick={() => {
              setError(null);
              setPasted('');
            }}
          >
            <Import size={14} aria-hidden="true" /> Import a private key
          </button>
        </>
      )}
      {pasted !== null && (
        <>
          <label>
            Private key
            <textarea
              class="mono small"
              rows={4}
              value={pasted}
              autoFocus
              autocomplete="off"
              spellcheck={false}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              onInput={(e) => {
                const text = e.currentTarget.value;
                setPasted(text);
                setError(null);
                // A whole key was pasted: no need to press Import as well.
                if (passphrase === null && KEY_END.test(text)) void importKey(text);
              }}
            />
          </label>
          {passphrase !== null && (
            <div class="labelled">
              <label for="edit-ssh-passphrase">Passphrase</label>
              <SecretInput
                id="edit-ssh-passphrase"
                shown={false}
                value={passphrase}
                autocomplete="off"
                onValue={setPassphrase}
                onEnter={() => void importKey(pasted)}
              />
              <span class="muted small">
                Only used to open the key. Your vault’s encryption protects the saved copy.
              </span>
            </div>
          )}
          <div class="row input-row">
            <button
              type="button"
              disabled={busy !== null || !pasted.trim()}
              onClick={() => void importKey(pasted)}
            >
              {busy === 'import' ? 'Importing…' : 'Import'}
            </button>
            <button type="button" class="ghost" disabled={busy !== null} onClick={closeImport}>
              Cancel import
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" class="error small">
          {error}
        </p>
      )}
    </fieldset>
  );
}
