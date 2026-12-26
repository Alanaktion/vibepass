/**
 * Autofill v1, worker side. A fill only starts from a user gesture (popup Enter, the fill
 * shortcut, or a trusted click or Enter in the page's inline menu). The worker checks which page
 * the tab is on, that the item is saved for it, and only then sends the username and password to
 * the frame the login form is in, for that frame's origin only. A login fills into a frame
 * from another site only when the login is saved for that frame's site.
 *
 * Cards and identities have no URLs, so they fill into any page's payment or address form, on
 * the same gestures. Cards and addresses only go to a page with a secure connection unless the
 * user confirms in the popup. The form may be spread over frames (a payment provider's card fields,
 * one field per frame on some checkouts): each visible https frame from the page's own site or
 * a known payment provider gets the values for its own fields only, and a frame from any other
 * site asks in the popup first.
 */
import { CodedError, isCodedError } from '../shared/errors';
import type {
  CardFieldKey,
  CardFill,
  ContentRequest,
  FillResult,
  FrameInfo,
  IdentityFill,
  InlineMenuItem,
  InlineMenuOffer,
  InlineMenuState,
  PageInfo,
  SaveAnswer,
  SavePrompt,
  SaveResult,
  SubmittedLogin,
} from '../shared/messages';
import type { SearchIndex } from '../search';
import type { Settings } from '../storage/settings';
import { isInsecureDowngrade, matchItem, MatchQuality, parseUri } from '../vault/match';
import { newDraft } from '../vault/encrypt';
import { CipherType } from '../vault/types';
import type { VaultState } from '../vault/state';
import type { CipherSummary, ItemDraft, ItemOwner } from '../vault/types';
import { NO_SAVE_PLACE, type VaultService } from './service';
import { isPaymentProvider } from './payment-frames';
import {
  formatProviderValue,
  isProviderDomain,
  providerBySlug,
  providerName,
  providerUrl,
  SIGN_IN_WITH_FIELD,
  toSlug,
} from '../vault/providers';
import { FieldType } from '../vault/types';
import { createSignInChains } from './sign-in-chain';

export interface TabsApi {
  /** Message a frame's content script: the top frame unless a frame id is given. */
  send(tabId: number, message: ContentRequest, frameId?: number): Promise<unknown>;
  /** Inject the content script into a tab opened before the extension was installed. */
  inject(tabId: number): Promise<void>;
}

export interface AutofillDeps {
  vault: VaultState;
  search: SearchIndex;
  service: VaultService;
  tabs: TabsApi;
  settings(): Promise<Settings>;
  copy(text: string): Promise<void>;
  now?: () => number;
  /** Open a site in a new active tab, for "Sign in with" chains; resolves to the tab id. */
  openTab?: (url: string) => Promise<number>;
}

/**
 * How long a fill counts as the start of a multi-step login, so the next step (the password page
 * after the username page) offers the same login first.
 */
export const RECENT_FILL_MS = 5 * 60_000;

/** How long after a form submit the page (or the page it led to) still offers to save. */
export const SAVE_PROMPT_MS = 2 * 60_000;

/** How long after a click on a "Sign in with" button the user's return to the site counts. */
export const PROVIDER_RETURN_MS = 10 * 60_000;

/**
 * A page on the same site within this long of the click is the click's own navigation (an
 * interstitial on the site), unless the tab went to another site first.
 */
export const PROVIDER_SETTLE_MS = 5_000;

export interface FillRequest {
  tabId: number;
  id: string;
  confirmedOrigin?: string | undefined;
  /** Origins of frames from other sites the user agreed may receive this card or identity. */
  confirmedFrames?: readonly string[] | undefined;
  masterPassword?: string | undefined;
  /** The popup's session, which may already have passed the re-prompt. */
  session?: string | undefined;
  /** Sign in with this provider instead of filling (a "Sign in with" login). */
  provider?: string | undefined;
}

/** What the inline menu offers with these settings, or null when it is off. */
export function menuOffer(settings: Settings): InlineMenuOffer | null {
  if (!settings.inlineMenu) return null;
  const offer = {
    logins: settings.inlineMenuLogins,
    cards: settings.inlineMenuCards,
    identities: settings.inlineMenuIdentities,
  };
  return offer.logins || offer.cards || offer.identities ? offer : null;
}

/** The inline menu's second line for a "Sign in with" login: "Sign in with GitHub · alice". */
function signInLabel(hit: CipherSummary): string {
  const first = hit.providers?.[0];
  const label = first ? `Sign in with ${providerName(first.provider)}` : 'Sign in';
  return hit.subtitle ? `${label} · ${hit.subtitle}` : label;
}

