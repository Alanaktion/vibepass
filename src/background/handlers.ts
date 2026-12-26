import { log } from '../shared/log';
import { passwordRulesFor } from '../vault/site-data';
import { isScopeId } from '../vault/scope';
import type { SearchIndex } from '../search';
import type { Runtime } from '../shared/browser';
import type { Settings } from '../storage/settings';
import type { VaultState } from '../vault/state';
import type { Handlers } from './router';
import type { VaultService } from './service';
import type { createAutofill } from './autofill';
import type { createPasskeys } from './passkeys';
import {
  unlockRpId,
  type askBiometric,
  type BiometricRequest,
  type ResumeBiometric,
} from './biometric';
import browser from '../shared/browser';
import type { openFullView } from './full-view';
import { fromBase64, toBase64 } from '../crypto';

export interface BackgroundContext {
  vault: VaultState;
  search: SearchIndex;
  service: VaultService;
  autofill?: ReturnType<typeof createAutofill>;
  passkeys?: ReturnType<typeof createPasskeys>;
  clipboard?: { scheduleClear(): Promise<void> };
  settings?: {
    load(): Promise<Settings>;
    save(patch: Partial<Settings>): Promise<Settings>;
  };
  /** Open the toolbar popup, for the inline menu's "unlock" row. */
  openPopup?: () => Promise<void>;
  /** Open the full view in a tab (issue #15). */
  openFullView?: typeof openFullView;
  /** Run Touch ID or Windows Hello in an extension window (Chrome and Edge only). */
  biometric?: typeof askBiometric;
  /** Picks the unlock passkey's relying party (tests replace the permission check). */
  unlockRpId?: typeof unlockRpId;
  /** This extension's origin, which gate-mode assertions must name. */
  extensionOrigin?: string;
  now?: () => number;
}

/** The tab of a content script in a tab's top frame; the inline menu is refused anywhere else. */
function topFrameTab(sender: Runtime.MessageSender): { tabId: number; url: string } {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.frameId !== 0 || sender.url === undefined) {
    throw new Error('Untrusted sender');
  }
  return { tabId, url: sender.url };
}

/** The full view (issue #15) runs in a tab; it must never fill into itself. */
function notOwnTab(tabId: number, sender: Runtime.MessageSender): void {
  if (sender.tab?.id === tabId) throw new Error('Vibepass can’t fill its own page');
}

/** Opening the popup checks for vault changes, at most this often. */
const POPUP_SYNC_INTERVAL_MS = 60_000;

/**
 * Finish a biometric request with the window's answer: save the new passkey (PRF or gate mode),
 * or unlock with it. Also used by a restarted worker (see listenForBiometricAnswers).
 */
export function finishBiometricFor(
  service: VaultService,
  extensionOrigin?: string,
  { restarted = false } = {},
): ResumeBiometric {
  return async (request, result, step) => {
    service.biometricStep = step;
    const rpId = request.rpId;
    if (request.mode === 'enroll') {
      // A store without PRF answers with its public key: gate mode (see storage/biometric.ts).
      if ('prf' in result) {
        await service.enrollBiometric(result.credentialId, request.salt, result.prf, rpId);
        return;
      }
      if ('publicKey' in result) {
        await service.enrollBiometricGate(result.credentialId, result.publicKey, rpId);
        return;
      }
    } else if (request.mode === 'unlock' && 'prf' in result) {
      await service.unlockWithBiometric(result.credentialId, result.prf);
      return;
    } else if (request.mode === 'verify' && 'assertion' in result) {
      const origin = extensionOrigin ?? new URL(browser.runtime.getURL('')).origin;
      await service.unlockWithBiometricGate(
        result.credentialId,
        result.assertion,
        origin,
        // Only a restarted worker lost the challenge it handed out; it kept a copy.
        restarted ? fromBase64(request.challenge) : undefined,
      );
      return;
    }
    throw new Error('Try again.');
  };
}

