import { describe, expect, it, vi } from 'vitest';
import { VaultService } from '../src/background/service';
import { createSearchIndex } from '../src/search';
import { CodedError } from '../src/shared/errors';
import { TwoFactorProvider } from '../src/api/types';
import { VaultState } from '../src/vault/state';
import { CipherType } from '../src/vault/types';
import { officialVaults } from './fixtures';
import { ORG_CIPHER_ID, orgVault } from './fixtures/org';
import { createTestService, fakeServer } from './helpers';
import { decryptUserKeyWithPassword, fingerprintPhrase, fromBase64, sdk } from '../src/crypto';
import { kdfFromWire } from '../src/api/client';

/** The fixture's user key, as the approving device would hold it. */
async function fixtureUserKey() {
  const unlock = fixture.sync.userDecryption!.masterPasswordUnlock!;
  const k = unlock.kdf;
  return decryptUserKeyWithPassword(
    unlock.masterKeyEncryptedUserKey,
    fixture.password,
    unlock.salt,
    kdfFromWire(k.kdfType, k.iterations, k.memory, k.parallelism),
  );
}

const fixture = officialVaults.pbkdf2;
const SERVER = 'https://vault.example.com/';
const LOGIN = { serverUrl: SERVER, email: fixture.email, masterPassword: fixture.password };
const loginItem = fixture.expected.items.find((i) => i.type === 1)!;
const loginId = fixture.sync.ciphers.find((c) => c.type === CipherType.Login)!.id;

function setup() {
  const server = fakeServer(fixture);
  const vault = new VaultState();
  const search = createSearchIndex();
  const { service, deps } = createTestService(vault, search, server);
  return { server, vault, search, service, deps };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as Partial<CodedError>).code ?? (error as Error).message;
  }
  return undefined;
}

