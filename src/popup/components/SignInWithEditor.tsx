import { Plus, X } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import { sendMessage } from '../../shared/messaging';
import {
  formatProviderValue,
  isSignInWithField,
  parseProviderValue,
  providerBySlug,
  providerUrl,
  PROVIDERS,
  SIGN_IN_WITH_FIELD,
} from '../../vault/providers';
import { CipherType, FieldType, type DraftField, type SearchHit } from '../../vault/types';
import { IconButton } from './IconButton';

/** Whether a draft field is a "Sign in with" field this editor shows (not the custom list). */
export function isProviderField(field: DraftField): boolean {
  return field.type === FieldType.Text && isSignInWithField(field.name);
}

/**
 * Tidy "Sign in with" fields before saving: one canonical value per provider. Returns an error
 * message instead when one can't be saved.
 */
export function prepareProviderFields(fields: DraftField[]): DraftField[] | string {
  const seen = new Set<string>();
  const out: DraftField[] = [];
  for (const field of fields) {
    if (!isProviderField(field)) {
      out.push(field);
      continue;
    }
    const link = parseProviderValue(field.value);
    if (!link) return 'Name the provider for each “Sign in with” entry';
    if (seen.has(link.provider)) continue;
    seen.add(link.provider);
    out.push({ ...field, name: SIGN_IN_WITH_FIELD, value: formatProviderValue(link) });
  }
  return out;
}

const OTHER = '__other';

interface Props {
  /** The item being edited, so it isn't offered as its own provider login. */
  itemId: string | null;
  fields: DraftField[];
  onChange: (update: (fields: DraftField[]) => DraftField[]) => void;
}

/**
 * The editor's "Sign in with" section: a provider, then the provider login to use (a Login saved
 * for the provider's site) or any account. Each entry is one custom field (src/vault/providers.ts).
 */
export function SignInWithEditor({ itemId, fields, onChange }: Props) {
  const entries = fields
    .map((field, index) => ({ field, index }))
    .filter(({ field }) => isProviderField(field));

  function setValue(index: number, value: string) {
    onChange((list) => list.map((f, i) => (i === index ? { ...f, value } : f)));
  }

  return (
    <fieldset class="sign-in-with">
      <legend>Sign in with</legend>
      {entries.map(({ field, index }, n) => (
        <ProviderEntry
          key={String(index)}
          number={n + 1}
          itemId={itemId}
          value={field.value}
          onValue={(value) => {
            setValue(index, value);
          }}
          onRemove={() => {
            onChange((list) => list.filter((_, i) => i !== index));
          }}
        />
      ))}
      <button
        type="button"
        class="ghost add"
        onClick={() => {
          const used = new Set(entries.map((e) => parseProviderValue(e.field.value)?.provider));
          const next = PROVIDERS.find((p) => !used.has(p.slug))?.slug ?? '';
          onChange((list) => [
            ...list,
            { name: SIGN_IN_WITH_FIELD, value: next, type: FieldType.Text, linkedId: null },
          ]);
        }}
      >
        <Plus size={14} aria-hidden="true" /> Add sign-in provider
      </button>
    </fieldset>
  );
}

function ProviderEntry({
  number,
  itemId,
  value,
  onValue,
  onRemove,
}: {
  number: number;
  itemId: string | null;
  value: string;
  onValue: (value: string) => void;
  onRemove: () => void;
}) {
  const link = parseProviderValue(value);
  const known = link ? providerBySlug(link.provider) : null;
  // "Other" stays picked while the user types a name, even before it parses.
  const [other, setOther] = useState(Boolean(value) && !known);
  const [logins, setLogins] = useState<SearchHit[]>([]);
  const provider = known?.slug ?? null;

  useEffect(() => {
    const found = provider ? providerBySlug(provider) : null;
    if (!found) {
      setLogins([]);
      return;
    }
    let cancelled = false;
    sendMessage('vault:search', { query: '', url: providerUrl(found), type: CipherType.Login })
      .then((hits) => {
        if (!cancelled) setLogins(hits.filter((h) => h.siteMatch && h.id !== itemId));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [provider, itemId]);

  const linkedId = link?.linkedId ?? null;
  const label = `Sign-in provider ${String(number)}`;
  return (
    <div class="custom-field">
      <div class="row input-row">
        <select
          class="grow"
          aria-label={label}
          value={other ? OTHER : (provider ?? '')}
          onChange={(e) => {
            const picked = e.currentTarget.value;
            if (picked === OTHER) {
              setOther(true);
              onValue('');
            } else {
              setOther(false);
              onValue(picked);
            }
          }}
        >
          {PROVIDERS.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name}
            </option>
          ))}
          <option value={OTHER}>Other…</option>
        </select>
        <IconButton icon={X} label={`Remove ${label}`} onClick={onRemove} />
      </div>
      {other ? (
        <input
          value={value}
          aria-label={`${label} name`}
          placeholder="Provider name, like Acme SSO"
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => {
            onValue(e.currentTarget.value);
          }}
        />
      ) : (
        <select
          aria-label={`${label} account`}
          value={linkedId ?? ''}
          onChange={(e) => {
            if (!provider) return;
            onValue(formatProviderValue({ provider, linkedId: e.currentTarget.value || null }));
          }}
        >
          <option value="">Any {known?.name ?? ''} account</option>
          {logins.map((hit) => (
            <option key={hit.id} value={hit.id}>
              {hit.subtitle ? `${hit.subtitle} (${hit.name})` : hit.name}
            </option>
          ))}
          {linkedId && !logins.some((h) => h.id === linkedId) && (
            <option value={linkedId}>Linked login (not in your vault)</option>
          )}
        </select>
      )}
      {known?.saveOnly && (
        <p class="muted small">Vibepass remembers this provider but won’t click its button.</p>
      )}
    </div>
  );
}
