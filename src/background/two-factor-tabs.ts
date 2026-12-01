/**
 * WebAuthn and Duo two-step login run on pages, not in the popup.
 *
 * WebAuthn: the server checks that the assertion's origin is its own, so the security key has
 * to be read on a page the server serves. Every Bitwarden web vault (and Vaultwarden, which
 * ships it) has `webauthn-fallback-connector.html` for exactly this: it reads the key and posts
 * `{ command: 'webAuthnResult', data, remember }` to its own window, where our content script
 * picks it up. The iframe connector would be nicer, but servers only let Bitwarden's own
 * extension ids frame it.
 *
 * Duo (Universal Prompt): the server hands out an AuthUrl on Duo's domain, and Duo sends the
 * browser back to the server's `duo-redirect-connector.html?code=…&state=…`. The worker watches
 * the tab it opened and takes `code|state` from that URL.
 *
 * Results count only from the tab Vibepass opened, on the server's own connector page.
 */
import { TwoFactorProvider } from '../api/types';

export const WEBAUTHN_CONNECTOR = 'webauthn-fallback-connector.html';
export const DUO_CONNECTOR = 'duo-redirect-connector.html';

/** Providers that need a tab rather than a code typed into the popup. */
export const BROWSER_PROVIDERS: readonly TwoFactorProvider[] = [
  TwoFactorProvider.WebAuthn,
  TwoFactorProvider.Duo,
  TwoFactorProvider.OrganizationDuo,
];

/** UTF-8 safe base64, the form the connector's b64Decode expects. */
function b64Utf8(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The connector page for the server's WebAuthn challenge (v2 parameters, as Bitwarden's
 * extension sends them). `parent` is required by the page but unused by the fallback flow.
 */
export function webauthnConnectorUrl(serverUrl: string, options: unknown, parent: string): string {
  if (typeof options !== 'object' || options === null) {
    throw new Error('The server sent no security key challenge. Try logging in again.');
  }
  const data = b64Utf8(JSON.stringify({ data: JSON.stringify(options) }));
  const query = new URLSearchParams({ data, parent, v: '2', locale: 'en' });
  return `${serverUrl}/${WEBAUTHN_CONNECTOR}?${query.toString()}`;
}

/**
 * Duo's AuthUrl, checked the way Bitwarden's own redirect connector checks it, so a server can't
 * send the user to some other site.
 */
export function duoAuthUrl(params: unknown): string {
  const authUrl =
    typeof params === 'object' && params !== null
      ? (params as { AuthUrl?: unknown }).AuthUrl
      : undefined;
  if (typeof authUrl !== 'string' || authUrl === '') {
    throw new Error(
      'Your server uses the old Duo prompt, which Vibepass doesn’t support. Ask your admin to turn on Duo’s Universal Prompt, or use another two-step method.',
    );
  }
  let url: URL;
  try {
    url = new URL(authUrl);
  } catch {
    throw new Error('The server sent an unusable Duo address');
  }
  const ok =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    (url.port === '' || url.port === '443') &&
    url.pathname === '/oauth/v1/authorize' &&
    /^api-[a-zA-Z0-9]+\.(duosecurity|duofederal)\.com$/.test(url.hostname);
  if (!ok) throw new Error('The server sent an unusable Duo address');
  return url.href;
}

/** True when `url` is the given connector page on the vault server. */
export function isConnectorPage(url: string | undefined, serverUrl: string, page: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const expected = new URL(`${serverUrl}/${page}`);
    return parsed.origin === expected.origin && parsed.pathname === expected.pathname;
  } catch {
    return false;
  }
}

/** Duo's answer (`code|state`) from the redirect connector URL, or null if this isn't it. */
export function duoResultFrom(url: string | undefined, serverUrl: string): string | null {
  if (!url || !isConnectorPage(url, serverUrl, DUO_CONNECTOR)) return null;
  const params = new URL(url).searchParams;
  const code = params.get('code');
  const state = params.get('state');
  return code && state ? `${code}|${state}` : null;
}