describe('VaultService', () => {
  it('logs in, syncs, and shows decrypted items', async () => {
    const { service, search, deps } = setup();
    const status = await service.login(LOGIN);
    expect(status).toMatchObject({
      state: 'unlocked',
      serverUrl: 'https://vault.example.com',
      email: fixture.email,
      itemCount: 2,
      syncError: null,
    });
    expect(status.lastSync).not.toBeNull();
    expect(search.search('example').map((i) => i.name)).toEqual(['Example Login']);

    // Only encrypted or public data is persisted.
    const account = deps.stored.account!;
    expect(account.refreshToken).toMatch(/^2\./);
    expect(JSON.stringify(account)).not.toContain('refresh-1');
    expect(JSON.stringify(account)).not.toContain(fixture.password);
    expect(deps.stored.cache.get(account.userId)).toEqual({ ...fixture.sync, domains: undefined });
  });

  it('uses enabled domain groups offline and keeps them encrypted at rest', async () => {
    const { service, server, search, deps } = setup();
    server.sync = {
      ...server.sync,
      domains: {
        equivalentDomains: [
          ['example.com', 'other.test'],
          ['other.test', 'indirect.test'],
        ],
        globalEquivalentDomains: [
          { domains: ['example.com', 'enabled.test'], excluded: false },
          { domains: ['example.com', 'excluded.test'], excluded: true },
        ],
      },
    };
    await service.login(LOGIN);
    expect(JSON.stringify([...deps.stored.cache.values()])).not.toContain('other.test');
    await service.lock();
    expect(search.pageFor('https://example.com')?.equivalents).toBeUndefined();
    server.offline = true;
    await service.unlock(fixture.password);
    for (const domain of ['enabled.test', 'other.test']) {
      const url = 'https://' + domain;
      expect(search.search('', { url })[0]?.siteMatch).toBe(true);
      expect(search.matchesFor(url, true)[0]?.id).toBe(loginId);
      expect(search.matchesFor(url)).toEqual([]);
    }
    for (const host of ['excluded.test', 'indirect.test', 'other.test.example.org']) {
      expect(search.matchesFor('https://' + host, true)).toEqual([]);
    }
  });

  it('reports a wrong password from the server', async () => {
    const { service } = setup();
    await expect(service.login({ ...LOGIN, masterPassword: 'nope' })).rejects.toThrow(
      'Email or master password is incorrect',
    );
  });

  it('locks, then unlocks offline from the cache', async () => {
    const { service, server, deps } = setup();
    await service.login(LOGIN);
    expect((await service.lock()).state).toBe('locked');
    expect(deps.stored.session).toBeNull();

    server.offline = true;
    const status = await service.unlock(fixture.password);
    expect(status).toMatchObject({ state: 'unlocked', itemCount: 2 });
    await expect(service.unlock('wrong')).rejects.toThrow('Incorrect master password');
  });

  it('discards a refresh that finishes after lock', async () => {
    const { service, deps, server } = setup();
    await service.login(LOGIN);
    await service.lock();
    const fetch = server.fetch;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi.fn();
    server.fetch = async (url, init) => {
      if (
        typeof init?.body === 'string' &&
        new URLSearchParams(init.body).get('grant_type') === 'refresh_token'
      ) {
        started();
        await pending;
      }
      return fetch(url, init);
    };
    await service.unlock(fixture.password);
    await vi.waitFor(() => {
      expect(started).toHaveBeenCalled();
    });
    const sync = service.sync();
    await service.lock();
    release();
    await expect(sync).rejects.toMatchObject({ code: 'locked' });
    expect(deps.stored.session).toBeNull();
  });

  it('discards a re-prompt that finishes after lock', async () => {
    const { service, server } = setup();
    server.sync = structuredClone(fixture.sync);
    server.sync.ciphers.find((c) => c.id === loginId)!.reprompt = 1;
    await service.login(LOGIN);
    const session = 'c'.repeat(32);
    service.grants.connect(session);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const verification = vi.spyOn(service, 'verifyPassword').mockReturnValue(pending);
    const item = service.item(loginId, { session, masterPassword: fixture.password });
    await vi.waitFor(() => {
      expect(verification).toHaveBeenCalled();
    });
    await service.lock();
    release();
    await expect(item).rejects.toMatchObject({ code: 'locked' });
    expect(service.grants.has(session)).toBe(false);
  });

  it('refreshes the access token with the stored refresh token on sync after unlock', async () => {
    const { service, server, deps } = setup();
    await service.login(LOGIN);
    await service.lock();
    await service.unlock(fixture.password);
    await service.sync();
    expect(server.refreshCount).toBe(1);
    // The rotated refresh token is stored, still encrypted.
    expect(JSON.stringify(deps.stored.account)).not.toContain('refresh-2');
  });

  it('restores the unlocked vault after a worker restart', async () => {
    const { service, deps, server } = setup();
    await service.login(LOGIN);

    // A new worker: fresh memory, same storage.
    const vault = new VaultState();
    const search = createSearchIndex();
    server.offline = true;
    const restarted = new VaultService(vault, search, deps);
    expect(await restarted.status()).toMatchObject({ state: 'unlocked', itemCount: 2 });
    expect(search.search('server').map((i) => i.name)).toEqual(['Server notes']);
  });

  it('logs out and forgets everything', async () => {
    const { service, deps } = setup();
    await service.login(LOGIN);
    const status = await service.logout();
    expect(status.state).toBe('logged-out');
    expect(deps.stored.account).toBeNull();
    expect(deps.stored.session).toBeNull();
    expect(deps.stored.cache.size).toBe(0);
  });

  it('broadcasts status changes', async () => {
    const { service, deps } = setup();
    const seen: string[] = [];
    deps.onStatus = (status) => seen.push(status.state);
    await service.login(LOGIN);
    await service.lock();
    expect(seen).toEqual(['unlocked', 'locked']);
  });
});

