import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAutofill } from '../src/background/autofill';
import { findProviderButton, clickProviderButton, scoreButton } from '../src/content/providers';
import { createSearchIndex } from '../src/search';
import type { ContentRequest } from '../src/shared/messages';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import { newDraft } from '../src/vault/draft';
import {
  formatProviderValue,
  parseProviderValue,
  providerBySlug,
  providerLinks,
  SIGN_IN_WITH_FIELD,
  toSlug,
} from '../src/vault/providers';
import { VaultState } from '../src/vault/state';
import { CipherType, FieldType } from '../src/vault/types';
import { officialVaults } from './fixtures';
import { createTestService, fakeServer } from './helpers';

describe('Sign in with field values', () => {
  it('reads slugs, names, and linked logins', () => {
    expect(parseProviderValue('github')).toEqual({ provider: 'github', linkedId: null });
    expect(parseProviderValue('github:abc-123')).toEqual({
      provider: 'github',
      linkedId: 'abc-123',
    });
    expect(parseProviderValue(' GitHub ')).toEqual({ provider: 'github', linkedId: null });
    expect(parseProviderValue('Twitter')).toEqual({ provider: 'x', linkedId: null });
    expect(parseProviderValue('Acme SSO')).toEqual({ provider: 'acme-sso', linkedId: null });
    expect(parseProviderValue('')).toBeNull();
    expect(parseProviderValue('!!!')).toBeNull();
    expect(parseProviderValue(null)).toBeNull();
  });

  it('writes the stable format', () => {
    expect(formatProviderValue({ provider: 'google', linkedId: null })).toBe('google');
    expect(formatProviderValue({ provider: 'google', linkedId: 'id1' })).toBe('google:id1');
    expect(toSlug('Microsoft')).toBe('microsoft');
  });

  it('takes text fields named Sign in with, one per provider', () => {
    const links = providerLinks([
      { name: SIGN_IN_WITH_FIELD, value: 'github:one', type: FieldType.Text },
      { name: 'sign in with', value: 'google', type: FieldType.Text },
      { name: SIGN_IN_WITH_FIELD, value: 'github:two', type: FieldType.Text },
      { name: SIGN_IN_WITH_FIELD, value: 'apple', type: FieldType.Hidden },
      { name: 'Other', value: 'slack', type: FieldType.Text },
    ]);
    expect(links).toEqual([
      { provider: 'github', linkedId: 'one' },
      { provider: 'google', linkedId: null },
    ]);
  });
});

