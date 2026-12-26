# ADR 0008: Vault scopes per browser profile

Date: 2026-12-03. Status: accepted.

## Context

Issue #13: limit Vibepass to some vaults, like 1Password's vault toggles in its extension. The
main use is work and personal browser profiles signed in to the same account: the work profile
shows only the Work organization, the personal profile only the user's own vault. The issue asks
for a minimal, organization-only version that leaves room for finer scopes later.

## Decisions

**A scope is a prefixed string id.** `personal` for items with no organization, `org:<id>` for an
organization's items. An item belongs to a list of scopes (`scopesOf`, one today) and is in scope
when any of them is enabled (`isCipherInScope` in `src/vault/scope.ts`). A later
`collection:<id>` or `folder:<id>` kind adds entries to `scopesOf` and to Settings without
changing what is stored or how it is checked.

**Stored in `storage.local`, per browser profile.** `vaultScopes` holds the account id and the
enabled, known, and newly seen scope ids: no names and no vault data. It never goes to the server
or the vault, so two profiles (or two devices) choose for themselves, and the official clients
see nothing different. Another account starts over.

**Fail closed for new organizations.** The first time, every scope is enabled (today's
behaviour). After that, an organization not seen before starts hidden and is marked new; the
Settings row says so until the user has looked at the list. Anything not in the enabled list is
hidden. At least one scope stays on.

**One filter in the worker, at the vault.** `VaultState` keeps every item but serves only those
in scope: `items`, `summary(id)`, `raw(id)`, the trash, and the search index (rebuilt when the
setting changes). Search, the inline menu, the keyboard shortcut, fill on page load, the "Sign in
with" chain, TOTP, and passkeys all read through these, so a hidden item can't be listed, opened,
filled, or changed by id. The popup gets nothing to filter. Only `allItems` sees everything, and
it is used for one thing: telling the save banner that the site's login is in a hidden vault.

**New items go to a shown vault.** With no owner given, a new item goes to the user's own vault
when it is shown, otherwise to the first shown organization they can add to, in its first
writable collection. The editor starts there and offers only shown vaults; the save banner says
where it saves ("Saves to Work · Engineering") and, when the site's login is hidden, that this
makes a new one. The save goes to the place the banner or passkey prompt named, even if a sync
has since changed the default; if that place can't be used anymore, it asks again. Saving into a hidden vault is refused in the worker. With no shown vault that
can take new items, the save banner isn't offered.

## Not a security boundary

Sync still pulls every item and the worker holds them all decrypted while unlocked. Turning a
vault back on is a setting change, with no password asked. This is isolation and protection
against filling the wrong account, not access control; real separation needs separate accounts.

## Later

Collection and folder scopes, per-site overrides, a scope switcher in the popup, a collection
picker in the save banner, and asking for the master password to change scopes.
