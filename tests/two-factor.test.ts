import { describe, expect, it } from 'vitest';
import { hashPhrase, makeAccessCode } from '../src/crypto/auth-request';
import { EFF_LONG_WORDLIST } from '../src/crypto/wordlist';
import {
  duoAuthUrl,
  duoResultFrom,
  isConnectorPage,
  webauthnConnectorUrl,
} from '../src/background/two-factor-tabs';

describe('fingerprint phrase', () => {
  it('uses the EFF long list in Bitwarden’s order', () => {
    expect(EFF_LONG_WORDLIST).toHaveLength(7776);
    expect(EFF_LONG_WORDLIST[0]).toBe('abacus');
    expect(EFF_LONG_WORDLIST[7775]).toBe('zoom');
  });

  it('reads the hash as one big-endian number, lowest base-7776 digit first', () => {
    const hash = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(hashPhrase(hash)).toEqual(['muster', 'mumbo', 'crucial', 'heroism', 'multitude']);
  });
});

describe('access code', () => {
  it('is 25 random letters and digits', () => {
    const a = makeAccessCode();
    expect(a).toMatch(/^[A-Za-z0-9]{25}$/);
    expect(makeAccessCode()).not.toBe(a);
  });
});

describe('two-step login pages', () => {
  it('builds the WebAuthn connector URL the way the official extension does', () => {
    const url = new URL(
      webauthnConnectorUrl('https://v.example/sub', { challenge: 'é' }, 'chrome-extension://x/'),
    );
    expect(url.pathname).toBe('/sub/webauthn-fallback-connector.html');
    // UTF-8 base64, which the page's b64Decode undoes.
    const raw = atob(url.searchParams.get('data')!);
    const text = new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
    expect(JSON.parse((JSON.parse(text) as { data: string }).data)).toEqual({ challenge: 'é' });
    expect(url.searchParams.get('parent')).toBe('chrome-extension://x/');
  });

  it('accepts only Duo’s own authorize URLs', () => {
    const ok = 'https://api-abc123.duosecurity.com/oauth/v1/authorize?x=1';
    expect(duoAuthUrl({ AuthUrl: ok })).toBe(ok);
    expect(
      duoAuthUrl({ AuthUrl: 'https://api-abc.duofederal.com/oauth/v1/authorize' }),
    ).toBeTruthy();
    for (const bad of [
      'http://api-abc.duosecurity.com/oauth/v1/authorize',
      'https://api-abc.duosecurity.com:8443/oauth/v1/authorize',
      'https://user:pw@api-abc.duosecurity.com/oauth/v1/authorize',
      'https://api-abc.duosecurity.com/other',
      'https://evil.example/oauth/v1/authorize',
    ]) {
      expect(() => duoAuthUrl({ AuthUrl: bad })).toThrow('unusable Duo address');
    }
  });

  it('takes Duo’s answer only from the server’s redirect page', () => {
    const server = 'https://v.example/sub';
    expect(
      duoResultFrom(`${server}/duo-redirect-connector.html?code=c&state=s&client=browser`, server),
    ).toBe('c|s');
    expect(
      duoResultFrom('https://evil.example/sub/duo-redirect-connector.html?code=c&state=s', server),
    ).toBeNull();
    expect(duoResultFrom(`${server}/duo-redirect-connector.html?code=c`, server)).toBeNull();
    expect(isConnectorPage('not a url', server, 'x.html')).toBe(false);
  });
});