export function createAutofill(deps: AutofillDeps) {
  const now = deps.now ?? (() => Date.now());
  /** Last item filled per tab. Item ids only, never secrets. */
  const recent = new Map<number, { id: string; at: number }>();
  /** Frames per tab that the top page can't reach and that have form fields. */
  const frames = new Map<number, Set<number>>();

  /** A frame with form fields registered (its content script runs in another origin). */
  function frameReady(tabId: number, frameId: number): void {
    if (frameId === 0) return;
    let set = frames.get(tabId);
    if (!set) {
      set = new Set();
      frames.set(tabId, set);
    }
    // A page that keeps making frames: forget the oldest.
    if (set.size >= MAX_FRAMES) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(frameId);
  }

  function tabClosed(tabId: number): void {
    frames.delete(tabId);
    recent.delete(tabId);
    pending.delete(tabId);
    providerClicks.delete(tabId);
    chains.tabClosed(tabId);
  }

  /** Ask every registered frame of the tab what it holds. Gone frames are forgotten. */
  async function inspectFrames(tabId: number): Promise<(FrameInfo & { frameId: number })[]> {
    const ids = Array.from(frames.get(tabId) ?? []);
    const answers = await Promise.all(
      ids.map(async (frameId) => {
        try {
          const info = await deps.tabs.send(
            tabId,
            { source: 'vibepass', type: 'content:inspect' },
            frameId,
          );
          return isFrameInfo(info) ? { ...info, frameId } : null;
        } catch {
          frames.get(tabId)?.delete(frameId);
          return null;
        }
      }),
    );
    return answers.filter((a): a is FrameInfo & { frameId: number } => a !== null);
  }

  function recentFor(tabId: number): string | null {
    const entry = recent.get(tabId);
    if (!entry) return null;
    if (now() - entry.at > RECENT_FILL_MS) {
      recent.delete(tabId);
      return null;
    }
    return entry.id;
  }

  /** Logins saved for the page, ranked, with the one just filled in this tab first. */
  function loginsFor(tabId: number, url: string) {
    const page = deps.search.pageFor(url);
    if (!page) return [];
    const matches = deps.search
      .matchesFor(url, true)
      .filter((m) => m.type === CipherType.Login && !isInsecureDowngrade(m.uris, page));
    const last = recentFor(tabId);
    const index = matches.findIndex((m) => m.id === last);
    if (index > 0) matches.unshift(...matches.splice(index, 1));
    return matches.map((m) => ({ hit: m, recent: m.id === last }));
  }

  async function inspect(tabId: number): Promise<PageInfo> {
    const ask = () => deps.tabs.send(tabId, { source: 'vibepass', type: 'content:inspect' });
    let info: unknown;
    try {
      info = await ask();
    } catch {
      try {
        await deps.tabs.inject(tabId);
        info = await ask();
      } catch {
        throw new Error('Vibepass can’t fill this page. Reload it and try again.');
      }
    }
    if (typeof info !== 'object' || info === null || typeof (info as PageInfo).url !== 'string') {
      throw new Error('Vibepass can’t fill this page. Reload it and try again.');
    }
    return info as PageInfo;
  }

  /** A page a card may go to without asking: https, or a local development server. */
  function isSecurePage(url: URL): boolean {
    if (url.protocol === 'https:') return true;
    return (
      url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
    );
  }

  /** Fill a card or identity into the page's payment or address form, across its frames. */
  async function fillForm(request: FillRequest, summary: CipherSummary): Promise<FillResult> {
    const isCard = summary.type === CipherType.Card;
    const what = isCard ? 'card' : 'address';
    const info = await inspect(request.tabId);
    const page = deps.search.pageFor(info.url);
    if (!page) throw new Error('Vibepass only fills web pages');
    if (request.confirmedOrigin !== undefined && request.confirmedOrigin !== page.url.origin) {
      throw new Error('The page changed. Start the fill again.');
    }
    if (request.confirmedOrigin === undefined && !isSecurePage(page.url)) {
      throw new CodedError(`${page.url.origin} isn’t using a secure connection`, 'fill-mismatch', {
        origin: page.url.origin,
      });
    }

    const topHas = isCard ? info.fields.card : info.fields.identity;
    const all = await inspectFrames(request.tabId);
    const keysOf = (f: FrameInfo) => (isCard ? f.cardKeys : f.identityKeys);
    // A frame with one field of a split form only counts when the tab has the whole form.
    const tabIsForm =
      topHas || all.some((f) => (isCard ? isCardForm(f.cardKeys) : f.identityKeys.length >= 2));
    const targets: (FrameInfo & { frameId: number })[] = [];
    const ask: string[] = [];
    let hidden = false;
    if (tabIsForm) {
      for (const frame of all) {
        if (keysOf(frame).length === 0) continue;
        if (!frame.visible) {
          hidden = true;
          continue;
        }
        const framePage = parseUri(frame.url);
        if (!framePage || !isSecurePage(framePage.url)) continue;
        const origin = framePage.url.origin;
        const trusted =
          framePage.domain === page.domain ||
          isPaymentProvider(framePage.domain) ||
          request.confirmedFrames?.includes(origin) === true;
        if (trusted) targets.push(frame);
        else if (!ask.includes(origin)) ask.push(origin);
      }
    }
    if (ask.length > 0) {
      const hosts = ask.map((o) => new URL(o).host).join(', ');
      throw new CodedError(
        `This ${what} form is hosted by ${hosts}, not ${page.url.host}`,
        'fill-mismatch',
        { frames: ask },
      );
    }
    // The page's own share of a card split over frames (the name on card, say).
    const topSplit = isCard && !topHas && tabIsForm && (info.cardKeys?.length ?? 0) > 0;
    // Hidden, covered, or scrolled out of view: the user should see where a card goes.
    if (!topHas && !topSplit && targets.length === 0 && hidden) {
      throw new Error(`The ${what} form isn’t visible. Scroll to it and try again.`);
    }

    const { item } = await deps.service.fillData(request.id, {
      masterPassword: request.masterPassword,
      session: request.session,
    });
    const card: CardFill | null =
      isCard && item.card
        ? {
            cardholderName: item.card.cardholderName,
            brand: item.card.brand,
            number: item.card.number,
            expMonth: item.card.expMonth,
            expYear: item.card.expYear,
            code: item.card.code,
          }
        : null;
    const identity: IdentityFill | null = isCard ? null : { ...item.identity };

    const sends: Promise<string[]>[] = [];
    // The top page fills when it has the form, or when no frame does (it then says so).
    if (topHas || topSplit || targets.length === 0) {
      sends.push(
        deps.tabs
          .send(request.tabId, {
            source: 'vibepass',
            type: 'content:fill-form',
            origin: page.url.origin,
            card: card && topSplit ? cardFor(card, info.cardKeys ?? []) : card,
            identity,
            ...(topSplit ? { split: true } : {}),
          })
          .then(filledOf),
      );
    }
    for (const frame of targets) {
      const origin = new URL(frame.url).origin;
      sends.push(
        deps.tabs
          .send(
            request.tabId,
            {
              source: 'vibepass',
              type: 'content:fill-form',
              origin,
              // Only the values for this frame's own fields: the number's frame never gets
              // the security code.
              card: card ? cardFor(card, frame.cardKeys) : null,
              identity: identity ? identityFor(identity, frame.identityKeys) : null,
            },
            frame.frameId,
          )
          .then(filledOf),
      );
    }
    const results = await Promise.allSettled(sends);
    const filled = new Set<string>();
    let failure: unknown = null;
    for (const result of results) {
      if (result.status === 'fulfilled') for (const key of result.value) filled.add(key);
      else failure ??= result.reason;
    }
    if (filled.size === 0) {
      if (failure instanceof Error) throw failure;
      throw new Error(`No ${what} fields found on this page`);
    }
    return { filled: Array.from(filled), copiedTotp: false };
  }

  /**
   * Which frame a login goes to: the one the user was typing in, else the top page if it has
   * a login form, else a visible frame with one (one saved for this login first).
   */
  async function loginTarget(
    tabId: number,
    uris?: Parameters<typeof matchItem>[0],
  ): Promise<{ frameId: number; url: string }> {
    const top = await inspect(tabId);
    const hasLogin = (f: PageInfo) => f.fields.username || f.fields.password || f.fields.totp;
    const topTarget = { frameId: 0, url: top.url };
    if (top.focused && hasLogin(top)) return topTarget;
    const found = (await inspectFrames(tabId)).filter((f) => f.visible && hasLogin(f));
    const focused = found.find((f) => f.focused);
    if (focused) return focused;
    if (hasLogin(top) || found.length === 0) return topTarget;
    const saved =
      uris &&
      found.find((f) => {
        const framePage = deps.search.pageFor(f.url);
        return framePage !== null && matchItem(uris, framePage) !== MatchQuality.None;
      });
    return saved || (found[0] ?? topTarget);
  }

  function fill(request: FillRequest): Promise<FillResult> {
    return fillLogin(request, false);
  }

  /** `submit`: a "Sign in with" chain on the provider's page, with auto-submit turned on. */
  async function fillLogin(request: FillRequest, submit: boolean): Promise<FillResult> {
    const summary = deps.vault.summary(request.id);
    if (!summary) throw new CodedError('Vibepass is locked', 'locked');
    if (summary.type === CipherType.Card || summary.type === CipherType.Identity) {
      return fillForm(request, summary);
    }
    if (summary.type !== CipherType.Login) {
      throw new Error('Only logins, cards, and identities can be filled');
    }

    const target = await loginTarget(request.tabId, summary.uris);
    const page = deps.search.pageFor(target.url);
    if (!page) throw new Error('Vibepass only fills web pages');
    if (request.confirmedOrigin !== undefined && request.confirmedOrigin !== page.url.origin) {
      throw new Error('The page changed. Start the fill again.');
    }
    if (request.confirmedOrigin === undefined) {
      if (matchItem(summary.uris, page) === MatchQuality.None) {
        throw new CodedError(
          `“${summary.name}” isn’t saved for ${page.url.origin}`,
          'fill-mismatch',
          { origin: page.url.origin },
        );
      }
      if (isInsecureDowngrade(summary.uris, page)) {
        throw new CodedError(
          `${page.url.origin} isn’t using a secure connection, but this login is saved for https`,
          'fill-mismatch',
          { origin: page.url.origin },
        );
      }
    }

    if (request.provider !== undefined || summary.providerOnly) {
      return signInWith(request, summary, page.url.origin);
    }

    const { item, totp } = await deps.service.fillData(request.id, {
      masterPassword: request.masterPassword,
      session: request.session,
    });
    const filled = filledOf(
      await deps.tabs.send(
        request.tabId,
        {
          source: 'vibepass',
          type: 'content:fill',
          origin: page.url.origin,
          username: item.login?.username ?? null,
          password: item.login?.password ?? null,
          totp: totp?.code ?? null,
          ...(submit ? { submit: true } : {}),
        },
        target.frameId,
      ),
    );
    if (filled.length > 0) {
      for (const [tab, entry] of recent) if (now() - entry.at > RECENT_FILL_MS) recent.delete(tab);
      recent.set(request.tabId, { id: request.id, at: now() });
    }

    let copiedTotp = false;
    if (totp && !filled.includes('totp') && (await deps.settings()).autoCopyTotp) {
      await deps.copy(totp.code);
      copiedTotp = true;
    }
    return { filled, copiedTotp };
  }

  /**
   * A "Sign in with" login: click the provider's button on the page instead of filling. Nothing
   * secret leaves the worker (the provider's slug only), so this asks for no re-prompt. Phase 3
   * of issue #11 continues the chain on the provider's site.
   */
  async function signInWith(
    request: FillRequest,
    summary: CipherSummary,
    origin: string,
  ): Promise<FillResult> {
    const links = summary.providers ?? [];
    const slugs =
      request.provider === undefined
        ? links.map((l) => l.provider)
        : links.filter((l) => l.provider === request.provider).map((l) => l.provider);
    if (slugs.length === 0) throw new Error(`“${summary.name}” doesn’t sign in with that provider`);
    const answer = await deps.tabs.send(request.tabId, {
      source: 'vibepass',
      type: 'content:click-provider',
      origin,
      providers: slugs,
    });
    const clicked =
      typeof answer === 'object' && answer !== null && 'provider' in answer
        ? answer.provider
        : null;
    if (typeof clicked !== 'string') {
      const names = slugs.map(providerName).join(' or ');
      throw new Error(`Couldn’t find the Sign in with ${names} button. Click it on the page.`);
    }
    for (const [tab, entry] of recent) if (now() - entry.at > RECENT_FILL_MS) recent.delete(tab);
    recent.set(request.tabId, { id: request.id, at: now() });
    chains.clicked(request.tabId, request.id, clicked, origin);
    return { filled: [], copiedTotp: false, provider: clicked };
  }

  const chains = createSignInChains({
    vault: deps.vault,
    settings: () => deps.settings(),
    now,
    openTab: (url) => {
      if (!deps.openTab) return Promise.reject(new Error('Vibepass can’t open tabs here'));
      return deps.openTab(url);
    },
    clickProvider: async (tabId, origin, providers, wait) => {
      const answer = await deps.tabs.send(tabId, {
        source: 'vibepass',
        type: 'content:click-provider',
        origin,
        providers,
        wait,
      });
      const clicked =
        typeof answer === 'object' && answer !== null && 'provider' in answer
          ? answer.provider
          : null;
      return typeof clicked === 'string' ? clicked : null;
    },
    fill: ({ tabId, id, submit }) => fillLogin({ tabId, id }, submit),
  });

  /**
   * Sign in with a "Sign in with" login from the popup: on its site, click the provider's
   * button; anywhere else, open the site in a new tab and do it there (a chain either way).
   */
  async function signIn(request: {
    tabId?: number | undefined;
    id: string;
    provider?: string | undefined;
  }): Promise<{ opened: boolean; provider: string }> {
    if (request.tabId !== undefined) {
      try {
        const result = await fill({
          tabId: request.tabId,
          id: request.id,
          provider: request.provider,
        });
        return { opened: false, provider: result.provider ?? request.provider ?? '' };
      } catch (error) {
        // Another site, or a page Vibepass can't reach: open the item's site instead.
        const elsewhere =
          isCodedError(error, 'fill-mismatch') ||
          (error instanceof Error && /^Vibepass (can’t fill|only fills)/.test(error.message));
        if (!elsewhere) throw error;
      }
    }
    const provider = await chains.open(request.id, request.provider);
    return { opened: true, provider };
  }

  /**
   * The fill shortcut: fill the best match for the tab. Returns false when the user needs the
   * popup instead (locked, no match, several equally good matches, or a re-prompt item).
   */
  async function fillBest(tabId: number): Promise<boolean> {
    if (!deps.vault.isUnlocked) return false;
    const target = await loginTarget(tabId);
    const best = loginsFor(tabId, target.url)[0]?.hit;
    if (!best || best.reprompt) return false;
    await fill({ tabId, id: best.id });
    return true;
  }

  /** What the inline menu should list for a page. The caller checks the vault is current. */
  async function menu(tabId: number, url: string): Promise<InlineMenuState> {
    const settings = await deps.settings();
    const offer = menuOffer(settings);
    if (!offer) return { state: 'off' };
    if (!deps.vault.isUnlocked) return { state: 'locked', offer };
    const items: InlineMenuItem[] = offer.logins
      ? loginsFor(tabId, url).map(({ hit, recent: isRecent }) => ({
          id: hit.id,
          name: hit.name,
          username: hit.providerOnly ? signInLabel(hit) : hit.subtitle,
          reprompt: hit.reprompt,
          recent: isRecent,
        }))
      : [];
    const row =
      (type: 'card' | 'identity') =>
      (hit: CipherSummary): InlineMenuItem => ({
        id: hit.id,
        name: hit.name,
        username: hit.subtitle,
        reprompt: hit.reprompt,
        recent: false,
        type,
      });
    return {
      state: 'unlocked',
      offer,
      items,
      canGenerate: offer.logins,
      offerToSave: settings.allowEdits && settings.offerToSave,
      ...(offer.cards ? { cards: deps.search.ofType(CipherType.Card).map(row('card')) } : {}),
      ...(offer.identities
        ? { identities: deps.search.ofType(CipherType.Identity).map(row('identity')) }
        : {}),
    };
  }

  /**
   * A pick in the inline menu. Same checks as any fill (the item must be saved for the page),
   * never forced, and never for a re-prompt item: the popup asks for the master password.
   */
  async function fillFromMenu(tabId: number, id: string): Promise<FillResult> {
    const offer = menuOffer(await deps.settings());
    if (!offer) throw new Error('The inline menu is turned off');
    const summary = deps.vault.summary(id);
    if (summary?.reprompt) {
      const what =
        summary.type === CipherType.Card
          ? 'card'
          : summary.type === CipherType.Identity
            ? 'identity'
            : 'login';
      throw new CodedError(`Open Vibepass to fill this ${what}`, 'reprompt-required');
    }
    if (summary?.type === CipherType.Card && !offer.cards) {
      throw new Error('Cards are turned off in the inline menu');
    }
    if (summary?.type === CipherType.Identity && !offer.identities) {
      throw new Error('Identities are turned off in the inline menu');
    }
    if (summary?.type === CipherType.Login && !offer.logins) {
      throw new Error('Logins are turned off in the inline menu');
    }
    return fill({ tabId, id });
  }

  /**
   * Autofill on page load (off by default). A page with a password field finished loading in the
   * top frame: fill the best login saved for it, but only on a secure page, never a re-prompt
   * item, never into frames, and only into empty fields. Returns what was filled.
   */
  async function pageLoaded(tabId: number, url: string): Promise<string[]> {
    if (!(await deps.settings()).autofillOnPageLoad || !deps.vault.isUnlocked) return [];
    const page = deps.search.pageFor(url);
    if (!page || !isSecurePage(page.url)) return [];
    const best = loginsFor(tabId, url)[0]?.hit;
    if (!best || best.reprompt) return [];
    if (matchItem(best.uris, page) === MatchQuality.None) return [];
    const { item } = await deps.service.fillData(best.id, {});
    const answer = await deps.tabs.send(
      tabId,
      {
        source: 'vibepass',
        type: 'content:fill',
        origin: page.url.origin,
        username: item.login?.username ?? null,
        password: item.login?.password ?? null,
        totp: null,
        onlyEmpty: true,
      },
      0,
    );
    const filled = filledOf(answer);
    if (filled.length > 0) recent.set(tabId, { id: best.id, at: now() });
    return filled;
  }

  // --- Save and update banner -------------------------------------------------------------

  interface Pending {
    /** Registrable domain of the page that submitted. */
    domain: string;
    origin: string;
    username: string | null;
    /** The password to save. Lives only in worker memory, for SAVE_PROMPT_MS, while unlocked. */
    password: string;
    prompt: SavePrompt;
    /**
     * Where the prompt says a new login goes, so a sync or a vault turned off since can't send it
     * somewhere else. Null when there was nowhere to put one.
     */
    owner: ItemOwner | null;
    at: number;
  }
  const pending = new Map<number, Pending>();
  /** Sites the user said "never" for, until the browser restarts. Domains only. */
  const never = new Set<string>();

  /** A "Sign in with" button the user clicked, per tab, until they come back to the site. */
  interface ProviderClick {
    provider: string;
    domain: string;
    at: number;
    /** The tab has been on another site since (the provider's), so the next site page is the return. */
    left: boolean;
  }
  const providerClicks = new Map<number, ProviderClick>();

  function clearPending(): void {
    pending.clear();
    providerClicks.clear();
    chains.clear();
  }

  function pendingFor(tabId: number, url: string): Pending | null {
    const entry = pending.get(tabId);
    const page = parseUri(url);
    if (!entry || !page) return null;
    if (now() - entry.at > SAVE_PROMPT_MS || !deps.vault.isUnlocked) {
      pending.delete(tabId);
      return null;
    }
    return entry.domain === page.domain ? entry : null;
  }

  /**
   * A login form was submitted. Decide whether to offer saving a new login or updating the
   * password of a saved one, and remember the credentials until the user answers.
   */
  async function submitted(
    tabId: number,
    url: string,
    login: SubmittedLogin,
  ): Promise<SavePrompt | null> {
    const settings = await deps.settings();
    if (!settings.offerToSave || !settings.allowEdits || !deps.vault.isUnlocked) return null;
    const page = parseUri(url);
    const secret = login.newPassword ?? login.password;
    if (!page || !secret || never.has(page.domain)) return null;
    if (page.url.protocol !== 'https:' && page.url.protocol !== 'http:') return null;
    const username = login.username?.trim() ?? null;

    const matches = loginsFor(tabId, url).map(({ hit }) => hit);
    // A "Sign in with" login for this account: the user signs in through the provider, so a
    // password typed here isn't one to save onto it (issue #11).
    if (
      matches.some((hit) => hit.providerOnly && (!username || (hit.subtitle ?? '') === username))
    ) {
      return null;
    }
    const saved = [];
    for (const hit of matches) {
      if (hit.providerOnly) continue;
      saved.push({ hit, ...(await deps.service.credentials(hit.id)) });
    }
    // Already saved as is: nothing to ask.
    if (saved.some((s) => s.password === secret && (!username || s.username === username))) {
      return null;
    }
    // A password change names the old password, which identifies the login best; otherwise
    // the username does.
    const byOldPassword =
      login.newPassword && login.password ? saved.filter((s) => s.password === login.password) : [];
    const byUsername = username ? saved.filter((s) => (s.username ?? '') === username) : [];
    const candidates = byOldPassword.length > 0 ? byOldPassword : byUsername;

    const host = page.url.hostname;
    const prompt: SavePrompt | null =
      candidates.length > 0
        ? {
            kind: 'update',
            host,
            username: username ?? candidates[0]?.username ?? null,
            items: deps.service.loginTargets(candidates.map((c) => c.hit)),
          }
        : newLoginPrompt(host, username, url);
    if (!prompt) return null;
    for (const [tab, entry] of pending) if (now() - entry.at > SAVE_PROMPT_MS) pending.delete(tab);
    pending.set(tabId, {
      domain: page.domain,
      origin: page.url.origin,
      username,
      password: secret,
      prompt,
      owner: deps.service.defaultOwner(),
      at: now(),
    });
    return prompt;
  }

  /**
   * Offer to save a new login, into a vault this profile shows (issue #13). Says where it goes
   * when that isn't the user's own vault, and when the site's saved login is in a hidden vault.
   * Nothing to offer when no shown vault can take new items.
   */
  function newLoginPrompt(host: string, username: string | null, url: string): SavePrompt | null {
    if (!deps.service.defaultOwner()) return null;
    const destination = deps.service.defaultOwnerLabel();
    return {
      kind: 'save',
      host,
      username,
      suggestedName: host.replace(/^www\./, ''),
      ...(destination ? { destination } : {}),
      ...(deps.service.hasHiddenLoginsFor(url) ? { hiddenMatch: true } : {}),
    };
  }

  /**
   * The banner to show on a page that just loaded: a submit in this tab that is waiting, or the
   * user's return from a "Sign in with" provider.
   */
  function pendingPrompt(tabId: number, url: string): SavePrompt | null {
    return pendingFor(tabId, url)?.prompt ?? providerPrompt(tabId, url);
  }

  /**
   * The user clicked a site's "Sign in with" button. Remember the site and provider (no
   * secrets) until they come back, and only when saving is on.
   */
  async function providerClicked(tabId: number, url: string, slug: string): Promise<void> {
    if (!(await offersToSave())) return;
    const page = parseUri(url);
    if (!page || toSlug(slug) !== slug) return;
    if (page.url.protocol !== 'https:' && page.url.protocol !== 'http:') return;
    if (never.has(page.domain)) return;
    // "Sign in with Google" on Google's own pages isn't a sign-in through another account.
    const known = providerBySlug(slug);
    if (known && isProviderDomain(known, page.url.hostname)) return;
    providerClicks.set(tabId, { provider: slug, domain: page.domain, at: now(), left: false });
  }

  /** On the user's return to the site after a provider click: offer to remember it, once. */
  function providerPrompt(tabId: number, url: string): SavePrompt | null {
    const click = providerClicks.get(tabId);
    const page = parseUri(url);
    if (!click || !page) return null;
    if (now() - click.at > PROVIDER_RETURN_MS || !deps.vault.isUnlocked) {
      providerClicks.delete(tabId);
      return null;
    }
    if (page.domain !== click.domain) {
      click.left = true;
      return null;
    }
    if (!click.left && now() - click.at < PROVIDER_SETTLE_MS) return null;
    providerClicks.delete(tabId);

    const matches = loginsFor(tabId, url).map(({ hit }) => hit);
    // Already saved: nothing to ask.
    if (matches.some((hit) => hit.providers?.some((l) => l.provider === click.provider))) {
      return null;
    }
    const known = providerBySlug(click.provider);
    const last = recentFor(tabId);
    const accounts = known
      ? deps.search
          .matchesFor(providerUrl(known), true)
          .filter((m) => m.type === CipherType.Login && !m.providerOnly)
          .sort((a, b) => Number(b.id === last) - Number(a.id === last))
          .map((m) => ({ id: m.id, name: m.name, username: m.subtitle }))
      : [];
    const host = page.url.hostname;
    const destination = deps.service.defaultOwnerLabel();
    const prompt: SavePrompt = {
      kind: 'provider',
      host,
      provider: click.provider,
      providerName: providerName(click.provider),
      suggestedName: host.replace(/^www\./, ''),
      items: deps.service.loginTargets(matches),
      ...(destination ? { destination } : {}),
      accounts,
    };
    for (const [tab, entry] of pending) if (now() - entry.at > SAVE_PROMPT_MS) pending.delete(tab);
    pending.set(tabId, {
      domain: page.domain,
      origin: page.url.origin,
      username: null,
      password: '',
      prompt,
      owner: deps.service.defaultOwner(),
      at: now(),
    });
    return prompt;
  }

  /**
   * Save a new login where the prompt said. If that fails and new logins now go somewhere else,
   * ask again with the new place instead of picking it for the user.
   */
  async function saveNew(entry: Pending, draft: ItemDraft): Promise<SaveResult> {
    const { prompt, owner } = entry;
    if (prompt.kind === 'update') throw new Error('Nothing to save here anymore');
    try {
      if (!owner) throw new Error(NO_SAVE_PLACE);
      await deps.service.saveItem({ id: null, draft, owner });
      return { message: 'Saved to Vibepass' };
    } catch (error) {
      const next = deps.service.defaultOwner();
      if (!next || JSON.stringify(next) === JSON.stringify(owner)) throw error;
      entry.owner = next;
      entry.prompt = {
        ...prompt,
        suggestedName: draft.name,
        destination: deps.service.defaultOwnerLabel() ?? 'My vault',
        moved: true,
      };
      return { prompt: entry.prompt };
    }
  }

  /** Save the answer to a provider banner: onto a login for the site, or as a new login. */
  async function saveProvider(
    entry: Pending,
    reply: Extract<SaveAnswer, { action: 'save-provider' }>,
  ): Promise<SaveResult> {
    const prompt = entry.prompt;
    if (prompt.kind !== 'provider') throw new Error('Nothing to save here anymore');
    const account =
      reply.linkedId === null ? null : prompt.accounts.find((a) => a.id === reply.linkedId);
    if (account === undefined) throw new Error('That login can’t be linked from this page');
    const link = { provider: prompt.provider, linkedId: account?.id ?? null };
    if (reply.id !== null) {
      if (!prompt.items.some((i) => i.id === reply.id)) {
        throw new Error('That login can’t be changed from this page');
      }
      await deps.service.addProvider(reply.id, link);
      return { message: `Saved: sign in with ${prompt.providerName}` };
    }
    const draft = newDraft(CipherType.Login);
    draft.name = reply.name.trim() || prompt.suggestedName;
    draft.login = {
      // The provider account's username is usually the email the site knows too.
      username: account?.username ?? '',
      password: '',
      totp: '',
      uris: [{ uri: entry.origin, match: null }],
    };
    draft.fields = [
      {
        name: SIGN_IN_WITH_FIELD,
        value: formatProviderValue(link),
        type: FieldType.Text,
        linkedId: null,
      },
    ];
    return saveNew(entry, draft);
  }

  /** Whether a page should send submitted logins at all. */
  async function offersToSave(): Promise<boolean> {
    const settings = await deps.settings();
    return deps.vault.isUnlocked && settings.allowEdits && settings.offerToSave;
  }

  /** The user answered the banner (a trusted click on the page, checked by the content script). */
  async function answer(tabId: number, url: string, reply: SaveAnswer): Promise<SaveResult> {
    const entry = pendingFor(tabId, url);
    if (!entry) throw new Error('Nothing to save here anymore');
    if (reply.action === 'dismiss' || reply.action === 'never') {
      pending.delete(tabId);
      if (reply.action === 'never') never.add(entry.domain);
      return { message: '' };
    }
    if (reply.action === 'update') {
      if (entry.prompt.kind !== 'update' || !entry.prompt.items.some((i) => i.id === reply.id)) {
        throw new Error('That login can’t be updated from this page');
      }
      await deps.service.updatePassword(reply.id, entry.password);
      pending.delete(tabId);
      return { message: 'Password updated' };
    }
    if (reply.action === 'save-provider') {
      const result = await saveProvider(entry, reply);
      if ('message' in result) pending.delete(tabId);
      return result;
    }
    if (entry.prompt.kind !== 'save') throw new Error('Nothing to save here anymore');
    const draft = newDraft(CipherType.Login);
    draft.name = reply.name.trim() || entry.prompt.host;
    draft.login = {
      username: entry.username ?? '',
      password: entry.password,
      totp: '',
      uris: [{ uri: entry.origin, match: null }],
    };
    const result = await saveNew(entry, draft);
    if ('message' in result) pending.delete(tabId);
    return result;
  }

  /** What the popup's suggestions go by: the kinds of fields on the page and its frames. */
  async function inspectTab(tabId: number): Promise<PageInfo['fields']> {
    const top = await inspect(tabId);
    const all = await inspectFrames(tabId);
    const fields = { ...top.fields };
    for (const frame of all) {
      if (!frame.visible) continue;
      fields.username ||= frame.fields.username;
      fields.password ||= frame.fields.password;
      fields.totp ||= frame.fields.totp;
      fields.card ||= isCardForm(frame.cardKeys);
      fields.identity ||= frame.fields.identity;
    }
    return fields;
  }

  return {
    fill,
    fillBest,
    fillFromMenu,
    frameReady,
    tabClosed,
    inspect,
    inspectTab,
    menu,
    pageLoaded,
    submitted,
    pendingPrompt,
    providerClicked,
    signIn,
    /** A top page loaded: moves a "Sign in with" chain in that tab along. */
    chainPageLoaded: chains.pageLoaded,
    hasChain: chains.has,
    offersToSave,
    answer,
    clearPending,
  };
}

