import { describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { createHandlers, finishBiometricFor } from '../src/background/handlers';
import {
  listenForBiometricAnswers,
  unlockRpId,
  type BiometricRequest,
  type BiometricResult,
} from '../src/background/biometric';
import { VaultService } from '../src/background/service';
import { toBase64 } from '../src/crypto';
import { createSearchIndex } from '../src/search';
import { VaultState } from '../src/vault/state';
import { officialVaults } from './fixtures';
import { createTestService, fakeServer } from './helpers';

const fixture = officialVaults.pbkdf2;
const LOGIN = {
  serverUrl: 'https://vault.example.com/',
  email: fixture.email,
  masterPassword: fixture.password,
};
const PRF = toBase64(new Uint8Array(32).fill(7));
const CREDENTIAL = toBase64(new Uint8Array(16).fill(1));

function setup() {
  const vault = new VaultState();
  const search = createSearchIndex();
  const { service, deps } = createTestService(vault, search, fakeServer(fixture));
  return { vault, search, service, deps };
}

describe('biometric unlock', { timeout: 30_000 }, () => {
  it('wraps the user key with the PRF output, and unlocks with it after a restart', async () => {
    const { service, deps, vault, search } = setup();
    await service.login(LOGIN);
    const status = await service.enrollBiometric(CREDENTIAL, 'c2FsdA==', PRF);
    expect(status.biometric).toBe(true);
    expect(deps.stored.biometric).toMatchObject({ mode: 'prf', protectedUserKey: /^2\./ });
    expect(JSON.stringify(deps.stored.biometric)).not.toContain(PRF);
    await service.lock();

    const restarted = new VaultService(vault, search, deps);
    expect((await restarted.status()).biometric).toBe(true);
    expect(await restarted.biometricRequest()).toEqual({
      mode: 'unlock',
      credentialId: CREDENTIAL,
      salt: 'c2FsdA==',
    });
    const unlocked = await restarted.unlockWithBiometric(CREDENTIAL, PRF);
    expect(unlocked).toMatchObject({ state: 'unlocked', itemCount: 2 });
  });

  it('refuses another passkey or a wrong PRF output', async () => {
    const { service } = setup();
    await service.login(LOGIN);
    await service.enrollBiometric(CREDENTIAL, 'c2FsdA==', PRF);
    await service.lock();
    await expect(service.unlockWithBiometric(toBase64(new Uint8Array(16)), PRF)).rejects.toThrow(
      'isn’t the one',
    );
    await expect(
      service.unlockWithBiometric(CREDENTIAL, toBase64(new Uint8Array(32).fill(8))),
    ).rejects.toThrow('didn’t unlock');
    expect((await service.status()).state).toBe('locked');
  });

  it('is removed on request and on logout', async () => {
    const { service, deps } = setup();
    await service.login(LOGIN);
    await service.enrollBiometric(CREDENTIAL, 'c2FsdA==', PRF);
    expect((await service.removeBiometric()).biometric).toBe(false);
    await service.enrollBiometric(CREDENTIAL, 'c2FsdA==', PRF);
    await service.logout();
    expect(deps.stored.biometric).toBeNull();
  });

  it('runs setup and unlock through the biometric window', async () => {
    const { service, vault, search } = setup();
    await service.login(LOGIN);
    const requests: BiometricRequest[] = [];
    const steps: string[] = [];
    const handlers = createHandlers({
      vault,
      search,
      service,
      unlockRpId: () => Promise.resolve('vault.example.com'),
      biometric: async (request, finish) => {
        requests.push(request);
        const result: BiometricResult = { credentialId: CREDENTIAL, prf: PRF };
        await finish(result, (step) => steps.push(step));
      },
    });
    const sender = {};
    await expect(handlers['biometric:enroll']({}, sender)).rejects.toMatchObject({
      code: 'reprompt-required',
    });
    expect(requests).toEqual([]);
    const enrolled = await handlers['biometric:enroll'](
      { masterPassword: LOGIN.masterPassword },
      sender,
    );
    expect(enrolled.biometric).toBe(true);
    expect(requests[0]).toMatchObject({ mode: 'enroll', rpId: 'vault.example.com' });
    expect(steps).toContain('starting setup');
    await service.lock();
    const unlocked = await handlers['biometric:unlock'](undefined, sender);
    expect(unlocked.state).toBe('unlocked');
    expect(requests[1]).toEqual({
      mode: 'unlock',
      credentialId: CREDENTIAL,
      rpId: 'vault.example.com',
      salt: (requests[0] as { salt: string }).salt,
    });
  });

  it('makes the passkey for the server’s domain when Vibepass may use it', async () => {
    const contains = vi.mocked(browser.permissions.contains);
    contains.mockResolvedValue(true);
    try {
      expect(await unlockRpId('https://vault.example.com/')).toBe('vault.example.com');
      expect(await unlockRpId('http://localhost:8000')).toBe('localhost');
      expect(contains).toHaveBeenCalledWith({ origins: ['https://vault.example.com/*'] });
      // IP addresses and bare host names can't be relying parties.
      expect(await unlockRpId('https://192.168.1.5/')).toBeUndefined();
      expect(await unlockRpId('http://[::1]:8000/')).toBeUndefined();
      expect(await unlockRpId('https://nas/')).toBeUndefined();
      contains.mockResolvedValue(false);
      expect(await unlockRpId('https://vault.example.com/')).toBeUndefined();
    } finally {
      contains.mockResolvedValue(false);
    }
  });

  it('finishes setup after the background restarted while Touch ID was up', async () => {
    const { service, deps } = setup();
    await service.login(LOGIN);
    const id = 'f00d';
    const url = `chrome-extension://test-extension-id/popup/index.html?biometric=${id}`;
    await browser.storage.session.set({
      biometricPending: { id, url, request: { mode: 'enroll', salt: 'c2FsdA==' } },
    });
    const addListener = vi.mocked(browser.runtime.onMessage.addListener);
    addListener.mockClear();
    const reopened = vi.fn();
    listenForBiometricAnswers(
      finishBiometricFor(service, undefined, { restarted: true }),
      reopened,
    );
    const listener = addListener.mock.calls[0]![0] as (
      message: unknown,
      sender: { id: string; url: string },
    ) => Promise<unknown> | undefined;
    const sender = { id: 'test-extension-id', url };
    const answer = { biometricAnswer: id, result: { credentialId: CREDENTIAL, prf: PRF } };

    expect(listener({ type: 'vault:status' }, sender)).toBeUndefined();
    expect(await listener(answer, { ...sender, url: `${url}x` })).toEqual({
      error: 'Untrusted sender',
    });
    expect(await listener(answer, sender)).toEqual({ done: true });
    expect(deps.stored.biometric).toMatchObject({ mode: 'prf', credentialId: CREDENTIAL });
    expect(reopened).toHaveBeenCalled();
    // Single use: the saved request is gone.
    expect(await listener(answer, sender)).toMatchObject({ error: /lost this request/ });
  });

  describe('gate mode, for stores without PRF', () => {
    const ORIGIN = 'chrome-extension://abcdef';

    async function passkey() {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'sign',
        'verify',
      ]);
      const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
      const sign = async (challenge: string, options: { origin?: string; flags?: number } = {}) => {
        const b64url = challenge.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const clientData = new TextEncoder().encode(
          JSON.stringify({
            type: 'webauthn.get',
            challenge: b64url,
            origin: options.origin ?? ORIGIN,
          }),
        );
        const authData = new Uint8Array(37);
        authData[32] = options.flags ?? 0x05;
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientData));
        const signed = new Uint8Array([...authData, ...hash]);
        const raw = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed),
        );
        return {
          authenticatorData: toBase64(authData),
          clientDataJSON: toBase64(clientData),
          signature: toBase64(der(raw)),
        };
      };
      return { publicKey: toBase64(spki), sign };
    }

    /** Web Crypto signs r || s; WebAuthn authenticators send DER. */
    function der(raw: Uint8Array): Uint8Array {
      const int = (v: Uint8Array) => {
        let i = 0;
        while (i < v.length - 1 && v[i] === 0) i++;
        let out = v.slice(i);
        if ((out[0] ?? 0) & 0x80) out = new Uint8Array([0, ...out]);
        return [0x02, out.length, ...out];
      };
      const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
      return new Uint8Array([0x30, body.length, ...body]);
    }

    async function challengeOf(service: VaultService): Promise<string> {
      const request = await service.biometricRequest();
      if (request?.mode !== 'verify') throw new Error('expected a verify request');
      return request.challenge;
    }

    it('unlocks with a fresh signed check while the browser runs, never from disk', async () => {
      const { service, deps, vault, search } = setup();
      await service.login(LOGIN);
      const key = await passkey();
      const status = await service.enrollBiometricGate(CREDENTIAL, key.publicKey, 'vault.test');
      expect(status).toMatchObject({ biometric: true, biometricReady: true });
      // Nothing on disk can open the vault; the gate key is memory-only.
      expect(deps.stored.biometric).toEqual({
        mode: 'gate',
        userId: expect.any(String),
        credentialId: CREDENTIAL,
        rpId: 'vault.test',
        publicKey: key.publicKey,
      });
      expect(deps.stored.biometricGate?.protectedUserKey).toMatch(/^2\./);
      await service.lock();
      expect(deps.stored.biometricGate).not.toBeNull();

      const challenge = await challengeOf(service);
      const unlocked = await service.unlockWithBiometricGate(
        CREDENTIAL,
        await key.sign(challenge),
        ORIGIN,
      );
      expect(unlocked).toMatchObject({ state: 'unlocked', itemCount: 2 });

      // A browser restart clears storage.session: the master password (or PIN) comes first.
      await service.lock();
      deps.stored.biometricGate = null;
      const restarted = new VaultService(vault, search, deps);
      expect(await restarted.status()).toMatchObject({ biometric: true, biometricReady: false });
      await expect(restarted.biometricRequest()).rejects.toThrow('After a browser restart');
      await restarted.unlock(fixture.password);
      await vi.waitFor(() => {
        expect(deps.stored.biometricGate).not.toBeNull();
      });
      expect((await restarted.status()).biometricReady).toBe(true);
    });

    it('refuses replays, other origins, missing verification, and other keys', async () => {
      const { service } = setup();
      await service.login(LOGIN);
      const key = await passkey();
      await service.enrollBiometricGate(CREDENTIAL, key.publicKey);
      await service.lock();
      const old = await challengeOf(service);
      const fresh = await challengeOf(service);
      const refuse = async (assertion: Awaited<ReturnType<typeof key.sign>>) => {
        await expect(
          service.unlockWithBiometricGate(CREDENTIAL, assertion, ORIGIN),
        ).rejects.toThrow();
      };
      await refuse(await key.sign(old));
      await refuse(await key.sign(fresh, { origin: 'https://evil.test' }));
      await refuse(await key.sign(fresh, { flags: 0x01 }));
      await refuse(await (await passkey()).sign(fresh));
      expect((await service.status()).state).toBe('locked');
      // The right answer still works, once.
      const answer = await key.sign(fresh);
      expect((await service.unlockWithBiometricGate(CREDENTIAL, answer, ORIGIN)).state).toBe(
        'unlocked',
      );
      await service.lock();
      await refuse(answer);
    });
  });
});
