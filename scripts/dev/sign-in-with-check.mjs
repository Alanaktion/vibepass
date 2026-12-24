// Dev-only Playwright script, excluded from typecheck and lint (Playwright is not a dependency).
/**
 * "Sign in with" check (issue #11, ADR 0007): drives the built Chrome extension (dist/chrome) in
 * Chromium against a local Vaultwarden, with a local site and a stand-in GitHub. Chromium maps
 * app.site.test and github.com to a local https server (self-signed, certificate errors
 * ignored), so nothing reaches the real GitHub. It writes to the vault: use a throwaway account.
 *
 *   node scripts/dev/sign-in-with-check.mjs <serverUrl> <email> [screenshotDir]
 *
 * Needs port 443 (run as root, as in Claude cloud sessions) and openssl.
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/** @type {typeof import('playwright')} */
const { chromium } = createRequire(import.meta.url)('playwright');

const password = process.env.VIBEPASS_TEST_PASSWORD;
const [serverUrl, email, shots] = process.argv.slice(2);
if (!serverUrl || !email || !password) {
  console.error('Set VIBEPASS_TEST_PASSWORD and run: sign-in-with-check.mjs <serverUrl> <email>');
  process.exit(2);
}
const root = fileURLToPath(new URL('../..', import.meta.url));
const results = /** @type {[string, boolean][]} */ ([]);
const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

const SITE = 'app.site.test';
const STYLE = `<style>
  body { font: 15px system-ui, sans-serif; margin: 48px; color: #1c1c1e; }
  .box { max-width: 360px; display: flex; flex-direction: column; gap: 12px; }
  a.btn, button { display: block; text-align: center; padding: 10px; border-radius: 8px;
    border: 1px solid #c7c7cc; color: inherit; text-decoration: none; background: #fff; font: inherit; }
  input { font: inherit; padding: 8px; border: 1px solid #c7c7cc; border-radius: 6px; }
  footer { margin-top: 48px; color: #666; }
</style>`;
const SITE_LOGIN = `<!doctype html><title>Site · Log in</title>${STYLE}
  <div class="box">
    <h1>Log in to Site</h1>
    <a class="btn" id="gh" href="https://github.com/login/oauth/authorize?client_id=site&redirect_uri=https%3A%2F%2F${SITE}%2Fcallback">
      <svg width="16" height="16" aria-hidden="true"></svg> Continue with GitHub</a>
    <a class="btn" href="https://accounts.google.com/o/oauth2/v2/auth?client_id=site">Continue with Google</a>
    <p>or</p>
    <a class="btn" href="/email">Log in with email</a>
  </div>
  <footer>Source on <a href="https://github.com/example/site">GitHub</a></footer>`;
const SITE_HOME = `<!doctype html><title>Site · Teams</title>${STYLE}<h1>Signed in to Site</h1>`;
const GITHUB_LOGIN = `<!doctype html><title>Sign in to GitHub</title>${STYLE}
  <form class="box" method="post" action="/session">
    <h1>Sign in to GitHub</h1>
    <label>Username or email address <input id="login_field" name="login" autocomplete="username"></label>
    <label>Password <input id="password" type="password" name="password" autocomplete="current-password"></label>
    <button type="submit" name="commit">Sign in</button>
  </form>
  <script>
    window.seen = {};
    document.addEventListener('input', (e) => (seen[e.target.id] = e.target.value), true);
  </script>`;

const dir = await mkdtemp(join(tmpdir(), 'vp-cert-'));
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=github.com',
    '-addext',
    `subjectAltName=DNS:github.com,DNS:${SITE}`,
    '-keyout',
    join(dir, 'key.pem'),
    '-out',
    join(dir, 'cert.pem'),
  ],
  { stdio: 'ignore' },
);
let submitted = 0;
const server = createServer(
  { key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) },
  (req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    const path = new URL(req.url ?? '/', 'https://x').pathname;
    const html = (/** @type {string} */ body) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(body);
    };
    const go = (/** @type {string} */ to) => {
      res.writeHead(302, { location: to });
      res.end();
    };
    if (host === 'github.com') {
      if (path === '/login/oauth/authorize') return go('https://github.com/login');
      if (path === '/session' && req.method === 'POST') {
        submitted += 1;
        return go(`https://${SITE}/callback`);
      }
      return html(GITHUB_LOGIN);
    }
    if (path === '/callback') return go(`https://${SITE}/teams`);
    if (path === '/teams') return html(SITE_HOME);
    return html(SITE_LOGIN);
  },
);
await new Promise((resolve) => server.listen(443, '127.0.0.1', () => resolve(undefined)));

