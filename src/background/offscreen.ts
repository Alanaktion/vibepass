/** Chrome's offscreen document: a page for what a service worker can't do itself. */

interface ChromeOffscreen {
  hasDocument(): Promise<boolean>;
  createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
}

/** Open the offscreen document unless it is open already. An extension may only have one. */
export async function ensureOffscreen(): Promise<void> {
  const offscreen = (globalThis as { chrome?: { offscreen?: ChromeOffscreen } }).chrome?.offscreen;
  if (!offscreen) throw new Error('Offscreen documents are not available');
  if (await offscreen.hasDocument()) return;
  await offscreen
    .createDocument({
      url: 'offscreen/index.html',
      reasons: ['CLIPBOARD', 'BLOBS'],
      justification:
        'Clear copied passwords from the clipboard after a timeout, and upload encrypted attachments with progress',
    })
    .catch((error: unknown) => {
      // Two callers racing to create it is fine; anything else is not.
      if (!(error instanceof Error && /single offscreen/i.test(error.message))) throw error;
    });
}
