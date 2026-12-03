import { useEffect, useState } from 'preact/hooks';
import type { Settings } from '../../storage/settings';
import {
  builtInPasswordState,
  setBuiltInPasswordsOff,
  type BuiltInState,
} from '../browserPasswords';
import { usePopup } from '../context';
import { errorMessage } from '../lib';
import type { SaveSettings } from './SettingsView';
import { SettingsGroup, Toggle } from './SettingsControls';

interface Props {
  settings: Settings;
  save: SaveSettings;
}

/** The kinds of form the suggestions menu can be shown on. */
const KINDS = [
  { key: 'inlineMenuLogins', label: 'Passwords', hint: 'logins and new passwords' },
  { key: 'inlineMenuCards', label: 'Cards', hint: 'payment forms' },
  { key: 'inlineMenuIdentities', label: 'Identities', hint: 'address forms' },
] as const;

/** Suggestions on web pages, filling, saving, and passkeys. */
export function AutofillSettings({ settings, save }: Props) {
  const ctx = usePopup();
  const [builtIn, setBuiltIn] = useState<BuiltInState | null>(null);

  useEffect(() => {
    void builtInPasswordState().then(setBuiltIn);
  }, []);

  const menuOn = settings.inlineMenu;

  function setPageLoad(on: boolean) {
    if (!on) {
      save({ autofillOnPageLoad: false });
      return;
    }
    void ctx
      .confirm(
        'Vibepass will fill your login as soon as a page with a login form loads, without a click. A compromised or untrusted page could read it before you notice. Vibepass only does this on secure pages, never for items that ask for your master password, and never into frames.',
        'Turn on',
      )
      .then((ok) => {
        if (ok) save({ autofillOnPageLoad: true });
      });
  }

  return (
    <div class="settings-page">
      <SettingsGroup title="Suggestions on web pages">
        <Toggle
          label="Show autofill suggestions"
          description="A menu under form fields with the items that fit, so you can fill with a click or the arrow keys."
          checked={menuOn}
          onChange={(on) => {
            save({ inlineMenu: on });
          }}
        >
          <fieldset class="kinds" disabled={!menuOn}>
            <legend>Show suggestions for</legend>
            {KINDS.map(({ key, label, hint }) => (
              <label key={key} class="kind" title={`Suggest on ${hint}`}>
                <input
                  type="checkbox"
                  checked={settings[key]}
                  onChange={(e) => {
                    save({ [key]: e.currentTarget.checked });
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
        </Toggle>
      </SettingsGroup>

      <SettingsGroup title="Filling">
        <Toggle
          label="Fill on page load"
          description="Fill the best saved login as soon as a secure page with a login form loads, without a click. Off by default."
          checked={settings.autofillOnPageLoad}
          onChange={setPageLoad}
        />
        <Toggle
          label="Copy one-time passwords"
          description="After filling a login that has one, copy its code so you can paste it on the next step."
          checked={settings.autoCopyTotp}
          onChange={(on) => {
            save({ autoCopyTotp: on });
          }}
        />
        <Toggle
          label="Submit “Sign in with” logins"
          description="When you sign in with GitHub, Google, or another provider from Vibepass, submit the provider’s login form after filling it. Only for sign-ins you start in Vibepass."
          checked={settings.signInWithAutoSubmit}
          onChange={(on) => {
            save({ signInWithAutoSubmit: on });
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="Saving">
        <Toggle
          label="Offer to save logins"
          description={
            settings.allowEdits
              ? 'After you sign in or change a password, offer to save or update the login.'
              : 'Turn on editing under Vault to save logins from web pages.'
          }
          checked={settings.allowEdits && settings.offerToSave}
          disabled={!settings.allowEdits}
          onChange={(on) => {
            save({ offerToSave: on });
          }}
        />
        <Toggle
          label="Turn off the browser’s password manager"
          description={
            builtIn === 'other-extension'
              ? 'Another extension controls this setting.'
              : builtIn === 'locked'
                ? 'Your administrator controls this setting.'
                : builtIn === 'off'
                  ? 'Already off in your browser settings.'
                  : 'Stops the browser’s own save prompts and autofill competing with Vibepass.'
          }
          checked={builtIn === 'off-by-us' || builtIn === 'off'}
          disabled={builtIn === 'locked' || builtIn === 'other-extension' || builtIn === 'off'}
          onChange={(on) => {
            setBuiltInPasswordsOff(on).then(setBuiltIn, (err: unknown) => {
              ctx.toast(errorMessage(err, 'Could not change the browser setting'));
            });
          }}
        />
      </SettingsGroup>

      <SettingsGroup title="Passkeys">
        <Toggle
          label="Use passkeys saved in Vibepass"
          description={`Sign in with passkeys from your vault${settings.allowEdits ? ', and save new ones to it' : ''}. Choose “Use another device” to use your browser or a security key instead.`}
          checked={settings.passkeys}
          onChange={(on) => {
            save({ passkeys: on });
          }}
        />
        {settings.passkeys && (
          <Toggle
            label="Skip identity verification"
            description="Don’t ask for your master password when a site asks to verify it’s you before using a passkey. Sites that require verification may decline."
            checked={settings.skipPasskeyVerification}
            onChange={(on) => {
              save({ skipPasskeyVerification: on });
            }}
          />
        )}
      </SettingsGroup>
    </div>
  );
}