const ext = await mkdtemp(join(tmpdir(), 'vibepass-ext-'));
await cp(join(root, 'dist/chrome'), ext, { recursive: true });
const manifest = JSON.parse(await readFile(join(ext, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
await writeFile(join(ext, 'manifest.json'), JSON.stringify(manifest));
if (shots) await mkdir(shots, { recursive: true });

const context = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), 'vp-')), {
  channel: 'chromium',
  ignoreDefaultArgs: ['--disable-extensions'],
  headless: true,
  ignoreHTTPSErrors: true,
  args: [
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    `--host-resolver-rules=MAP github.com 127.0.0.1, MAP ${SITE} 127.0.0.1, MAP accounts.google.com 127.0.0.1`,
    '--ignore-certificate-errors',
    // The stand-in hosts are local: don't send them through a proxy from the environment.
    '--no-proxy-server',
  ],
  viewport: { width: 900, height: 700 },
  deviceScaleFactor: 2,
});
let [worker] = context.serviceWorkers();
worker ??= await context.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;
const popup = await context.newPage();
await popup.setViewportSize({ width: 360, height: 580 });
await popup.goto(`chrome-extension://${extId}/popup/index.html`);
const send = (/** @type {string} */ type, /** @type {unknown} */ payload) =>
  popup.evaluate(
    ([t, p]) => chrome.runtime.sendMessage({ source: 'vibepass', type: t, payload: p }),
    /** @type {const} */ ([type, payload]),
  );

/** Text of the page's accessibility tree, which reaches into Vibepass's closed shadow roots. */
const axText = async (/** @type {import('playwright').Page} */ page) => {
  const cdp = await context.newCDPSession(page);
  const { nodes } = /** @type {{ nodes: { name?: { value?: string } }[] }} */ (
    await cdp.send('Accessibility.getFullAXTree')
  );
  await cdp.detach();
  return nodes.map((n) => n.name?.value ?? '').join(' | ');
};
/** Click a button by its text inside the save banner's closed shadow root (a trusted click). */
const clickBanner = async (
  /** @type {import('playwright').Page} */ page,
  /** @type {string} */ label,
) => {
  const cdp = await context.newCDPSession(page);
  const { root: doc } = /** @type {any} */ (
    await cdp.send('DOM.getDocument', { depth: -1, pierce: true })
  );
  /** @type {number | null} */
  let found = null;
  const walk = (/** @type {any} */ node) => {
    if (found !== null) return;
    if (node.nodeName === 'BUTTON' && node.children?.some((c) => c.nodeValue === label)) {
      found = node.backendNodeId;
      return;
    }
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child);
  };
  walk(doc);
  if (found === null) throw new Error(`No banner button ${label}`);
  const { model } = /** @type {any} */ (
    await cdp.send('DOM.getBoxModel', { backendNodeId: found })
  );
  await cdp.detach();
  const [x1, y1, , , x3, y3] = model.content;
  // Clicks count only once the banner has settled (SETTLE_MS in src/content/prompt-guard.ts).
  await page.waitForTimeout(750);
  await page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2);
};
const waitForAx = async (
  /** @type {import('playwright').Page} */ page,
  /** @type {RegExp} */ re,
) => {
  for (let i = 0; i < 40; i++) {
    if (re.test(await axText(page))) return true;
    await page.waitForTimeout(250);
  }
  return false;
};

