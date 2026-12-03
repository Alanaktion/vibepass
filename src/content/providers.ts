/**
 * Find a site's "Sign in with <provider>" button (issue #11). Clicking it is all Vibepass does:
 * the browser follows the site's own OAuth link, so Vibepass never handles the protocol.
 *
 * Buttons are scored on what people see (the label, an icon's alt text), what the link points
 * to (an OAuth path naming the provider), and what the markup calls it (data-provider, ids).
 * Curated selectors for sites the heuristic misses live in `provider-rules.json`, keyed by host,
 * and win over the heuristic.
 */
import { providerBySlug, isProviderDomain, PROVIDERS, type Provider } from '../vault/providers';
import rules from './provider-rules.json';

const CLICKABLE =
  'button, a[href], [role="button"], [role="link"], input[type="submit"], input[type="button"], input[type="image"]';

/** "Continue with", "Sign in using", "Log in via" and friends, in front of a provider's name. */
const VERB =
  '(?:continue|sign\\s*-?\\s*in|sign\\s*-?\\s*up|log\\s*-?\\s*in|login|signin|connect|register|authenticate|auth|join|use)';
const JOIN = '(?:with|using|via|through|by)';

/** How sure a candidate is. A button needs at least STRONG, or LIKELY with nothing better. */
const STRONG = 3;
const LIKELY = 2;

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namesOf(provider: Provider): string[] {
  return [provider.name, ...(provider.aliases ?? [])];
}

/** Every element in the document matching the selector, through open shadow roots. */
function deepQuery(root: Document | ShadowRoot, selector: string): Element[] {
  const out: Element[] = Array.from(root.querySelectorAll(selector));
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot) out.push(...deepQuery(el.shadowRoot, selector));
  }
  return out;
}

function isShown(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden || el.closest('[hidden], [aria-hidden="true"]')) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

/** The element's text, with a space between nodes ("GitHub logo" + "Log in" stay apart). */
function textOf(el: Element): string {
  const out: string[] = [];
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue) out.push(node.nodeValue);
  }
  return out.join(' ');
}