describe('two-step login', () => {
  it('asks for a code, then logs in with it and remembers this browser', async () => {
    const { service, server, deps } = setup();
    server.twoFactor = true;
    let error: unknown;
    try {
      await service.login(LOGIN);
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({
      code: 'two-factor-required',
      details: { providers: [0, 1], emailHint: 'a***@example.com' },
    });

    const status = await service.login({
      ...LOGIN,
      challenge: {
        twoFactor: { provider: TwoFactorProvider.Authenticator, token: '123 456', remember: true },
      },
    });
    expect(status.state).toBe('unlocked');
    expect(server.forms.at(-1)?.get('twoFactorToken')).toBe('123456');
    expect([...deps.stored.remembered.values()]).toEqual([expect.stringMatching(/^2\./)]);

    // The encrypted token works until explicit logout.
    await service.lock();
    await service.login(LOGIN);
    expect(server.forms.at(-1)?.get('twoFactorProvider')).toBe('5');
    await service.logout();
    expect(await codeOf(service.login(LOGIN))).toBe('two-factor-required');
  });

  it('forgets a remember token the server no longer accepts', async () => {
    const { service, server, deps } = setup();
    server.twoFactor = true;
    deps.stored.remembered.set(`https://vault.example.com|${fixture.email}`, 'stale');
    expect(await codeOf(service.login(LOGIN))).toBe('two-factor-required');
    expect(deps.stored.remembered.size).toBe(0);
  });

  it('rejects a wrong code', async () => {
    const { service, server } = setup();
    server.twoFactor = true;
    const challenge = {
      twoFactor: { provider: TwoFactorProvider.Authenticator, token: '000000', remember: false },
    };
    expect(await codeOf(service.login({ ...LOGIN, challenge }))).toBe('two-factor-required');
  });

  it('handles Bitwarden new-device verification', async () => {
    const { service, server } = setup();
    server.newDevice = true;
    expect(await codeOf(service.login(LOGIN))).toBe('new-device-verification');
    const status = await service.login({ ...LOGIN, challenge: { newDeviceOtp: '654321' } });
    expect(status.state).toBe('unlocked');
  });

  it('asks the server to email a code for the waiting login', async () => {
    const { service, server } = setup();
    server.twoFactor = true;
    let body: unknown;
    server.routes.set(
      '/api/two-factor/send-email-login',
      () => new Response(null, { status: 200 }),
    );
    const original = server.fetch;
    server.fetch = (url, init) => {
      if (url.endsWith('/send-email-login')) body = JSON.parse(init!.body as string);
      return original(url, init);
    };
    expect(await codeOf(service.sendLoginEmail())).toBe('That login took too long. Start again.');
    expect(await codeOf(service.login(LOGIN))).toBe('two-factor-required');
    await service.sendLoginEmail();
    expect(body).toEqual({
      email: fixture.email,
      masterPasswordHash: fixture.masterPasswordHash,
      deviceIdentifier: '00000000-0000-4000-8000-000000000000',
    });
  });

  it('keeps the waiting login in the worker, so a reopened popup can finish it', async () => {
    const { service, server, deps, vault, search } = setup();
    server.twoFactor = true;
    expect(await codeOf(service.login(LOGIN))).toBe('two-factor-required');
    expect(deps.stored.pendingLogin).toMatchObject({ step: 'two-factor', email: fixture.email });
    // Never the master password itself.
    expect(JSON.stringify(deps.stored.pendingLogin)).not.toContain(fixture.password);

    // A restarted worker reads it back from session storage.
    const restarted = createTestService(vault, search, server, deps).service;
    expect(await restarted.pendingLoginView()).toMatchObject({
      step: 'two-factor',
      serverUrl: 'https://vault.example.com',
      details: { providers: [0, 1] },
      error: null,
    });
    expect(
      await codeOf(
        restarted.continueLogin({
          twoFactor: {
            provider: TwoFactorProvider.Authenticator,
            token: '000000',
            remember: false,
          },
        }),
      ),
    ).toBe('two-factor-required');
    const status = await restarted.continueLogin({
      twoFactor: { provider: TwoFactorProvider.Authenticator, token: '123456', remember: false },
    });
    expect(status.state).toBe('unlocked');
    expect(deps.stored.pendingLogin).toBeNull();
    expect(await restarted.pendingLoginView()).toBeNull();
  });

  it('drops a waiting login after 15 minutes, and on start over', async () => {
    const { service, server, deps } = setup();
    server.twoFactor = true;
    await codeOf(service.login(LOGIN));
    deps.advance(16 * 60_000);
    expect(await service.pendingLoginView()).toBeNull();
    await codeOf(service.login(LOGIN));
    await service.cancelLogin();
    expect(deps.stored.pendingLogin).toBeNull();
  });

  it('continues a new-device verification from the waiting login', async () => {
    const { service, server } = setup();
    server.newDevice = true;
    expect(await codeOf(service.login(LOGIN))).toBe('new-device-verification');
    expect(await service.pendingLoginView()).toMatchObject({ step: 'new-device' });
    expect((await service.continueLogin({ newDeviceOtp: '654321' })).state).toBe('unlocked');
  });
});

describe('two-step login in a tab', () => {
  const WEBAUTHN_OPTIONS = {
    challenge: 'Y2hhbGxlbmdl',
    rpId: 'vault.example.com',
    allowCredentials: [{ type: 'public-key', id: 'a2V5' }],
    userVerification: 'discouraged',
  };
  const CONNECTOR = 'https://vault.example.com/webauthn-fallback-connector.html?data=x';
  const DUO_AUTH = 'https://api-1234abcd.duosecurity.com/oauth/v1/authorize?client_id=x';

  async function waiting(params: Record<string, unknown>) {
    const ctx = setup();
    ctx.server.twoFactor = true;
    ctx.server.twoFactorParams = params;
    expect(await codeOf(ctx.service.login(LOGIN))).toBe('two-factor-required');
    return ctx;
  }

  it('reads a security key on the server’s own page and finishes there', async () => {
    const { service, deps, server } = await waiting({ '7': WEBAUTHN_OPTIONS, '0': null });
    await service.startBrowserTwoFactor(TwoFactorProvider.WebAuthn, false);
    const opened = new URL(deps.stored.opened[0]!);
    expect(opened.origin + opened.pathname).toBe(
      'https://vault.example.com/webauthn-fallback-connector.html',
    );
    expect(opened.searchParams.get('v')).toBe('2');
    const data = JSON.parse(atob(opened.searchParams.get('data')!)) as { data: string };
    expect(JSON.parse(data.data)).toEqual(WEBAUTHN_OPTIONS);
    // The view says which method the tab runs; the options themselves stay in the worker.
    const view = await service.pendingLoginView();
    expect(view).toMatchObject({ flowProvider: TwoFactorProvider.WebAuthn });
    expect(JSON.stringify(view)).not.toContain('Y2hhbGxlbmdl');

    const answer = { token: 'webauthn-ok', remember: true };
    // Another tab, or the right tab on another page, doesn't count.
    await service.browserTwoFactorResult(999, CONNECTOR, answer);
    await service.browserTwoFactorResult(
      101,
      'https://evil.example/webauthn-fallback-connector.html',
      answer,
    );
    expect((await service.status()).state === 'unlocked').toBe(false);

    await service.browserTwoFactorResult(101, CONNECTOR, answer);
    expect((await service.status()).state === 'unlocked').toBe(true);
    expect(server.forms.at(-1)?.get('twoFactorProvider')).toBe('7');
    expect(server.forms.at(-1)?.get('twoFactorRemember')).toBe('1');
    expect(deps.stored.closed).toEqual([101]);
    expect(deps.stored.popupShown).toBe(1);
    expect(deps.stored.pendingLogin).toBeNull();
  });

  it('keeps the login waiting with an error when the key is refused', async () => {
    const { service, deps } = await waiting({ '7': WEBAUTHN_OPTIONS });
    await service.startBrowserTwoFactor(TwoFactorProvider.WebAuthn, false);
    await service.browserTwoFactorResult(101, CONNECTOR, { token: 'wrong', remember: false });
    expect((await service.status()).state === 'unlocked').toBe(false);
    expect(await service.pendingLoginView()).toMatchObject({
      step: 'two-factor',
      error: 'That didn’t work. Try again.',
      flowProvider: null,
    });
    expect(deps.stored.popupShown).toBe(1);
  });

  it('opens Duo and takes the code from the server’s redirect page', async () => {
    const { service, deps, server } = await waiting({ '2': { Host: 'x', AuthUrl: DUO_AUTH } });
    await service.startBrowserTwoFactor(TwoFactorProvider.Duo, true);
    expect(deps.stored.opened).toEqual([DUO_AUTH]);
    // Duo's own pages pass by first.
    await service.browserTwoFactorResult(101, DUO_AUTH, null);
    expect((await service.status()).state === 'unlocked').toBe(false);
    await service.browserTwoFactorResult(
      101,
      'https://vault.example.com/duo-redirect-connector.html?client=browser&code=duo-code&state=duo-state',
      null,
    );
    expect((await service.status()).state === 'unlocked').toBe(true);
    expect(server.forms.at(-1)?.get('twoFactorToken')).toBe('duo-code|duo-state');
    expect(server.forms.at(-1)?.get('twoFactorRemember')).toBe('1');
  });

  it('refuses Duo addresses that aren’t Duo’s, and the old Duo prompt', async () => {
    const evil = await waiting({
      '2': { AuthUrl: 'https://api-1.duosecurity.com.evil.example/oauth/v1/authorize' },
    });
    expect(await codeOf(evil.service.startBrowserTwoFactor(TwoFactorProvider.Duo, false))).toBe(
      'The server sent an unusable Duo address',
    );
    const old = await waiting({ '2': { Host: 'api-1.duosecurity.com', Signature: 'sig' } });
    expect(await codeOf(old.service.startBrowserTwoFactor(TwoFactorProvider.Duo, false))).toMatch(
      /old Duo prompt/,
    );
    expect(old.deps.stored.opened).toEqual([]);
  });

  it('only opens methods the account has', async () => {
    const { service } = await waiting({ '0': null });
    expect(await codeOf(service.startBrowserTwoFactor(TwoFactorProvider.WebAuthn, false))).toBe(
      'That two-step method isn’t available for this login',
    );
  });
});

describe('log in with device', () => {
  async function approve(server: ReturnType<typeof setup>['server'], approved = true) {
    const [, request] = [...server.authRequests][0]!;
    const crypto = await sdk();
    const userKey = await fixtureUserKey();
    const key = crypto.encapsulate_key_unsigned(
      userKey,
      fromBase64(request.body.publicKey as string),
    );
    request.answer = { requestApproved: approved, key: approved ? key : null };
  }

  it('waits for another device, then logs in with the key it sent', async () => {
    const { service, server, deps } = setup();
    const phrase = await service.startDeviceLogin(SERVER, fixture.email);
    expect(phrase.split('-')).toHaveLength(5);
    const [, request] = [...server.authRequests][0]!;
    expect(request.body).toMatchObject({
      email: fixture.email,
      type: 0,
      deviceIdentifier: '00000000-0000-4000-8000-000000000000',
    });
    expect(request.body.accessCode).toMatch(/^[A-Za-z0-9]{25}$/);
    expect(
      await fingerprintPhrase(fixture.email, fromBase64(request.body.publicKey as string)),
    ).toBe(phrase);
    expect(await service.pendingLoginView()).toMatchObject({
      step: 'device-approval',
      fingerprint: phrase,
    });

    expect(await service.checkDeviceLogin()).toBeNull();
    await approve(server);
    const status = await service.checkDeviceLogin();
    expect(status?.state).toBe('unlocked');
    const form = server.forms.at(-1)!;
    expect(form.get('authRequest')).toBe('request-1');
    expect(form.get('password')).toBe(request.body.accessCode);
    expect(deps.stored.pendingLogin).toBeNull();

    // The master password still unlocks later: the account kept the protected key and KDF.
    await service.lock();
    expect((await service.unlock(fixture.password)).state).toBe('unlocked');
  });

  it('explains that the browser must have logged in before', async () => {
    const { service, server } = setup();
    server.routes.set(
      '/api/auth-requests',
      () => new Response(JSON.stringify({ message: "AuthRequest doesn't exist" }), { status: 400 }),
    );
    expect(await codeOf(service.startDeviceLogin(SERVER, fixture.email))).toMatch(
      /master password on this browser once first/,
    );
    server.routes.set('/api/devices/knowndevice', () => new Response('true', { status: 200 }));
    expect(await service.knownDevice(SERVER, fixture.email)).toBe(true);
    server.routes.set('/api/devices/knowndevice', () => new Response('false', { status: 200 }));
    expect(await service.knownDevice(SERVER, fixture.email)).toBe(false);
  });

  it('stops when the other device denies the request', async () => {
    const { service, server } = setup();
    await service.startDeviceLogin(SERVER, fixture.email);
    await approve(server, false);
    expect(await codeOf(service.checkDeviceLogin())).toBe(
      'The login was denied on your other device.',
    );
    expect(await service.pendingLoginView()).toBeNull();
  });

  it('asks for two-step login after approval when the server wants it', async () => {
    const { service, server } = setup();
    server.twoFactor = true;
    await service.startDeviceLogin(SERVER, fixture.email);
    await approve(server);
    expect(await codeOf(service.checkDeviceLogin())).toBe('two-factor-required');
    const status = await service.continueLogin({
      twoFactor: { provider: TwoFactorProvider.Authenticator, token: '123456', remember: false },
    });
    expect(status.state).toBe('unlocked');
  });
});

describe('background sync', () => {
  it('skips the full sync when the revision has not changed', async () => {
    const { service, server } = setup();
    await service.login(LOGIN);
    const syncs = () => server.calls.filter((c) => c === '/api/sync').length;
    expect(syncs()).toBe(1);

    await service.backgroundSync();
    expect(syncs()).toBe(1);

    server.revision += 1;
    await service.backgroundSync();
    expect(syncs()).toBe(2);
  });

  it('shows an error in the status instead of throwing', async () => {
    const { service, server } = setup();
    await service.login(LOGIN);
    server.offline = true;
    await service.backgroundSync(true);
    expect((await service.status()).syncError).toMatch(/Could not reach/);
    server.offline = false;
    await service.backgroundSync(true);
    expect((await service.status()).syncError).toBeNull();
  });

  it('does nothing while locked', async () => {
    const { service, server } = setup();
    await service.login(LOGIN);
    await service.lock();
    const before = server.calls.length;
    await service.backgroundSync(true);
    expect(server.calls.length).toBe(before);
  });
});

describe('item access', () => {
  it('shows an item with secrets concealed, and reveals them on request', async () => {
    const { service } = setup();
    await service.login(LOGIN);
    const detail = await service.item(loginId);
    expect(detail.name).toBe(loginItem.name);
    expect(detail.notes).toBe(loginItem.notes);
    expect(detail.uris.map((u) => u.uri)).toEqual(loginItem.uris);
    const fields = detail.sections.flatMap((s) => s.fields);
    expect(fields.find((f) => f.id === 'login.username')?.value).toBe(loginItem.username);
    expect(fields.find((f) => f.id === 'login.password')).toMatchObject({
      kind: 'concealed',
      value: null,
    });
    expect(JSON.stringify(detail)).not.toContain(loginItem.password);
    expect(JSON.stringify(detail)).not.toContain(loginItem.totp);

    expect(await service.reveal(loginId, 'login.password')).toBe(loginItem.password);
    const totp = await service.totp(loginId);
    expect(totp.code).toMatch(/^\d{6}$/);
    await expect(service.reveal(loginId, 'login.username')).rejects.toThrow();
  });

  it('asks for the master password on re-prompt items', async () => {
    const { service, server } = setup();
    server.sync = structuredClone(fixture.sync);
    server.sync.ciphers.find((c) => c.id === loginId)!.reprompt = 1;
    await service.login(LOGIN);
    expect(await codeOf(service.item(loginId))).toBe('reprompt-required');
    expect((await service.item(loginId, { masterPassword: LOGIN.masterPassword })).reprompt).toBe(
      true,
    );
    expect(await codeOf(service.reveal(loginId, 'login.password'))).toBe('reprompt-required');
    await expect(
      service.reveal(loginId, 'login.password', { masterPassword: 'wrong' }),
    ).rejects.toThrow('Incorrect master password');
    expect(
      await service.reveal(loginId, 'login.password', { masterPassword: fixture.password }),
    ).toBe(loginItem.password);
  });

  it('asks once per popup session, until the popup closes or the vault locks', async () => {
    const { service, server } = setup();
    server.sync = structuredClone(fixture.sync);
    server.sync.ciphers.find((c) => c.id === loginId)!.reprompt = 1;
    await service.login(LOGIN);
    const session = 'a'.repeat(32);
    const other = 'b'.repeat(32);
    expect(service.grants.connect(session)).toBe(true);
    expect(service.grants.connect(other)).toBe(true);

    expect(await codeOf(service.item(loginId, { session }))).toBe('reprompt-required');
    // A wrong password grants nothing.
    await expect(service.item(loginId, { session, masterPassword: 'wrong' })).rejects.toThrow(
      'Incorrect master password',
    );
    expect(await codeOf(service.reveal(loginId, 'login.password', { session }))).toBe(
      'reprompt-required',
    );
    await service.item(loginId, { session, masterPassword: fixture.password });
    // The same popup isn't asked again, for any protected action.
    expect(await service.reveal(loginId, 'login.password', { session })).toBe(loginItem.password);
    expect((await service.editable(loginId, { session })).draft.reprompt).toBe(true);
    expect((await service.totp(loginId, { session })).code).toMatch(/^\d{6}$/);
    // Another popup, or no popup, still is.
    expect(await codeOf(service.item(loginId, { session: other }))).toBe('reprompt-required');
    expect(await codeOf(service.item(loginId))).toBe('reprompt-required');

    // Locking ends the grant, even for a popup that stays open.
    await service.lock();
    await service.unlock(fixture.password);
    expect(await codeOf(service.item(loginId, { session }))).toBe('reprompt-required');
    await service.item(loginId, { session, masterPassword: fixture.password });
    // Closing the popup ends it too, and a closed session can't be granted again.
    service.grants.disconnect(session);
    expect(await codeOf(service.item(loginId, { session }))).toBe('reprompt-required');
    await service.item(loginId, { session, masterPassword: fixture.password });
    expect(await codeOf(service.item(loginId, { session }))).toBe('reprompt-required');
  });

  it('refuses item access while locked', async () => {
    const { service } = setup();
    await service.login(LOGIN);
    await service.lock();
    expect(await codeOf(service.item(loginId))).toBe('locked');
  });
});

describe('organizations (read-only)', () => {
  it('decrypts organization items and collections', async () => {
    const { service, server, search, vault } = setup();
    server.sync = (await orgVault()).sync;
    const status = await service.login(LOGIN);
    expect(status.itemCount).toBe(3);
    expect(search.search('wiki').map((i) => i.id)).toEqual([ORG_CIPHER_ID]);
    expect(search.search('runbook').map((i) => i.id)).toEqual([ORG_CIPHER_ID]);

    const detail = await service.item(ORG_CIPHER_ID);
    expect(detail).toMatchObject({ organization: 'Acme', collections: ['Engineering'] });
    expect(await service.reveal(ORG_CIPHER_ID, 'login.password')).toBe('team-secret');
    expect(await service.reveal(ORG_CIPHER_ID, 'field.0')).toBe('4321');

    await service.lock();
    expect(vault.orgKeys.size).toBe(0);
  });

  it('respects "hide passwords" from the organization', async () => {
    const { service, server } = setup();
    server.sync = (await orgVault({ viewPassword: false })).sync;
    await service.login(LOGIN);
    const fields = (await service.item(ORG_CIPHER_ID)).sections.flatMap((s) => s.fields);
    expect(fields.find((f) => f.id === 'login.password')?.canReveal).toBe(false);
    await expect(service.reveal(ORG_CIPHER_ID, 'login.password')).rejects.toThrow(
      'Your organization hides this value',
    );
    const editor = await service.editable(ORG_CIPHER_ID);
    expect(editor.draft.login).toBeNull();
    expect(editor.draft.fields).toEqual([]);
    editor.draft.notes = 'Updated notes';
    await service.saveItem({
      id: editor.id,
      draft: editor.draft,
      revisionDate: editor.revisionDate,
    });
    expect((await service.fillData(editor.id)).item.fields[0]?.value).toBe('4321');
    // Autofill still gets it, as in the official clients.
    expect((await service.fillData(ORG_CIPHER_ID)).item.login?.password).toBe('team-secret');
  });
});
