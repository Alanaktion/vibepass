import { log } from '../shared/log';
import { sendMessage } from '../shared/messaging';

/**
 * On the vault server's WebAuthn fallback page, pass its answer to the worker. The page posts
 * `{ command: 'webAuthnResult', data, remember }` to its own window, as Bitwarden's extension
 * expects. Any page could post that, so the worker only takes it from the tab it opened for a
 * waiting login, on the server's own connector page.
 */
export function listenForWebAuthnResult(): void {
  if (!location.pathname.endsWith('/webauthn-fallback-connector.html')) return;
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== window || typeof event.data !== 'object' || event.data === null) return;
    const message = event.data as { command?: unknown; data?: unknown; remember?: unknown };
    if (message.command !== 'webAuthnResult' || typeof message.data !== 'string') return;
    sendMessage('two-factor:webauthn-result', {
      token: message.data,
      remember: message.remember === true,
    }).catch(() => {
      log.warn('could not pass the security key answer on');
    });
  });
}
