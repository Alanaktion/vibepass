# ADR 0007: "Sign in with" provider logins

Date: 2026-12-03. Status: accepted.

## Context

Issue #11: many sites are signed in to through another account (Netlify through GitHub, Vercel
through Google). 1Password remembers the provider per site and signs in through it. Vibepass has
to do this on an unchanged Bitwarden or Vaultwarden server, so official clients must keep
syncing and opening these items.

## Decisions

**An ordinary Login with one custom field per provider.** No new cipher type and no server
change. The login's website is the target site only (so it never matches on github.com), its
password is empty, and each provider is a text custom field named `Sign in with` whose value is
the provider's slug, optionally with the id of the provider login to use: `github` or
`github:<cipher id>`. Alan picked one field per provider (2026-12-03) over a comma list or JSON,
because it stays readable and editable by hand in the official clients, like 1Password's own
field. The format is parsed by other Vibepass installs, so it is stable; names typed by hand
("GitHub", "Twitter") are read too. Code: `src/vault/providers.ts`. A link to a login the vault
no longer has falls back to "any account".

**Clicking the button is the whole protocol.** On the site, filling a provider-only login clicks
the site's provider button (`content:click-provider`), and the browser follows the site's own
OAuth link. Buttons are found by label ("Continue with GitHub"), OAuth link, and markup, through
open shadow roots, with curated selectors in `src/content/provider-rules.json` winning. Plain
links to the provider (a footer "GitHub" link) are ruled out. If no button is found, Vibepass
says so and the user clicks it. Okta is remembered but never clicked, as in 1Password. Only a
slug goes to the page.

**Saving waits for the return.** A trusted click on a provider button, with saving on, tells the
worker the site and provider. When the tab is next on the site (after the provider, or after a
few seconds), the save banner offers to remember it, as a new login or on a login the site
already has, linked to one of the user's provider logins. Detecting "signed in" reliably isn't
possible, so the user confirms. The save banner never offers to put a password onto a
provider-only login.

**The chain fills the provider's page without a new gesture, held to the chain.** This is the
one change to the "fill only on a gesture" rule, approved by Alan (2026-12-03). A chain starts
only from a gesture on a "Sign in with" login (Sign in in the popup, Enter, the shortcut, or the
inline menu): the worker opens the site in a new tab if the user is elsewhere, clicks the
provider button, and on the provider's pages fills the linked login, then forgets the chain
when the tab is back on the site (`src/background/sign-in-chain.ts`). The fill happens only:

- in the tab the chain belongs to, within 5 minutes of its start, while unlocked;
- on the provider's own https domains (the built-in list), on a page with a login form;
- for the linked login only, through the usual fill checks (saved for that page), never a
  re-prompt item, and never for a generic link (the inline menu works as usual there);
- once per page, and on at most three pages per chain (username page, password page, a retry).

Account choosers and consent pages have no login form, so the chain waits for the user there.
Auto-submit of the provider's form is a separate setting, off by default, and applies only
inside a chain, so a page can't use it to have any login submitted.

## Consequences

- Button detection is site-specific and will need curated rules over time; Vibepass falls back
  to asking the user to click, as 1Password does.
- Providers that sign in in a popup window or with script (Apple, Google One Tap) aren't
  followed by the chain yet: the popup window is another tab. The save banner still works when
  the opener reloads.
- Buttons in cross-origin frames aren't clicked.
