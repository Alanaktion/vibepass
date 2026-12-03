/**
 * "Sign in with" chains (issue #11, phase 3; ADR 0007). The user starts one with a gesture: Sign
 * in from the popup, Enter, the shortcut, or the inline menu on a "Sign in with" login. Vibepass
 * opens the site if needed, clicks its provider button, and on the provider's own sign-in pages
 * fills the linked provider login, then forgets the chain when the tab is back on the site.
 *
 * The fill on the provider's pages has no gesture of its own, so it is held to the chain: only in
 * the tab the chain belongs to, only on the provider's https domains, only the linked login (and
 * only where the usual fill checks say it is saved for the page), never a re-prompt item, at most
 * once per page and MAX_FILLS per chain, within CHAIN_MS of the start. A form is submitted only
 * when the user turned on `signInWithAutoSubmit`, and only inside a chain.
 */
import type { FillResult } from '../shared/messages';
import type { Settings } from '../storage/settings';
import { parseUri } from '../vault/match';
import { isProviderDomain, providerBySlug } from '../vault/providers';
import type { VaultState } from '../vault/state';
import { CipherType } from '../vault/types';
import { toWebUrl } from '../vault/uri';

/** How long a chain lasts from its start: long enough for a slow provider and a 2FA step. */
export const CHAIN_MS = 5 * 60_000;

/** Provider pages a chain fills at most (username page, password page, and a retry). */
export const MAX_FILLS = 3;

/** How long the content script looks for the provider button on a page that is still loading. */
export const BUTTON_WAIT_MS = 5_000;

export interface ChainDeps {
  vault: VaultState;
  settings(): Promise<Settings>;
  /** Open the site in a new, active tab; resolves to its id. */
  openTab(url: string): Promise<number>;
  /** Ask the tab's top page to click the first of these providers' buttons. */
  clickProvider(
    tabId: number,
    origin: string,
    providers: string[],
    wait: number,
  ): Promise<string | null>;
  /** The usual login fill, with its saved-for-this-page checks. */
  fill(request: { tabId: number; id: string; submit: boolean }): Promise<FillResult>;
  now(): number;
}

interface Chain {
  itemId: string;
  provider: string;
  /** The linked provider login, if the item names one the vault has. */
  linkedId: string | null;
  /** Registrable domain of the site being signed in to. */
  domain: string;
  /** Still on the site, waiting for the provider button; or the button was clicked. */
  stage: 'site' | 'provider';
  started: number;
  fills: number;
  /** The last provider page filled, so a page is filled once. */
  filledUrl: string | null;
}

export function createSignInChains(deps: ChainDeps) {
  const chains = new Map<number, Chain>();

  function live(tabId: number): Chain | null {
    const chain = chains.get(tabId);
    if (!chain) return null;
    if (deps.now() - chain.started > CHAIN_MS || !deps.vault.isUnlocked) {
      chains.delete(tabId);
      return null;
    }
    return chain;
  }

  /** The linked login, if it is still in the vault and can fill without a re-prompt. */
  function linkedFor(itemId: string, provider: string): string | null {
    const link = deps.vault.summary(itemId)?.providers?.find((l) => l.provider === provider);
    const linked = link?.linkedId ? deps.vault.summary(link.linkedId) : null;
    if (!linked || linked.type !== CipherType.Login || linked.reprompt) return null;
    return linked.id;
  }

  function create(
    tabId: number,
    itemId: string,
    provider: string,
    domain: string,
    stage: Chain['stage'],
  ) {
    chains.set(tabId, {
      itemId,
      provider,
      linkedId: linkedFor(itemId, provider),
      domain,
      stage,
      started: deps.now(),
      fills: 0,
      filledUrl: null,
    });
  }

  /** A provider button was clicked in this tab on the user's behalf: follow it to the provider. */
  function clicked(tabId: number, itemId: string, provider: string, siteUrl: string): void {
    const page = parseUri(siteUrl);
    if (page) create(tabId, itemId, provider, page.domain, 'provider');
  }

  /**
   * Open the item's site in a new tab and sign in from there. Returns the provider it will use.
   * The site's first web address is opened, so it should be the sign-in page.
   */
  async function open(itemId: string, provider?: string): Promise<string> {
    const summary = deps.vault.summary(itemId);
    if (!summary) throw new Error('That item is no longer in your vault');
    const links = (summary.providers ?? []).filter((l) => !providerBySlug(l.provider)?.saveOnly);
    const link = provider === undefined ? links[0] : links.find((l) => l.provider === provider);
    if (!link) throw new Error(`“${summary.name}” has no provider Vibepass can sign in with`);
    const url = summary.uris.map((u) => toWebUrl(u.uri)).find((u) => u !== null);
    const page = url ? parseUri(url.href) : null;
    if (!url || !page) throw new Error(`Add the site’s address to “${summary.name}” first`);
    const tabId = await deps.openTab(url.href);
    create(tabId, itemId, link.provider, page.domain, 'site');
    return link.provider;
  }

  /** A top page loaded in a tab. Moves the tab's chain along, if it has one. */
  async function pageLoaded(tabId: number, url: string, loginForms: number): Promise<void> {
    const chain = live(tabId);
    const page = parseUri(url);
    if (!chain || !page) return;
    if (page.domain === chain.domain) {
      if (chain.stage === 'provider') {
        // Back on the site: signed in (or the user turned back). Done.
        chains.delete(tabId);
        return;
      }
      const clickedProvider = await deps
        .clickProvider(tabId, page.url.origin, [chain.provider], BUTTON_WAIT_MS)
        .catch(() => null);
      // Not found: the user can click it; the chain still fills on the provider's pages.
      if (clickedProvider) chain.stage = 'provider';
      return;
    }
    const provider = providerBySlug(chain.provider);
    if (!provider || !isProviderDomain(provider, page.url.hostname)) return;
    if (page.url.protocol !== 'https:') return;
    chain.stage = 'provider';
    // An account chooser or consent page has no login fields: the user picks, then the next
    // page fills.
    if (!chain.linkedId || loginForms === 0) return;
    if (chain.fills >= MAX_FILLS || chain.filledUrl === url) return;
    chain.fills += 1;
    chain.filledUrl = url;
    const submit = (await deps.settings()).signInWithAutoSubmit;
    await deps.fill({ tabId, id: chain.linkedId, submit }).catch(() => undefined);
  }

  return {
    clicked,
    open,
    pageLoaded,
    /** Whether a tab has a chain (for tests and the popup). */
    has: (tabId: number) => live(tabId) !== null,
    tabClosed: (tabId: number) => {
      chains.delete(tabId);
    },
    clear: () => {
      chains.clear();
    },
  };
}

export type SignInChains = ReturnType<typeof createSignInChains>;
