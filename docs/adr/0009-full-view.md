# ADR 0009: Full view in a tab

Date: 2026-12-04. Status: accepted.

## Context

Issue #15: the popup is bad at bulk work and long edits, because it is small and closes when it
loses focus. A full-page view, like the web vault, but inside the extension, fixes both without a
new platform: the popup is already a web page that talks to the worker over messages.

## Decisions

**Same page, same worker.** The full view is `popup/index.html?full=1` opened as a tab
(`src/shared/full-view.ts`). It renders the same `App`, so lock, unlock, setup, live sync, and
auto-lock work as in the popup; when unlocked it lays out a sidebar, the list, and the open item
side by side (`src/popup/full/`). No new build target and no new permission: the worker opens it
with `tabs.create` on an extension URL. The popup's bottom bar and item header open it, and an
"Open the full view" command has no default key (Chrome allows four suggested keys).

**No current-site context, no fill (Alan, 2026-12-04).** Whatever tab is active when it opens
changes nothing. The full view shows the whole vault with no "suggested for this site" group and
offers copy and open, never fill. The worker also refuses `autofill:fill` and
`autofill:sign-in` aimed at the asking page's own tab.

**Re-prompt grants last 5 minutes in a tab (Alan, 2026-12-04).** A popup's grant lasts until it
closes, which is minutes. A tab can stay open for days, so a full view's session (port prefix
`vibepass-full:`, or any extension page in a tab) keeps the grant for 5 minutes after the
password was entered, then asks again (`FULL_VIEW_GRANT_MS` in `src/background/reprompt.ts`).

**Bulk actions are one worker message.** `vault:bulk` trashes, favorites, unfavorites, or moves
to a folder, up to 1,000 items, four server calls at a time. Each item uses the same call as the
one-item action (soft delete, or the partial update for folder and favorite), so nothing is
re-encrypted and nothing new reaches the server API; the changes are applied to the cache and
shown once at the end. Failures are reported per item and the rest go ahead. Moving into an
organization re-encrypts, so it stays a one-item action in the editor. Bulk actions are writes:
they need `allowEdits`, and the list shows checkboxes only when it is on.

**Unsaved edits are guarded.** The open editor registers its dirty state
(`src/popup/unsaved.ts`); the full view asks before switching panes, and `beforeunload` asks
before the tab closes or reloads.

**Deep links.** `?full=1&view=item&id=…` (also `edit`, `settings`, `generator`, `trash`) opens
the full view on that pane, and the full view keeps its URL in step, so a reload or a bookmark
comes back to the same item. The same routing would carry over to a standalone web vault.

## Consequences

- The vault list filters by category, favorites, folder, and vault on the page from the search
  results the worker already returns; no new search parameters.
- Not yet: keyboard shortcuts for checking items (checkboxes are reachable with Tab and Space),
  a bulk restore or delete forever in the trash, and bulk move into an organization.