/** Frames remembered per tab. */
const MAX_FRAMES = 32;

const CARD_FORM_KEYS: ReadonlySet<CardFieldKey> = new Set(['number', 'exp', 'expMonth', 'expYear']);

/** A card form on its own: it has the number or expiry. */
function isCardForm(keys: readonly CardFieldKey[]): boolean {
  return keys.some((k) => CARD_FORM_KEYS.has(k));
}

function filledOf(result: unknown): string[] {
  const filled = (result as { filled?: unknown } | undefined)?.filled;
  return Array.isArray(filled) ? filled.filter((f): f is string => typeof f === 'string') : [];
}

function isFrameInfo(value: unknown): value is FrameInfo {
  const info = value as Partial<FrameInfo> | null;
  return (
    typeof info === 'object' &&
    info !== null &&
    typeof info.url === 'string' &&
    typeof info.fields === 'object' &&
    Array.isArray(info.cardKeys) &&
    Array.isArray(info.identityKeys)
  );
}

/** The card's values for just these fields. */
export function cardFor(card: CardFill, keys: readonly CardFieldKey[]): CardFill {
  const has = (k: CardFieldKey) => keys.includes(k);
  const exp = has('exp') || has('expMonth') || has('expYear');
  return {
    cardholderName: has('cardholderName') ? card.cardholderName : null,
    brand: has('brand') ? card.brand : null,
    number: has('number') ? card.number : null,
    expMonth: exp ? card.expMonth : null,
    expYear: exp ? card.expYear : null,
    code: has('code') ? card.code : null,
  };
}

/**
 * Which identity values each address field the form detector knows is made from. Identity
 * numbers (SSN, passport, licence) are never filled into a page, so they aren't here.
 */
const IDENTITY_SOURCES: Partial<Record<string, readonly (keyof IdentityFill)[]>> = {
  title: ['title'],
  fullName: ['title', 'firstName', 'middleName', 'lastName'],
  firstName: ['firstName'],
  middleName: ['middleName'],
  lastName: ['lastName'],
  email: ['email'],
  phone: ['phone'],
  company: ['company'],
  address: ['address1', 'address2', 'address3'],
  address1: ['address1'],
  address2: ['address2'],
  address3: ['address3'],
  city: ['city'],
  state: ['state'],
  postalCode: ['postalCode'],
  country: ['country'],
  username: ['username'],
};

/** The identity's values for just these fields. */
export function identityFor(identity: IdentityFill, keys: readonly string[]): IdentityFill {
  const out: IdentityFill = {};
  for (const key of keys) {
    for (const source of IDENTITY_SOURCES[key] ?? []) out[source] = identity[source] ?? null;
  }
  return out;
}
