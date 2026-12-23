// Dev-only helper for the Playwright checks, excluded from typecheck and lint.
/**
 * Download an attachment the way the popup does, over the attachment port
 * (src/shared/attachment-port.ts), from any open extension page.
 *
 * @param {import('playwright').Page} page
 * @param {string} id
 * @param {string} attachmentId
 * @returns {Promise<{ ok: boolean, error?: string, code?: string, fileName?: string, base64: string }>}
 */
export function readAttachment(page, id, attachmentId) {
  return page.evaluate(
    ([cipher, attachment]) =>
      new Promise((resolve) => {
        const port = chrome.runtime.connect({ name: 'vibepass:attachment' });
        let binary = '';
        port.onMessage.addListener((message) => {
          if (message.type === 'chunk') {
            binary += atob(message.base64);
            port.postMessage({ type: 'next' });
          } else if (message.type === 'done') {
            port.disconnect();
            const { ok, data, error, code } = message.result;
            resolve({ ok, error, code, fileName: data?.fileName, base64: btoa(binary) });
          }
        });
        port.postMessage({ type: 'download', id: cipher, attachmentId: attachment });
      }),
    /** @type {const} */ ([id, attachmentId]),
  );
}