try {
  await popup.getByLabel('Server URL').fill(serverUrl);
  await popup.getByRole('button', { name: 'Continue' }).click();
  await popup.getByLabel('Email').fill(email);
  await popup.getByLabel('Master password').fill(password);
  await popup.getByRole('button', { name: 'Log in' }).click();
  await popup.getByLabel('Search vault').waitFor();
  await send('settings:set', { allowEdits: true, offerToSave: true });

  const github = await send('vault:save', {
    id: null,
    draft: {
      type: 1,
      name: 'GitHub',
      notes: '',
      favorite: false,
      folderId: null,
      reprompt: false,
      login: {
        username: 'octo-alice',
        password: 'gh-pass-123',
        totp: '',
        uris: [{ uri: 'https://github.com', match: null }],
      },
      card: null,
      identity: null,
      fields: [],
    },
  });
  check('saved a GitHub login', github.ok === true);
  const githubId = github.data.id;

  // Phase 2: sign in through GitHub by hand, come back, save from the banner.
  const site = await context.newPage();
  await site.goto(`https://${SITE}/login`);
  await site.waitForTimeout(500);
  await site.click('#gh');
  await site.waitForURL('https://github.com/login');
  await site.fill('#login_field', 'octo-alice');
  await site.fill('#password', 'gh-pass-123');
  // The inline menu is open under the field; Enter submits like a person would.
  await site.press('#password', 'Enter');
  await site.waitForURL(`https://${SITE}/teams`);
  const offered = await waitForAx(site, /Save “Sign in with GitHub” for app\.site\.test\?/);
  check('offers to save Sign in with GitHub on return to the site', offered);
  const bannerText = await axText(site);
  check('links the GitHub login in the banner', /octo-alice \(GitHub\)/.test(bannerText));
  if (shots) await site.screenshot({ path: join(shots, 'save-banner.png') });
  await clickBanner(site, 'Save');
  check('banner confirms', await waitForAx(site, /Saved to Vibepass/));

  const hits = await send('vault:search', { query: '', url: `https://${SITE}/login`, type: 1 });
  const saved = hits.data?.find((h) => h.siteMatch);
  check(
    'saved a provider-only login linked to the GitHub login',
    saved?.providerOnly === true &&
      saved.providers?.[0]?.provider === 'github' &&
      saved.providers[0].linkedId === githubId &&
      saved.subtitle === 'octo-alice',
  );

  // Popup item view.
  await popup.reload();
  await popup.getByLabel('Search vault').fill(SITE);
  await popup.getByText(SITE, { exact: true }).first().click();
  await popup.getByRole('heading', { name: 'Sign in with' }).waitFor();
  check(
    'item view shows the provider and its linked login',
    (await popup.getByRole('button', { name: 'Sign in with GitHub' }).count()) === 1 &&
      (await popup.getByText('octo-alice').count()) > 0,
  );
  if (shots) await popup.screenshot({ path: join(shots, 'item-view.png') });
  await popup.getByRole('button', { name: 'Edit' }).click();
  await popup.getByLabel('Sign-in provider 1 account').waitFor();
  if (shots) {
    await popup.getByRole('group', { name: 'Sign in with' }).scrollIntoViewIfNeeded();
    await popup.screenshot({ path: join(shots, 'editor.png') });
  }
  check(
    'editor shows GitHub linked to octo-alice',
    (await popup.getByLabel('Sign-in provider 1', { exact: true }).inputValue()) === 'github' &&
      (await popup.getByLabel('Sign-in provider 1 account').inputValue()) === githubId,
  );
  await popup
    .getByRole('button', { name: 'Cancel' })
    .click()
    .catch(() => undefined);

  // Phase 3: from the popup with no site tab, open the site and follow the chain.
  const before = submitted;
  const opened = context.waitForEvent('page');
  const answer = await send('autofill:sign-in', { id: saved.id });
  check('sign-in opens the site', answer.ok === true && answer.data.opened === true);
  const chainTab = await opened;
  await chainTab.waitForURL('https://github.com/login', { timeout: 10_000 });
  check('the chain clicked Continue with GitHub', true);
  await chainTab.waitForFunction(() => /** @type {any} */ (window).seen?.password, null, {
    timeout: 10_000,
  });
  const seen = await chainTab.evaluate(() => /** @type {any} */ (window).seen);
  check(
    'the chain filled the linked GitHub login',
    seen.login_field === 'octo-alice' && seen.password === 'gh-pass-123',
  );
  await chainTab.waitForTimeout(800);
  check(
    'it did not submit without the setting',
    submitted === before && chainTab.url() === 'https://github.com/login',
  );
  if (shots) await chainTab.screenshot({ path: join(shots, 'chain-filled.png') });

  // With auto-submit on, the chain ends back on the site, signed in.
  await send('settings:set', { signInWithAutoSubmit: true });
  const opened2 = context.waitForEvent('page');
  await send('autofill:sign-in', { id: saved.id });
  const chainTab2 = await opened2;
  await chainTab2.waitForURL(`https://${SITE}/teams`, { timeout: 15_000 });
  check('with auto-submit on, it signs in and lands back on the site', submitted === before + 1);

  // A visit to github.com outside a chain doesn't fill by itself.
  const plain = await context.newPage();
  await plain.goto('https://github.com/login');
  await plain.waitForTimeout(1500);
  const untouched = await plain.evaluate(() => /** @type {any} */ (window).seen);
  check('outside a chain, github.com is not filled', !untouched.password);
} catch (error) {
  console.error(error);
  check('ran to the end', false);
} finally {
  await context.close();
  server.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`${String(results.length - failed)} of ${String(results.length)} passed`);
process.exit(failed ? 1 : 0);
