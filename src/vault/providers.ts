/**
 * "Sign in with" providers (issue #11): a login for a site the user signs in to through another
 * account (Netlify through GitHub). It is an ordinary Login cipher whose website is the target
 * site, with one text custom field named `Sign in with` per provider. The field's value is the
 * provider's slug, optionally followed by a colon and the id of the Login item for the provider
 * account: `github` or `github:<cipher id>`. Official clients show it as a custom field; other
 * Vibepass installs parse it, so the format must stay stable.
 *
 * No crypto here, so the popup and content script can use it.
 */

/** The custom field's name. Matched without regard to case or surrounding spaces. */
export const SIGN_IN_WITH_FIELD = 'Sign in with';

export interface Provider {
  /** Stable id stored in the field value. Lowercase letters, digits, and dashes. */
  slug: string;
  /** Display name: "Sign in with GitHub". */
  name: string;
  /** Registrable domains (and hosts) of the provider's own sign-in pages. */
  domains: readonly string[];
  /** Other names sites use on their buttons ("Twitter" for X). */
  aliases?: readonly string[];
  /** Paths and query strings that name the provider in sites' OAuth links. */
  hrefHints?: readonly string[];
  /**
   * Remember only: Vibepass doesn't click its button (1Password treats Okta the same way,
   * because company sign-in pages vary too much to find the right button).
   */
  saveOnly?: boolean;
}

/** The providers Vibepass knows, in the order the editor offers them. */
export const PROVIDERS: readonly Provider[] = [
  {
    slug: 'github',
    name: 'GitHub',
    domains: ['github.com'],
    hrefHints: ['github.com/login/oauth'],
  },
  {
    slug: 'google',
    name: 'Google',
    domains: ['google.com', 'accounts.google.com'],
    hrefHints: ['accounts.google.com/o/oauth2', 'accounts.google.com/signin/oauth'],
  },
  {
    slug: 'apple',
    name: 'Apple',
    domains: ['apple.com', 'appleid.apple.com'],
    hrefHints: ['appleid.apple.com/auth/authorize'],
  },
  {
    slug: 'microsoft',
    name: 'Microsoft',
    domains: ['microsoftonline.com', 'live.com', 'microsoft.com'],
    aliases: ['Azure AD', 'Entra ID', 'Office 365'],
    hrefHints: ['login.microsoftonline.com', 'login.live.com/oauth20'],
  },
  {
    slug: 'facebook',
    name: 'Facebook',
    domains: ['facebook.com'],
    aliases: ['Meta'],
    hrefHints: ['facebook.com/dialog/oauth', 'facebook.com/v'],
  },
  {
    slug: 'slack',
    name: 'Slack',
    domains: ['slack.com'],
    hrefHints: ['slack.com/oauth', 'slack.com/openid'],
  },
  {
    slug: 'discord',
    name: 'Discord',
    domains: ['discord.com'],
    hrefHints: ['discord.com/oauth2', 'discord.com/api/oauth2'],
  },
  {
    slug: 'x',
    name: 'X',
    domains: ['x.com', 'twitter.com'],
    aliases: ['Twitter'],
    hrefHints: ['twitter.com/i/oauth2', 'x.com/i/oauth2', 'api.twitter.com/oauth'],
  },
  {
    slug: 'amazon',
    name: 'Amazon',
    domains: ['amazon.com'],
    hrefHints: ['amazon.com/ap/oa'],
  },
  { slug: 'okta', name: 'Okta', domains: ['okta.com'], saveOnly: true },
];

/** One provider link on an item. `linkedId` is null for a generic link (any account). */
export interface ProviderLink {
  provider: string;
  linkedId: string | null;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function providerBySlug(slug: string): Provider | null {
  return PROVIDERS.find((p) => p.slug === slug) ?? null;
}

/** The provider's display name, or the slug itself for one Vibepass doesn't know. */
export function providerName(slug: string): string {
  return providerBySlug(slug)?.name ?? slug;
}

/** Whether a custom field is a "Sign in with" field. */
export function isSignInWithField(name: string): boolean {
  return name.trim().toLowerCase() === SIGN_IN_WITH_FIELD.toLowerCase();
}

/**
 * Turn what the user typed as a provider into a slug: "GitHub" becomes `github`, "Twitter"
 * becomes `x`, "Acme SSO" becomes `acme-sso`. Null when nothing usable is left.
 */
export function toSlug(text: string): string | null {
  const plain = text.trim().toLowerCase();
  const known = PROVIDERS.find(
    (p) =>
      p.slug === plain ||
      p.name.toLowerCase() === plain ||
      p.aliases?.some((a) => a.toLowerCase() === plain),
  );
  if (known) return known.slug;
  const slug = plain
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return SLUG.test(slug) ? slug : null;
}

/**
 * Read a field value. Accepts the provider's name as well as its slug, since people type these
 * by hand in other clients. Null when the value isn't a provider.
 */
export function parseProviderValue(value: string | null): ProviderLink | null {
  if (!value) return null;
  const colon = value.indexOf(':');
  const head = colon === -1 ? value : value.slice(0, colon);
  const tail = colon === -1 ? '' : value.slice(colon + 1).trim();
  const provider = toSlug(head);
  if (!provider) return null;
  return { provider, linkedId: tail || null };
}

/** The value stored in the field. */
export function formatProviderValue(link: ProviderLink): string {
  return link.linkedId ? `${link.provider}:${link.linkedId}` : link.provider;
}

/** Every provider link in an item's custom fields, first one per provider. */
export function providerLinks(
  fields: readonly { name: string; value: string | null; type: number }[],
): ProviderLink[] {
  const out: ProviderLink[] = [];
  for (const field of fields) {
    // Text fields only: a hidden field with this name is something else the user keeps.
    if (field.type !== 0 || !isSignInWithField(field.name)) continue;
    const link = parseProviderValue(field.value);
    if (link && !out.some((l) => l.provider === link.provider)) out.push(link);
  }
  return out;
}

/** Whether a registrable domain or host belongs to the provider. */
export function isProviderDomain(provider: Provider, host: string): boolean {
  const h = host.toLowerCase();
  return provider.domains.some((d) => h === d || h.endsWith(`.${d}`));
}

/** The provider whose sign-in pages are on this host, if any. */
export function providerForHost(host: string): Provider | null {
  return PROVIDERS.find((p) => isProviderDomain(p, host)) ?? null;
}

/** An address to look up the provider's own logins with (its first domain). */
export function providerUrl(provider: Provider): string {
  const first = provider.domains[0] ?? `${provider.slug}.com`;
  return `https://${first}/`;
}
