import { ArrowLeft, Eye, EyeOff, Plus, RefreshCw, X } from 'lucide-preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { isCodedError } from '../../shared/errors';
import { sendMessage } from '../../shared/messaging';
import { newDraft, normalizeCard, type NewItemType } from '../../vault/draft';
import { parseTotp } from '../../vault/totp';
import { toWebUrl } from '../../vault/uri';
import {
  CipherType,
  FieldType,
  type CardDraft,
  type DraftField,
  type AttachmentSummary,
  type FolderSummary,
  type IdentityDraft,
  type ItemDraft,
  type ItemOwner,
  type SaveTarget,
} from '../../vault/types';
import { pw } from '../actions';
import { usePopup } from '../context';
import { trackUnsaved } from '../unsaved';
import { errorMessage, hasMod, modLabel, withReprompt } from '../lib';
import { CollectionChecks } from './CollectionPicker';
import { CardFields, IdentityFields, SecretInput } from './DetailsEditor';
import { AttachmentsEditor } from './AttachmentsEditor';
import { IconButton } from './IconButton';
import { SshKeyFields } from './SshKeyFields';
import { isProviderField, prepareProviderFields, SignInWithEditor } from './SignInWithEditor';

interface Props {
  /** null creates a new item. */
  id: string | null;
  /** The type of a new item; an existing item keeps its own. */
  type: NewItemType;
  onSaved: (id: string) => void;
  onCancel: () => void;
}

const FIELD_TYPES: { type: FieldType; label: string }[] = [
  { type: FieldType.Text, label: 'Text' },
  { type: FieldType.Hidden, label: 'Hidden' },
  { type: FieldType.Boolean, label: 'Checkbox' },
];

/** A new login for the page the popup opened over: its address and a name from its host. */
function draftForTab(type: NewItemType, url: string | undefined): ItemDraft {
  const draft = newDraft(type);
  const page = url ? toWebUrl(url) : null;
  if (page && draft.login) {
    draft.name = page.hostname.replace(/^www\./, '');
    draft.login.uris = [{ uri: page.origin, match: null }];
  }
  return draft;
}

const NEW_TITLE: Record<NewItemType, string> = {
  [CipherType.Login]: 'New login',
  [CipherType.SecureNote]: 'New note',
  [CipherType.Card]: 'New card',
  [CipherType.Identity]: 'New identity',
  [CipherType.SshKey]: 'New SSH key',
};

/** Check a draft and tidy it for saving. Returns an error message instead when it can't save. */
function prepare(draft: ItemDraft): ItemDraft | string {
  if (!draft.name.trim()) return 'Give the item a name';
  const totp = draft.login?.totp.trim();
  if (totp) {
    try {
      parseTotp(totp);
    } catch {
      return 'The one-time password key isn’t valid. Paste the setup key or otpauth:// link.';
    }
  }
  if (draft.login) {
    const fields = prepareProviderFields(draft.fields);
    if (typeof fields === 'string') return fields;
    draft = { ...draft, fields };
  }
  if (draft.card) {
    const card = normalizeCard(draft.card);
    if (typeof card === 'string') return card;
    return { ...draft, card };
  }
  return draft;
}

/**
 * Edit an item, or create one. Saves with Mod+S or the Save button; Escape cancels. A save that
 * races another device asks before overwriting it.
 */