/** Message handlers. They stay thin: VaultService owns the order of operations. */
export function createHandlers(ctx: BackgroundContext): Handlers {
  const { vault, search, service } = ctx;
  const now = ctx.now ?? (() => Date.now());
  let lastPopupSync = 0;
  const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new Error(`${what} is not available`);
    return value;
  };

  return {
    'vault:status': async () => {
      const status = await service.status();
      if (status.state === 'unlocked' && now() - lastPopupSync > POPUP_SYNC_INTERVAL_MS) {
        lastPopupSync = now();
        void service.backgroundSync();
      }
      return status;
    },
    'vault:login': (request) => service.login(request),
    'vault:login-continue': ({ challenge }) => service.continueLogin(challenge),
    'vault:pending-login': () => service.pendingLoginView(),
    'vault:cancel-login': () => service.cancelLogin().then(() => undefined),
    'vault:send-login-email': () => service.sendLoginEmail().then(() => undefined),
    'vault:resend-device-code': () => service.resendDeviceCode().then(() => undefined),
    'vault:two-factor-tab': ({ provider, remember }) =>
      service.startBrowserTwoFactor(provider, remember).then(() => undefined),
    'vault:known-device': ({ serverUrl, email }) => service.knownDevice(serverUrl, email),
    'vault:device-login': ({ serverUrl, email }) => service.startDeviceLogin(serverUrl, email),
    'vault:device-login-check': () => service.checkDeviceLogin(),
    'two-factor:webauthn-result': async ({ token, remember }, sender) => {
      // Only the top frame of a tab; the service checks it's the tab and page it opened.
      if (sender.tab?.id === undefined || (sender.frameId ?? 0) !== 0) return;
      if (typeof token !== 'string' || token.length > 20_000) return;
      await service.browserTwoFactorResult(sender.tab.id, sender.url, {
        token,
        remember: (remember as unknown) === true,
      });
    },
    'vault:unlock': ({ masterPassword }) => service.unlock(masterPassword),
    'vault:unlock-pin': ({ pin }) => service.unlockWithPin(pin),
    'pin:set': async ({ pin, afterRestart, reprompt, masterPassword }) => {
      await service.verifyPassword(masterPassword);
      return service.setPin(pin, { afterRestart, reprompt });
    },
    'pin:options': async ({ masterPassword, ...patch }) => {
      if (patch.afterRestart || patch.reprompt) await service.verifyPassword(masterPassword);
      return service.setPinOptions(patch);
    },
    'pin:remove': () => service.removePin(),
    'biometric:enroll': async ({ masterPassword }) => {
      await service.verifyPassword(masterPassword);
      const ask = need(ctx.biometric, 'Biometric unlock');
      const finish = finishBiometricFor(service, ctx.extensionOrigin);
      const salt = toBase64(crypto.getRandomValues(new Uint8Array(32)));
      const serverUrl = service.serverUrl;
      const rpId = serverUrl ? await (ctx.unlockRpId ?? unlockRpId)(serverUrl) : undefined;
      if (!rpId && __BROWSER__ === 'firefox') {
        throw new Error(
          'Firefox can use Touch ID only when your server has a domain name, not an IP address.',
        );
      }
      const request: BiometricRequest = {
        mode: 'enroll',
        salt,
        ...(rpId === undefined ? {} : { rpId }),
      };
      await ask(request, (result, step) => finish(request, result, step));
      // The popup closed when the window took focus; bring it back to show the result.
      void ctx.openPopup?.().catch(() => undefined);
      return service.status();
    },
    'biometric:unlock': async () => {
      const ask = need(ctx.biometric, 'Biometric unlock');
      const finish = finishBiometricFor(service, ctx.extensionOrigin);
      const saved = await service.biometricRequest();
      if (!saved) throw new Error('Biometric unlock is off. Unlock with your master password.');
      await ask(saved, (result, step) => finish(saved, result, step));
      void ctx.openPopup?.().catch(() => undefined);
      return service.status();
    },
    'biometric:remove': () => service.removeBiometric(),
    'vault:lock': () => service.lock(),
    'vault:logout': () => service.logout(),
    'vault:sync': () => service.sync(),

    'vault:search': async ({ query, url, formTypes, type, favorites, folderId, scope, sort }) => {
      await service.status();
      if (!vault.isUnlocked) return [];
      return search.search(query, {
        ...(url === undefined ? {} : { url }),
        ...(formTypes === undefined ? {} : { formTypes }),
        ...(type === undefined ? {} : { type }),
        ...(favorites === true ? { favorites } : {}),
        ...(folderId === undefined ? {} : { folderId }),
        ...(scope !== undefined && isScopeId(scope) ? { vault: scope } : {}),
        ...(sort === undefined ? {} : { sort }),
      });
    },
    'vault:item': ({ id, ...auth }) => service.item(id, auth),
    'vault:reveal': ({ id, fieldId, ...auth }) => service.reveal(id, fieldId, auth),
    'vault:totp': ({ id, ...auth }) => service.totp(id, auth),
    'vault:delete-attachment': ({ id, attachmentId, revisionDate, ...auth }) =>
      service.deleteAttachment({ id, attachmentId, revisionDate }, auth),

    'autofill:fill': (request, sender) => {
      notOwnTab(request.tabId, sender);
      return need(ctx.autofill, 'Autofill').fill(request);
    },
    'autofill:inspect': async ({ tabId }) => {
      const fields = await need(ctx.autofill, 'Autofill').inspectTab(tabId);
      // A content script from before an update may not report card and address forms.
      return {
        username: fields.username,
        password: fields.password,
        totp: fields.totp,
        card: Boolean(fields.card as unknown),
        identity: Boolean(fields.identity as unknown),
      };
    },
    'autofill:page-ready': async ({ loginForms }, sender) => {
      const tabId = sender.tab?.id;
      const url = sender.url;
      log.debug('page ready', { tabId: tabId ?? -1, loginForms });
      if (!ctx.autofill) return undefined;
      if (tabId === undefined || sender.frameId !== 0 || url === undefined) return undefined;
      // A "Sign in with" chain in this tab moves on with every page, login form or not.
      if (ctx.autofill.hasChain(tabId)) {
        await ctx.autofill.chainPageLoaded(tabId, url, loginForms).catch(() => {
          log.debug('sign-in chain step skipped');
        });
        return undefined;
      }
      // Only the top page fills on load, and only for the page the browser says sent this.
      if (loginForms === 0) return undefined;
      // Restores an unlocked vault after the worker restarted, like the inline menu does.
      await service.status();
      await ctx.autofill.pageLoaded(tabId, url).catch(() => {
        log.debug('fill on page load skipped');
      });
      return undefined;
    },
    'autofill:frame-ready': (_request, sender) => {
      const tabId = sender.tab?.id;
      const frameId = sender.frameId;
      if (tabId === undefined || frameId === undefined || frameId === 0) {
        throw new Error('Untrusted sender');
      }
      need(ctx.autofill, 'Autofill').frameReady(tabId, frameId);
      return undefined;
    },
    'autofill:menu': async (_request, sender) => {
      const { tabId, url } = topFrameTab(sender);
      // Restores an unlocked vault after the worker restarted, like the popup does.
      await service.status();
      return need(ctx.autofill, 'Autofill').menu(tabId, url);
    },
    'autofill:menu-fill': ({ id }, sender) => {
      const { tabId } = topFrameTab(sender);
      return need(ctx.autofill, 'Autofill').fillFromMenu(tabId, id);
    },
    'autofill:open-popup': async (_request, sender) => {
      topFrameTab(sender);
      await need(ctx.openPopup, 'Popup')();
      return undefined;
    },

    'autofill:submitted': (login, sender) => {
      const { tabId, url } = topFrameTab(sender);
      return need(ctx.autofill, 'Autofill').submitted(tabId, url, login);
    },
    'autofill:pending-prompt': async (_request, sender) => {
      const { tabId, url } = topFrameTab(sender);
      await service.status();
      const autofill = need(ctx.autofill, 'Autofill');
      return { prompt: autofill.pendingPrompt(tabId, url), offer: await autofill.offersToSave() };
    },
    'autofill:sign-in': (request, sender) => {
      if (request.tabId !== undefined) notOwnTab(request.tabId, sender);
      return need(ctx.autofill, 'Autofill').signIn(request);
    },
    'autofill:provider-click': async ({ provider }, sender) => {
      const { tabId, url } = topFrameTab(sender);
      await need(ctx.autofill, 'Autofill').providerClicked(tabId, url, provider);
      return undefined;
    },
    'autofill:save-answer': (reply, sender) => {
      const { tabId, url } = topFrameTab(sender);
      return need(ctx.autofill, 'Autofill').answer(tabId, url, reply);
    },
    'autofill:generate': async ({ rules }, sender) => {
      const { url } = topFrameTab(sender);
      // The field's own passwordrules win; otherwise Apple's list may know the site's rules.
      return {
        password: await service.generatePassword({ rules: rules ?? passwordRulesFor(url) }),
      };
    },

    'passkey:available': async (_request, sender) => {
      const { url } = topFrameTab(sender);
      return { available: await need(ctx.passkeys, 'Passkeys').available(url) };
    },
    'passkey:get-options': (request, sender) => {
      const { url } = topFrameTab(sender);
      return need(ctx.passkeys, 'Passkeys').getOptions(url, request);
    },
    'passkey:get': ({ request, cipherId, credentialId }, sender) => {
      const { url } = topFrameTab(sender);
      return need(ctx.passkeys, 'Passkeys').get(url, request, cipherId, credentialId);
    },
    'passkey:create-options': (request, sender) => {
      const { url } = topFrameTab(sender);
      return need(ctx.passkeys, 'Passkeys').createOptions(url, request);
    },
    'passkey:create': ({ request, cipherId, owner }, sender) => {
      const { url } = topFrameTab(sender);
      return need(ctx.passkeys, 'Passkeys').create(url, request, cipherId, owner);
    },

    'vault:edit': ({ id, ...auth }) => service.editable(id, auth),
    'vault:save': async (request) => ({ id: await service.saveItem(request) }),
    'vault:organize': ({ id, ...patch }) => service.organize(id, patch).then(() => undefined),
    'vault:set-collections': ({ id, collectionIds }) => service.setCollections(id, collectionIds),
    'vault:trash-item': ({ id }) => service.trashItem(id).then(() => undefined),
    'vault:bulk': (request) => service.bulk(request),
    'vault:restore': ({ id }) => service.restoreItem(id).then(() => undefined),
    'vault:delete-forever': ({ id }) => service.deleteItem(id).then(() => undefined),
    'vault:trash': async () => {
      await service.status();
      return [...service.trash()];
    },
    'vault:folders': async () => {
      await service.status();
      return [...service.folders()];
    },
    'vault:save-targets': async () => {
      await service.status();
      const preferred = service.defaultOwner();
      return {
        personal: service.personalShown(),
        targets: service.saveTargets(),
        preferred,
      };
    },
    'vault:scopes': () => service.scopeView(),
    'vault:set-scopes': ({ enabled }) => service.setScopes(enabled),
    'vault:dismiss-new-scopes': () => service.dismissNewScopes().then(() => undefined),
    'folder:create': ({ name }) => service.createFolder(name),
    'folder:rename': ({ id, name }) => service.renameFolder(id, name).then(() => undefined),
    'folder:delete': ({ id }) => service.deleteFolder(id).then(() => undefined),
    'generator:options': () => service.generatorOptions(),
    'generator:generate': async ({ options }) => ({
      password: await service.generatePassword({ options }),
    }),
    'generator:history': () => service.generatorHistory(),
    'generator:clear-history': () => service.clearGeneratorHistory().then(() => undefined),
    'ssh:generate': ({ algorithm }) => service.generateSshKey(algorithm),
    'ssh:import': ({ privateKey, passphrase }) => service.importSshKey(privateKey, passphrase),

    'clipboard:copied': () =>
      need(ctx.clipboard, 'Clipboard')
        .scheduleClear()
        .then(() => undefined),
    'ui:open-full': async ({ target }) => {
      await need(ctx.openFullView, 'Full view')(target === undefined ? {} : { target });
      return undefined;
    },
    'settings:get': () => need(ctx.settings, 'Settings').load(),
    'settings:set': async ({ masterPassword, ...patch }) => {
      const settings = need(ctx.settings, 'Settings');
      if (patch.skipPasskeyVerification && !(await settings.load()).skipPasskeyVerification) {
        await service.verifyPassword(masterPassword);
      }
      return settings.save(patch);
    },
  };
}