describe('provider button detection', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const github = providerBySlug('github')!;

  it('finds Continue with / Log in with buttons', () => {
    document.body.innerHTML = `
      <button id="email">Log in with email</button>
      <button id="gh"><svg><title>GitHub logo</title></svg><span>Log in with GitHub</span></button>
      <button id="gl">Continue with Google</button>`;
    expect(findProviderButton('github')?.id).toBe('gh');
    expect(findProviderButton('google')?.id).toBe('gl');
    expect(findProviderButton('apple')).toBeNull();
  });

  it('finds OAuth links and data-provider markup', () => {
    document.body.innerHTML = `
      <a id="a" href="/users/auth/github?origin=login"><img alt=""></a>
      <div role="button" id="b" data-provider="google"></div>`;
    expect(findProviderButton('github')?.id).toBe('a');
    expect(findProviderButton('google')?.id).toBe('b');
  });

  it('takes an icon button labeled only with the provider name', () => {
    document.body.innerHTML = `<button id="x" aria-label="GitHub"><svg></svg></button>`;
    expect(findProviderButton('github')?.id).toBe('x');
  });

  it('ignores plain links to the provider and hidden buttons', () => {
    document.body.innerHTML = `
      <footer><a id="repo" href="https://github.com/example/app">GitHub</a></footer>
      <button id="hidden" hidden>Sign in with GitHub</button>`;
    expect(findProviderButton('github')).toBeNull();
    const repo = document.getElementById('repo')!;
    expect(scoreButton(repo, github)).toBeLessThan(0);
  });

  it('accepts a link to the provider’s OAuth page', () => {
    document.body.innerHTML = `
      <a id="oauth" href="https://github.com/login/oauth/authorize?client_id=1">GitHub</a>`;
    expect(findProviderButton('github')?.id).toBe('oauth');
  });

  it('looks inside open shadow roots', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<button id="deep">Sign in with Google</button>`;
    expect(findProviderButton('google')?.id).toBe('deep');
  });

  it('clicks the first provider found, and never a save-only one', () => {
    document.body.innerHTML = `
      <button id="okta">Sign in with Okta</button>
      <button id="gl">Continue with Google</button>`;
    const clicks: string[] = [];
    for (const el of document.querySelectorAll('button')) {
      el.addEventListener('click', () => clicks.push(el.id));
    }
    expect(clickProviderButton(['okta', 'github', 'google'])).toBe('google');
    expect(clicks).toEqual(['gl']);
    expect(clickProviderButton(['okta'])).toBeNull();
  });
});

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com',
  email: fixture.email,
  masterPassword: fixture.password,
};

async function setup(pageUrl: string, clicked: string | null = 'github') {
  const vault = new VaultState();
  const search = createSearchIndex();
  const { service } = createTestService(vault, search, fakeServer(fixture));
  await service.login(LOGIN);
  const sent: ContentRequest[] = [];
  const tabs = {
    send: vi.fn((_tabId: number, message: ContentRequest) => {
      sent.push(message);
      if (message.type === 'content:inspect') {
        return Promise.resolve({
          url: pageUrl,
          fields: { username: false, password: false, totp: false, card: false, identity: false },
        });
      }
      if (message.type === 'content:click-provider') return Promise.resolve({ provider: clicked });
      return Promise.resolve({ filled: ['username', 'password'] });
    }),
    inject: vi.fn(() => Promise.resolve()),
  };
  const settings = { ...DEFAULT_SETTINGS, allowEdits: true };
  const autofill = createAutofill({
    vault,
    search,
    service,
    tabs,
    copy: vi.fn(() => Promise.resolve()),
    settings: () => Promise.resolve(settings),
  });

  const github = newDraft(CipherType.Login);
  github.name = 'GitHub';
  github.login = { username: 'alice', password: 'gh-secret', totp: '', uris: [] };
  github.login.uris = [{ uri: 'https://github.com', match: null }];
  const githubId = await service.saveItem({ id: null, draft: github });

  const netlify = newDraft(CipherType.Login);
  netlify.name = 'Netlify';
  netlify.login = {
    username: 'alice@example.com',
    password: '',
    totp: '',
    uris: [{ uri: 'https://app.netlify.com', match: null }],
  };
  netlify.fields = [
    { name: SIGN_IN_WITH_FIELD, value: `github:${githubId}`, type: FieldType.Text, linkedId: null },
    { name: SIGN_IN_WITH_FIELD, value: 'google', type: FieldType.Text, linkedId: null },
  ];
  const netlifyId = await service.saveItem({ id: null, draft: netlify });
  return { autofill, sent, service, vault, githubId, netlifyId };
}

describe('Sign in with logins', () => {
  it('summarizes providers and resolves the linked login in the item view', async () => {
    const { service, vault, githubId, netlifyId } = await setup('https://app.netlify.com/login');
    expect(vault.summary(netlifyId)).toMatchObject({
      providerOnly: true,
      providers: [
        { provider: 'github', linkedId: githubId },
        { provider: 'google', linkedId: null },
      ],
    });
    expect(vault.summary(githubId)?.providers).toBeUndefined();
    const detail = await service.item(netlifyId);
    expect(detail.providerOnly).toBe(true);
    expect(detail.signInWith).toEqual([
      {
        provider: 'github',
        name: 'GitHub',
        linked: { id: githubId, name: 'GitHub', subtitle: 'alice' },
        linkMissing: false,
        canSignIn: true,
      },
      { provider: 'google', name: 'Google', linked: null, linkMissing: false, canSignIn: true },
    ]);
    // Not repeated as custom fields.
    expect(detail.sections.some((s) => s.title === 'Custom fields')).toBe(false);
  });

  it('clicks the provider button instead of filling, with no secrets sent', async () => {
    const { autofill, sent, netlifyId } = await setup('https://app.netlify.com/login');
    const result = await autofill.fill({ tabId: 3, id: netlifyId });
    expect(result).toEqual({ filled: [], copiedTotp: false, provider: 'github' });
    expect(sent.find((m) => m.type === 'content:click-provider')).toEqual({
      source: 'vibepass',
      type: 'content:click-provider',
      origin: 'https://app.netlify.com',
      providers: ['github', 'google'],
    });
    expect(sent.some((m) => m.type === 'content:fill')).toBe(false);
  });

  it('signs in with one chosen provider', async () => {
    const { autofill, sent, netlifyId } = await setup('https://app.netlify.com/', 'google');
    await autofill.fill({ tabId: 3, id: netlifyId, provider: 'google' });
    expect(sent.find((m) => m.type === 'content:click-provider')).toMatchObject({
      providers: ['google'],
    });
    await expect(autofill.fill({ tabId: 3, id: netlifyId, provider: 'apple' })).rejects.toThrow(
      'doesn’t sign in with',
    );
  });

  it('says so when the page has no provider button', async () => {
    const { autofill, netlifyId } = await setup('https://app.netlify.com/', null);
    await expect(autofill.fill({ tabId: 3, id: netlifyId })).rejects.toThrow(
      'Couldn’t find the Sign in with GitHub or Google button',
    );
  });

  it('isn’t offered on the provider’s site, and the provider login still fills there', async () => {
    const { autofill, sent, githubId } = await setup('https://github.com/login');
    const menu = await autofill.menu(3, 'https://github.com/login');
    expect(menu.state === 'unlocked' && menu.items.map((i) => i.name)).toEqual(['GitHub']);
    await autofill.fill({ tabId: 3, id: githubId });
    expect(sent.find((m) => m.type === 'content:fill')).toMatchObject({
      username: 'alice',
      password: 'gh-secret',
    });
  });

  it('labels the login in the inline menu on its own site', async () => {
    const { autofill } = await setup('https://app.netlify.com/login');
    const menu = await autofill.menu(3, 'https://app.netlify.com/login');
    expect(menu.state === 'unlocked' && menu.items[0]?.username).toBe(
      'Sign in with GitHub · alice@example.com',
    );
  });

  it('doesn’t offer to save a password onto a Sign in with login', async () => {
    const { autofill } = await setup('https://app.netlify.com/login');
    const prompt = await autofill.submitted(3, 'https://app.netlify.com/login', {
      username: 'alice@example.com',
      password: 'typed',
      newPassword: null,
    });
    expect(prompt).toBeNull();
  });
});

describe('saving a Sign in with login', () => {
  let clock = 1_000_000;
  const later = (ms: number) => {
    clock += ms;
  };

  async function saving() {
    clock = 1_000_000;
    const vault = new VaultState();
    const search = createSearchIndex();
    const { service } = createTestService(vault, search, fakeServer(fixture));
    await service.login(LOGIN);
    const github = newDraft(CipherType.Login);
    github.name = 'GitHub';
    github.login = {
      username: 'alice',
      password: 'gh-secret',
      totp: '',
      uris: [{ uri: 'https://github.com', match: null }],
    };
    const githubId = await service.saveItem({ id: null, draft: github });
    const autofill = createAutofill({
      vault,
      search,
      service,
      tabs: { send: vi.fn(() => Promise.resolve({})), inject: vi.fn(() => Promise.resolve()) },
      copy: vi.fn(() => Promise.resolve()),
      settings: () => Promise.resolve({ ...DEFAULT_SETTINGS, allowEdits: true }),
      now: () => clock,
    });
    return { autofill, service, vault, search, githubId };
  }

  it('offers to save on return from the provider, as a new linked login', async () => {
    const { autofill, vault, search, githubId } = await saving();
    await autofill.providerClicked(4, 'https://app.netlify.com/login', 'github');
    // The click's own navigation, still on the site: not yet.
    expect(autofill.pendingPrompt(4, 'https://app.netlify.com/login')).toBeNull();
    later(1000);
    expect(autofill.pendingPrompt(4, 'https://github.com/login/oauth/authorize')).toBeNull();
    later(1000);
    const prompt = autofill.pendingPrompt(4, 'https://app.netlify.com/teams');
    expect(prompt).toEqual({
      kind: 'provider',
      host: 'app.netlify.com',
      provider: 'github',
      providerName: 'GitHub',
      suggestedName: 'app.netlify.com',
      items: [],
      accounts: [{ id: githubId, name: 'GitHub', username: 'alice' }],
    });
    // Once only, but the same banner on a reload while it waits.
    expect(autofill.pendingPrompt(4, 'https://app.netlify.com/teams')).toEqual(prompt);
    await expect(
      autofill.answer(4, 'https://app.netlify.com/teams', {
        action: 'save-provider',
        id: null,
        name: 'Netlify',
        linkedId: 'someone-else',
      }),
    ).rejects.toThrow('can’t be linked');
    const result = await autofill.answer(4, 'https://app.netlify.com/teams', {
      action: 'save-provider',
      id: null,
      name: 'Netlify',
      linkedId: githubId,
    });
    expect(result).toEqual({ message: 'Saved to Vibepass' });
    const saved = search.matchesFor('https://app.netlify.com/', true)[0]!;
    expect(saved.name).toBe('Netlify');
    expect(vault.summary(saved.id)).toMatchObject({
      subtitle: 'alice',
      providerOnly: true,
      providers: [{ provider: 'github', linkedId: githubId }],
    });
    expect(autofill.pendingPrompt(4, 'https://app.netlify.com/teams')).toBeNull();
  });

  it('adds the provider to a login the site already has', async () => {
    const { autofill, service, vault } = await saving();
    const existing = newDraft(CipherType.Login);
    existing.name = 'Vercel';
    existing.login = {
      username: 'alice@example.com',
      password: 'pw',
      totp: '',
      uris: [{ uri: 'https://vercel.com', match: null }],
    };
    const id = await service.saveItem({ id: null, draft: existing });
    await autofill.providerClicked(4, 'https://vercel.com/login', 'google');
    later(60_000);
    const prompt = autofill.pendingPrompt(4, 'https://vercel.com/dashboard');
    expect(prompt).toMatchObject({
      kind: 'provider',
      items: [{ id, name: 'Vercel', username: 'alice@example.com' }],
      accounts: [],
    });
    await autofill.answer(4, 'https://vercel.com/dashboard', {
      action: 'save-provider',
      id,
      name: '',
      linkedId: null,
    });
    expect(vault.summary(id)).toMatchObject({
      providers: [{ provider: 'google', linkedId: null }],
      providerOnly: false,
    });
    // Saved now: no second offer.
    await autofill.providerClicked(4, 'https://vercel.com/login', 'google');
    later(60_000);
    expect(autofill.pendingPrompt(4, 'https://vercel.com/dashboard')).toBeNull();
  });

  it('forgets a click after a while, and ignores the provider’s own site', async () => {
    const { autofill } = await saving();
    await autofill.providerClicked(4, 'https://app.netlify.com/login', 'github');
    later(11 * 60_000);
    expect(autofill.pendingPrompt(4, 'https://app.netlify.com/')).toBeNull();
    await autofill.providerClicked(4, 'https://accounts.google.com/', 'google');
    later(60_000);
    expect(autofill.pendingPrompt(4, 'https://accounts.google.com/')).toBeNull();
    await autofill.providerClicked(4, 'https://app.netlify.com/login', 'Not A Slug');
    later(60_000);
    expect(autofill.pendingPrompt(4, 'https://app.netlify.com/')).toBeNull();
  });
});

describe('provider click detection', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('names the provider of a clicked button, from inside it', async () => {
    const { providerOfClick } = await import('../src/content/providers');
    document.body.innerHTML = `
      <button id="gh"><span id="inner">Continue with GitHub</span></button>
      <button id="plain">Log in</button>`;
    const inner = document.getElementById('inner')!;
    const gh = document.getElementById('gh')!;
    expect(providerOfClick([inner, gh, document.body])).toBe('github');
    expect(providerOfClick([document.getElementById('plain')!, document.body])).toBeNull();
  });
});

describe('Sign in with chains', () => {
  async function chain(
    options: { autoSubmit?: boolean; linked?: boolean; reprompt?: boolean } = {},
  ) {
    let clock = 5_000_000;
    let pageUrl = 'https://example.org/';
    let clickAnswer: string | null = 'github';
    const vault = new VaultState();
    const search = createSearchIndex();
    const { service } = createTestService(vault, search, fakeServer(fixture));
    await service.login(LOGIN);
    const github = newDraft(CipherType.Login);
    github.name = 'GitHub';
    github.reprompt = options.reprompt ?? false;
    github.login = {
      username: 'alice',
      password: 'gh-secret',
      totp: '',
      uris: [{ uri: 'https://github.com', match: null }],
    };
    const githubId = await service.saveItem({ id: null, draft: github });
    const netlify = newDraft(CipherType.Login);
    netlify.name = 'Netlify';
    netlify.login = {
      username: 'alice@example.com',
      password: '',
      totp: '',
      uris: [{ uri: 'https://app.netlify.com/login', match: null }],
    };
    const value = options.linked === false ? 'github' : `github:${githubId}`;
    netlify.fields = [{ name: SIGN_IN_WITH_FIELD, value, type: FieldType.Text, linkedId: null }];
    const netlifyId = await service.saveItem({ id: null, draft: netlify });

    const sent: { tabId: number; message: ContentRequest }[] = [];
    const tabs = {
      send: vi.fn((tabId: number, message: ContentRequest) => {
        sent.push({ tabId, message });
        if (message.type === 'content:inspect') {
          return Promise.resolve({
            url: pageUrl,
            focused: true,
            fields: { username: true, password: true, totp: false, card: false, identity: false },
          });
        }
        if (message.type === 'content:click-provider') {
          return Promise.resolve({ provider: clickAnswer });
        }
        return Promise.resolve({ filled: ['username', 'password'] });
      }),
      inject: vi.fn(() => Promise.resolve()),
    };
    const openTab = vi.fn(() => Promise.resolve(42));
    const settings = { ...DEFAULT_SETTINGS, signInWithAutoSubmit: options.autoSubmit ?? false };
    const autofill = createAutofill({
      vault,
      search,
      service,
      tabs,
      openTab,
      copy: vi.fn(() => Promise.resolve()),
      settings: () => Promise.resolve(settings),
      now: () => clock,
    });
    const load = async (tabId: number, url: string, loginForms = 1) => {
      pageUrl = url;
      await autofill.chainPageLoaded(tabId, url, loginForms);
    };
    const fills = () => sent.filter((s) => s.message.type === 'content:fill');
    return {
      autofill,
      openTab,
      sent,
      fills,
      load,
      netlifyId,
      githubId,
      setPage: (url: string) => {
        pageUrl = url;
      },
      setClick: (answer: string | null) => {
        clickAnswer = answer;
      },
      later: (ms: number) => {
        clock += ms;
      },
    };
  }

  it('opens the site, clicks the provider, fills the linked login, and ends on return', async () => {
    const c = await chain();
    c.setPage('https://example.org/');
    expect(await c.autofill.signIn({ tabId: 7, id: c.netlifyId })).toEqual({
      opened: true,
      provider: 'github',
    });
    expect(c.openTab).toHaveBeenCalledWith('https://app.netlify.com/login');
    expect(c.autofill.hasChain(42)).toBe(true);

    await c.load(42, 'https://app.netlify.com/login', 0);
    expect(c.sent.find((s) => s.message.type === 'content:click-provider')).toMatchObject({
      tabId: 42,
      message: { origin: 'https://app.netlify.com', providers: ['github'], wait: 5000 },
    });

    await c.load(42, 'https://github.com/login?return_to=oauth');
    expect(c.fills()).toHaveLength(1);
    expect(c.fills()[0]).toMatchObject({
      tabId: 42,
      message: { origin: 'https://github.com', username: 'alice', password: 'gh-secret' },
    });
    expect(c.fills()[0]?.message).not.toHaveProperty('submit');
    // The same page again (a reload) isn't filled twice.
    await c.load(42, 'https://github.com/login?return_to=oauth');
    expect(c.fills()).toHaveLength(1);

    await c.load(42, 'https://app.netlify.com/teams', 0);
    expect(c.autofill.hasChain(42)).toBe(false);
  });

  it('submits only with auto-submit on', async () => {
    const c = await chain({ autoSubmit: true });
    await c.autofill.signIn({ id: c.netlifyId });
    await c.load(42, 'https://app.netlify.com/login', 0);
    await c.load(42, 'https://github.com/login');
    expect(c.fills()[0]?.message).toMatchObject({ submit: true });
  });

  it('follows a click on the site itself, in that tab', async () => {
    const c = await chain();
    c.setPage('https://app.netlify.com/login');
    expect(await c.autofill.signIn({ tabId: 7, id: c.netlifyId })).toEqual({
      opened: false,
      provider: 'github',
    });
    expect(c.openTab).not.toHaveBeenCalled();
    await c.load(7, 'https://github.com/login');
    expect(c.fills()).toHaveLength(1);
    // Other tabs never fill.
    await c.load(8, 'https://github.com/login');
    expect(c.fills()).toHaveLength(1);
  });

  it('keeps going when the user has to click the button, and stops at the chooser', async () => {
    const c = await chain();
    c.setClick(null);
    await c.autofill.signIn({ id: c.netlifyId });
    await c.load(42, 'https://app.netlify.com/login', 0);
    expect(c.autofill.hasChain(42)).toBe(true);
    // An account chooser: no login form, nothing to fill.
    await c.load(42, 'https://github.com/login/oauth/select_account', 0);
    expect(c.fills()).toHaveLength(0);
    await c.load(42, 'https://github.com/login');
    expect(c.fills()).toHaveLength(1);
  });

  it('never fills off the provider’s https pages, a generic link, or a re-prompt login', async () => {
    const c = await chain();
    await c.autofill.signIn({ id: c.netlifyId });
    await c.load(42, 'https://evil.example/login');
    await c.load(42, 'http://github.com/login');
    expect(c.fills()).toHaveLength(0);

    const generic = await chain({ linked: false });
    await generic.autofill.signIn({ id: generic.netlifyId });
    await generic.load(42, 'https://github.com/login');
    expect(generic.fills()).toHaveLength(0);

    const guarded = await chain({ reprompt: true });
    await guarded.autofill.signIn({ id: guarded.netlifyId });
    await guarded.load(42, 'https://github.com/login');
    expect(guarded.fills()).toHaveLength(0);
  });

  it('expires, and fills at most three provider pages', async () => {
    const c = await chain();
    await c.autofill.signIn({ id: c.netlifyId });
    for (const step of ['a', 'b', 'c', 'd']) await c.load(42, `https://github.com/${step}`);
    expect(c.fills()).toHaveLength(3);

    const late = await chain();
    await late.autofill.signIn({ id: late.netlifyId });
    late.later(6 * 60_000);
    await late.load(42, 'https://github.com/login');
    expect(late.fills()).toHaveLength(0);
    expect(late.autofill.hasChain(42)).toBe(false);
  });
});