export function EditView({ id, type, onSaved, onCancel }: Props) {
  const ctx = usePopup();
  const [draft, setDraft] = useState<ItemDraft | null>(null);
  const [revisionDate, setRevisionDate] = useState<string | undefined>(undefined);
  const [restricted, setRestricted] = useState(false);
  const [folders, setFolders] = useState<FolderSummary[]>([]);
  const [targets, setTargets] = useState<SaveTarget[]>([]);
  /** Whether the user's own vault is shown in this browser, so new items can go there. */
  const [personal, setPersonal] = useState(true);
  /** Where the item is saved now (null while a new item loads) and where it will be saved. */
  const [savedOwner, setSavedOwner] = useState<ItemOwner | null>(null);
  const [owner, setOwner] = useState<ItemOwner>({ organizationId: null, collectionIds: [] });
  const [savedOrgName, setSavedOrgName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [attachments, setAttachments] = useState<AttachmentSummary[]>([]);
  /** A file is being added or deleted; the item's revision moves on when it finishes. */
  const [filesBusy, setFilesBusy] = useState(false);
  const filesBusyRef = useRef(false);
  const dirtyRef = useRef(false);
  /** An SSH key is being generated or imported, and isn't part of the draft yet. */
  const sshUnfinishedRef = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);

  // The full view asks before leaving or closing the tab with unsaved changes (issue #15).
  useEffect(() => trackUnsaved(() => dirtyRef.current || filesBusyRef.current), []);

  useEffect(() => {
    let cancelled = false;
    sendMessage('vault:folders').then(
      (list) => {
        if (!cancelled) setFolders(list);
      },
      () => undefined,
    );
    sendMessage('vault:save-targets').then(
      (list) => {
        if (cancelled) return;
        setTargets(list.targets);
        setPersonal(list.personal);
        // A new item starts in a vault this browser shows (issue #13).
        if (id === null && list.preferred) setOwner(list.preferred);
      },
      () => undefined,
    );
    if (id === null) {
      setDraft(draftForTab(type, ctx.tab?.url));
    } else {
      withReprompt(ctx.askPassword, (masterPassword) =>
        sendMessage('vault:edit', { id, ...pw(masterPassword) }),
      ).then(
        (item) => {
          if (cancelled) return;
          if (!item) {
            onCancel();
            return;
          }
          setDraft(item.draft);
          setRevisionDate(item.revisionDate);
          setRestricted(Boolean(item.restricted));
          setAttachments(item.attachments);
          setSavedOrgName(item.organization);
          setSavedOwner(item.owner);
          setOwner(item.owner);
        },
        (e: unknown) => {
          if (!cancelled) setError(errorMessage(e, 'Could not open this item'));
        },
      );
    }
    return () => {
      cancelled = true;
    };
    // Load once per item; the tab and dialogs don't change while the editor is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, type]);

  function change(update: (draft: ItemDraft) => ItemDraft) {
    dirtyRef.current = true;
    setDraft((current) => (current ? update(current) : current));
  }

  function changeLogin(patch: Partial<NonNullable<ItemDraft['login']>>) {
    change((d) => (d.login ? { ...d, login: { ...d.login, ...patch } } : d));
  }

  function changeCard(patch: Partial<CardDraft>) {
    change((d) => (d.card ? { ...d, card: { ...d.card, ...patch } } : d));
  }

  function changeIdentity(patch: Partial<IdentityDraft>) {
    change((d) => (d.identity ? { ...d, identity: { ...d.identity, ...patch } } : d));
  }

  function changeField(index: number, patch: Partial<DraftField>) {
    change((d) => ({
      ...d,
      fields: d.fields.map((f, i) => (i === index ? { ...f, ...patch } : f)),
    }));
  }

  function changeOwner(next: ItemOwner) {
    dirtyRef.current = true;
    setOwner(next);
  }

  async function generatePassword() {
    try {
      const { password } = await sendMessage('generator:generate', {});
      changeLogin({ password });
      setShowPassword(true);
    } catch (e) {
      ctx.toast(errorMessage(e, 'Could not generate a password'));
    }
  }

  async function cancel() {
    if (filesBusyRef.current) {
      if (!(await ctx.confirm('A file is still uploading. Stop and leave?', 'Stop'))) return;
    } else if (dirtyRef.current && !(await ctx.confirm('Discard your changes?', 'Discard'))) {
      return;
    }
    dirtyRef.current = false;
    filesBusyRef.current = false;
    onCancel();
  }

  async function save() {
    if (!draft || saving) return;
    if (sshUnfinishedRef.current) {
      setError('The new SSH key isn’t ready yet. Finish or cancel it, then save.');
      return;
    }
    if (id === null && draft.sshKey && !draft.sshKey.pending) {
      setError('Generate or import a key first');
      return;
    }
    if (filesBusyRef.current) {
      ctx.toast('Wait for the file to finish first');
      return;
    }
    const ready = prepare(draft);
    if (typeof ready === 'string') {
      setError(ready);
      return;
    }
    const target = targets.find((t) => t.id === owner.organizationId);
    if (owner.organizationId && owner.collectionIds.length === 0) {
      setError('Pick at least one collection');
      return;
    }
    const moving = id !== null && !savedOwner?.organizationId && target;
    if (moving) {
      const names = target.collections
        .filter((c) => owner.collectionIds.includes(c.id))
        .map((c) => c.name)
        .join(', ');
      const ok = await ctx.confirm(
        `Move this item to ${target.name}? Everyone with access to ${names} will see it, and it can’t be moved back to your own vault.`,
        'Move',
      );
      if (!ok) return;
    }
    setSaving(true);
    setError(null);
    const request = {
      id,
      draft: ready,
      owner,
      ...(revisionDate ? { revisionDate } : {}),
    };
    try {
      let saved;
      try {
        saved = await sendMessage('vault:save', request);
      } catch (e) {
        if (!isCodedError(e, 'conflict')) throw e;
        const overwrite = await ctx.confirm(
          'This item was changed on another device since you opened it. Save your version over it?',
          'Save mine',
        );
        if (!overwrite) return;
        saved = await sendMessage('vault:save', { ...request, overwrite: true });
      }
      dirtyRef.current = false;
      ctx.toast(moving ? `Moved to ${moving.name}` : id ? 'Saved' : 'Item added');
      onSaved(saved.id);
    } catch (e) {
      setError(errorMessage(e, 'Could not save'));
    } finally {
      setSaving(false);
    }
  }

  // Keep the latest handlers for the document-level shortcuts without re-binding each render.
  // A layout effect, so Ctrl+S pressed right after typing saves what was just typed (a plain
  // effect runs after paint, and the shortcut could save the draft from before the last key).
  const handlersRef = useRef({ save, cancel });
  useLayoutEffect(() => {
    handlersRef.current = { save, cancel };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.dialog')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        void handlersRef.current.cancel();
      } else if (hasMod(e) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handlersRef.current.save();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const login = draft?.login ?? null;
  const title = id ? 'Edit item' : NEW_TITLE[type];

  return (
    <main class="screen edit">
      <header class="row item-header">
        <IconButton icon={ArrowLeft} label="Cancel" onClick={() => void cancel()} />
        <h1 class="grow title">{title}</h1>
        <button
          type="button"
          class="primary fill"
          disabled={!draft || saving || filesBusy}
          title={`Save (${modLabel()}S)`}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </header>
      {error && (
        <p role="alert" class="error banner">
          {error}
        </p>
      )}
      {draft && (
        <form
          ref={formRef}
          class="stack form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label>
            Name
            <input
              value={draft.name}
              autoFocus
              required
              onInput={(e) => {
                const name = e.currentTarget.value;
                change((d) => ({ ...d, name }));
              }}
            />
          </label>
          {login && (
            <>
              <label>
                Username
                <input
                  value={login.username}
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(e) => {
                    changeLogin({ username: e.currentTarget.value });
                  }}
                />
              </label>
              <div class="labelled">
                <label for="edit-password">Password</label>
                <div class="row input-row">
                  <SecretInput
                    id="edit-password"
                    class="grow mono"
                    shown={showPassword}
                    value={login.password}
                    autocomplete="new-password"
                    onValue={(password) => {
                      changeLogin({ password });
                    }}
                  />
                  <IconButton
                    icon={showPassword ? EyeOff : Eye}
                    label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => {
                      setShowPassword((s) => !s);
                    }}
                  />
                  <IconButton
                    icon={RefreshCw}
                    label="Generate a password"
                    onClick={() => void generatePassword()}
                  />
                </div>
              </div>
              <label>
                One-time password key
                <input
                  class="mono"
                  value={login.totp}
                  placeholder="Setup key or otpauth:// link"
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(e) => {
                    changeLogin({ totp: e.currentTarget.value });
                  }}
                />
              </label>
              <fieldset>
                <legend>Websites</legend>
                {login.uris.map((uri, i) => (
                  <div class="row input-row" key={String(i)}>
                    <input
                      class="grow"
                      value={uri.uri}
                      aria-label={`Website ${String(i + 1)}`}
                      placeholder="https://example.com"
                      spellcheck={false}
                      onInput={(e) => {
                        const value = e.currentTarget.value;
                        changeLogin({
                          uris: login.uris.map((u, j) => (j === i ? { ...u, uri: value } : u)),
                        });
                      }}
                    />
                    <IconButton
                      icon={X}
                      label={`Remove website ${String(i + 1)}`}
                      onClick={() => {
                        changeLogin({ uris: login.uris.filter((_, j) => j !== i) });
                      }}
                    />
                  </div>
                ))}
                <button
                  type="button"
                  class="ghost add"
                  onClick={() => {
                    changeLogin({ uris: [...login.uris, { uri: '', match: null }] });
                  }}
                >
                  <Plus size={14} aria-hidden="true" /> Add website
                </button>
              </fieldset>
              {!restricted && (
                <SignInWithEditor
                  itemId={id}
                  fields={draft.fields}
                  onChange={(update) => {
                    change((d) => ({ ...d, fields: update(d.fields) }));
                  }}
                />
              )}
            </>
          )}
          {draft.card && <CardFields card={draft.card} onChange={changeCard} />}
          {draft.identity && <IdentityFields identity={draft.identity} onChange={changeIdentity} />}
          {draft.sshKey && (
            <SshKeyFields
              sshKey={draft.sshKey}
              existing={id !== null}
              restricted={restricted}
              onChange={(sshKey) => {
                change((d) => ({ ...d, sshKey }));
              }}
              onUnfinished={(unfinished) => {
                if (unfinished) dirtyRef.current = true;
                sshUnfinishedRef.current = unfinished;
              }}
            />
          )}
          <label>
            Notes
            <textarea
              rows={3}
              value={draft.notes}
              onInput={(e) => {
                const notes = e.currentTarget.value;
                change((d) => ({ ...d, notes }));
              }}
            />
          </label>
          {restricted ? (
            <p>Login and custom fields are protected by your organization.</p>
          ) : (
            <fieldset>
              <legend>Custom fields</legend>
              {draft.fields.map((field, i) =>
                draft.login && isProviderField(field) ? null : field.type === FieldType.Linked ? (
                  <p class="muted small" key={String(i)}>
                    {field.name || 'Field'}: linked field, kept as is
                  </p>
                ) : (
                  <div class="custom-field" key={String(i)}>
                    <div class="row input-row">
                      <input
                        class="grow"
                        value={field.name}
                        aria-label={`Field ${String(i + 1)} name`}
                        placeholder="Name"
                        onInput={(e) => {
                          changeField(i, { name: e.currentTarget.value });
                        }}
                      />
                      <select
                        value={String(field.type)}
                        aria-label={`Field ${String(i + 1)} type`}
                        onChange={(e) => {
                          const picked = e.currentTarget.value;
                          const next =
                            FIELD_TYPES.find((t) => String(t.type) === picked)?.type ??
                            FieldType.Text;
                          changeField(i, {
                            type: next,
                            value:
                              next === FieldType.Boolean
                                ? field.value === 'true'
                                  ? 'true'
                                  : 'false'
                                : field.value,
                          });
                        }}
                      >
                        {FIELD_TYPES.map((t) => (
                          <option key={t.type} value={String(t.type)}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                      <IconButton
                        icon={X}
                        label={`Remove field ${String(i + 1)}`}
                        onClick={() => {
                          change((d) => ({ ...d, fields: d.fields.filter((_, j) => j !== i) }));
                        }}
                      />
                    </div>
                    {field.type === FieldType.Boolean ? (
                      <label class="check">
                        <input
                          type="checkbox"
                          checked={field.value === 'true'}
                          onChange={(e) => {
                            changeField(i, { value: e.currentTarget.checked ? 'true' : 'false' });
                          }}
                        />
                        {field.name || 'Value'}
                      </label>
                    ) : (
                      <SecretInput
                        class={field.type === FieldType.Hidden ? 'mono' : undefined}
                        shown={field.type !== FieldType.Hidden}
                        value={field.value}
                        label={`Field ${String(i + 1)} value`}
                        placeholder="Value"
                        autocomplete="off"
                        onValue={(value) => {
                          changeField(i, { value });
                        }}
                      />
                    )}
                  </div>
                ),
              )}
              <button
                type="button"
                class="ghost add"
                onClick={() => {
                  change((d) => ({
                    ...d,
                    fields: [
                      ...d.fields,
                      { name: '', value: '', type: FieldType.Text, linkedId: null },
                    ],
                  }));
                }}
              >
                <Plus size={14} aria-hidden="true" /> Add field
              </button>
            </fieldset>
          )}
          {id !== null && (
            <AttachmentsEditor
              itemId={id}
              attachments={attachments}
              revisionDate={revisionDate}
              isDirty={() => dirtyRef.current}
              onChange={(change) => {
                setAttachments(change.attachments);
                if (change.revisionDate) setRevisionDate(change.revisionDate);
              }}
              onBusy={(busy) => {
                filesBusyRef.current = busy;
                setFilesBusy(busy);
              }}
            />
          )}
          <OwnerPicker
            targets={targets}
            personal={personal}
            savedOwner={savedOwner}
            savedOrgName={savedOrgName}
            owner={owner}
            onChange={changeOwner}
          />
          {
            <label>
              Folder
              <select
                value={draft.folderId ?? ''}
                onChange={(e) => {
                  const folderId = e.currentTarget.value || null;
                  change((d) => ({ ...d, folderId }));
                }}
              >
                <option value="">No folder</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          }
          <label class="check">
            <input
              type="checkbox"
              checked={draft.favorite}
              onChange={(e) => {
                const favorite = e.currentTarget.checked;
                change((d) => ({ ...d, favorite }));
              }}
            />
            Favorite
          </label>
          <label class="check">
            <input
              type="checkbox"
              checked={draft.reprompt}
              onChange={(e) => {
                const reprompt = e.currentTarget.checked;
                change((d) => ({ ...d, reprompt }));
              }}
            />
            Ask for my master password before showing or filling
          </label>
          {/* Enter in a field submits; the visible Save button lives in the header. */}
          <button type="submit" hidden tabIndex={-1} />
        </form>
      )}
    </main>
  );
}

interface OwnerPickerProps {
  targets: SaveTarget[];
  personal: boolean;
  /** Where an existing item is saved now; null for a new item. */
  savedOwner: ItemOwner | null;
  savedOrgName: string | null;
  owner: ItemOwner;
  onChange: (owner: ItemOwner) => void;
}

/**
 * Where the item is saved: the user's own vault or an organization, and the organization's
 * collections. A personal item can move into an organization; an organization item stays in
 * its organization, but its collections can change. Hidden for people with no organizations.
 */
function OwnerPicker({
  targets,
  personal,
  savedOwner,
  savedOrgName,
  owner,
  onChange,
}: OwnerPickerProps) {
  const fixedOrg = savedOwner?.organizationId ?? null;
  if (targets.length === 0 && !fixedOrg) return null;
  // My vault is offered unless this browser hides it; an item already there keeps it.
  const offerPersonal = fixedOrg === null && (personal || Boolean(savedOwner));
  const target = targets.find((t) => t.id === owner.organizationId);

  return (
    <>
      <label>
        Saved in
        <select
          value={owner.organizationId ?? ''}
          disabled={fixedOrg !== null}
          onChange={(e) => {
            const organizationId = e.currentTarget.value || null;
            const next = targets.find((t) => t.id === organizationId);
            const writable = next?.collections.filter((c) => !c.readOnly) ?? [];
            // One collection to choose from is chosen for you.
            const only = writable.length === 1 && writable[0] ? [writable[0].id] : [];
            onChange({ organizationId, collectionIds: organizationId ? only : [] });
          }}
        >
          {offerPersonal && <option value="">My vault</option>}
          {fixedOrg !== null && !targets.some((t) => t.id === fixedOrg) && (
            <option value={fixedOrg}>{savedOrgName ?? 'Organization'}</option>
          )}
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      {target && (
        <CollectionChecks
          collections={target.collections}
          saved={savedOwner?.collectionIds ?? []}
          selected={owner.collectionIds}
          onChange={(collectionIds) => {
            onChange({ ...owner, collectionIds });
          }}
        />
      )}
      {!fixedOrg && savedOwner && target && (
        <p class="muted small">
          Moving shares this item with everyone who can see these collections.
        </p>
      )}
    </>
  );
}