/** What a person reads on the element: its text, label, and icon alt text. */
function labelOf(el: Element): string {
  const parts = [
    textOf(el),
    el.getAttribute('aria-label'),
    el.getAttribute('title'),
    el instanceof HTMLInputElement ? el.value || el.alt : null,
    ...Array.from(el.querySelectorAll('img[alt], svg title, [aria-label]')).map(
      (child) => child.getAttribute('alt') ?? child.getAttribute('aria-label') ?? child.textContent,
    ),
  ];
  return parts
    .filter((p): p is string => Boolean(p))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Score one element for one provider. Negative rules it out. */
export function scoreButton(el: Element, provider: Provider): number {
  const names = namesOf(provider).map((n) => escape(n.toLowerCase()));
  const nameRe = `(?:${names.join('|')})`;
  let score = 0;

  const href = el instanceof HTMLAnchorElement ? el.href : (el.getAttribute('formaction') ?? '');
  if (href) {
    let url: URL | null;
    try {
      url = new URL(href, location.href);
    } catch {
      url = null;
    }
    const lower = href.toLowerCase();
    if (provider.hrefHints?.some((hint) => lower.includes(hint))) score = Math.max(score, STRONG);
    if (url) {
      const path = `${url.pathname}${url.search}`.toLowerCase();
      const slug = escape(provider.slug);
      const oauthPath = new RegExp(
        `(?:/|^)(?:auth|oauth2?|login|signin|sign-in|sso|connect|social|users/auth|accounts?/[a-z]+)/${slug}(?:[/?#_-]|$)`,
      );
      const oauthQuery = new RegExp(
        `[?&](?:provider|connection|strategy|idp|identity_provider|social|type)=${slug}(?:&|$)`,
      );
      if (oauthPath.test(path) || oauthQuery.test(path)) score = Math.max(score, STRONG);
      // A plain link to the provider (a footer "GitHub" link to the company's repos) is not a
      // sign-in button, unless it is an OAuth link the hints above already caught.
      if (isProviderDomain(provider, url.hostname) && score < STRONG) return -1;
    }
  }

  const label = labelOf(el);
  if (label) {
    if (
      new RegExp(
        `\\b${VERB}\\b.{0,20}?\\b${JOIN}\\s+(?:your\\s+|the\\s+|an?\\s+)?${nameRe}\\b`,
      ).test(label)
    ) {
      score = Math.max(score, STRONG);
    } else if (new RegExp(`^(?:${nameRe})(?:\\s+(?:account|login|sign in|sso))?$`).test(label)) {
      // An icon button labeled only "GitHub".
      score = Math.max(score, LIKELY);
    } else if (new RegExp(`\\b${nameRe}\\b`).test(label) && label.length <= 40) {
      score = Math.max(score, 1);
    }
  }

  const provided = (el.getAttribute('data-provider') ?? el.getAttribute('data-provider-id') ?? '')
    .trim()
    .toLowerCase();
  if (provided === provider.slug || namesOf(provider).some((n) => n.toLowerCase() === provided)) {
    score = Math.max(score, STRONG);
  }
  const markup = [
    el.id,
    el.getAttribute('name'),
    el.getAttribute('data-testid'),
    el.getAttribute('data-test'),
    el.getAttribute('data-qa'),
    el.getAttribute('class'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (new RegExp(`(?:^|[^a-z0-9])${escape(provider.slug)}(?:[^a-z0-9]|$)`).test(markup)) {
    score += 1;
  }
  return score;
}

interface RuleSet {
  hosts: Record<string, Record<string, string[]>>;
}

/** Curated selectors for this host and provider, most specific host first. */
function ruleSelectors(host: string, slug: string): string[] {
  const hosts = (rules as RuleSet).hosts;
  const labels = host.toLowerCase().split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const selectors = hosts[labels.slice(i).join('.')]?.[slug];
    if (selectors) return selectors;
  }
  return [];
}

/** The page's button for this provider, or null when nothing is a confident match. */
export function findProviderButton(slug: string, root: Document = document): HTMLElement | null {
  const provider = providerBySlug(slug);
  for (const selector of ruleSelectors(location.hostname, slug)) {
    const hit = deepQuery(root, selector).find(isShown);
    if (hit instanceof HTMLElement) return hit;
  }
  if (!provider) return null;

  let best: { el: HTMLElement; score: number } | null = null;
  const seen = new Set<Element>();
  for (const candidate of deepQuery(root, CLICKABLE)) {
    // A button inside a link (or the other way round) counts once, as the outer one.
    const outer = candidate.parentElement?.closest(CLICKABLE) ?? candidate;
    if (seen.has(outer)) continue;
    seen.add(outer);
    if (!(outer instanceof HTMLElement) || !isShown(outer)) continue;
    const score = scoreButton(outer, provider);
    if (score > (best?.score ?? 0)) best = { el: outer, score };
  }
  return best && best.score >= LIKELY ? best.el : null;
}

/**
 * Click the first provider in order whose button the page has. Returns its slug, or null when
 * none was found (the user then clicks it themselves).
 */
export function clickProviderButton(slugs: readonly string[]): string | null {
  for (const slug of slugs) {
    if (providerBySlug(slug)?.saveOnly) continue;
    const button = findProviderButton(slug);
    if (button) {
      button.scrollIntoView({ block: 'center' });
      button.click();
      return slug;
    }
  }
  return null;
}

/**
 * Which provider's sign-in button a click landed on, for the save banner: the clickable element
 * on the click's path that a curated rule or the heuristic names. Null for anything else.
 */
export function providerOfClick(path: readonly EventTarget[]): string | null {
  const el = path.find((t): t is Element => t instanceof Element && t.matches(CLICKABLE));
  if (!el) return null;
  for (const provider of PROVIDERS) {
    if (ruleSelectors(location.hostname, provider.slug).some((sel) => el.matches(sel))) {
      return provider.slug;
    }
  }
  let best: { slug: string; score: number } | null = null;
  for (const provider of PROVIDERS) {
    const score = scoreButton(el, provider);
    if (score > (best?.score ?? 0)) best = { slug: provider.slug, score };
  }
  return best && best.score >= LIKELY ? best.slug : null;
}
