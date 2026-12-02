import type { VaultStatus } from '../../shared/messages';
import { CLIPBOARD_CLEAR_CHOICES, LOCK_AFTER_CHOICES, type Settings } from '../../storage/settings';
import type { SaveSettings } from './SettingsView';
import { Choice, SettingsGroup, Toggle } from './SettingsControls';
import { BiometricSettings } from './BiometricSettings';
import { PinSettings } from './PinSettings';

interface Props {
  settings: Settings;
  save: SaveSettings;
}

const minutes = (m: number) =>
  m === 0 ? 'Never' : m < 60 ? `${String(m)} min` : `${String(m / 60)} h`;
const seconds = (s: number) =>
  s === 0 ? 'Never' : s < 60 ? `${String(s)} s` : `${String(s / 60)} min`;

/** The one-line summary on the settings list. */
export function lockSummary(settings: Settings, status: VaultStatus): string {
  const lock =
    settings.lockAfterMinutes === 0
      ? 'No idle lock'
      : `Locks after ${minutes(settings.lockAfterMinutes)}`;
  const unlock = [status.biometric && 'biometrics', status.pin.set && 'PIN'].filter(
    (u): u is string => Boolean(u),
  );
  return unlock.length ? `${lock} · Unlock with ${unlock.join(' or ')}` : lock;
}

/** When Vibepass locks, the ways to unlock it, and the clipboard. */
export function SecuritySettings({ settings, save }: Props) {
  return (
    <div class="settings-page">
      <SettingsGroup title="Locking">
        <Choice
          label="Lock after inactivity"
          value={settings.lockAfterMinutes}
          choices={LOCK_AFTER_CHOICES}
          format={minutes}
          onChange={(m) => {
            save({ lockAfterMinutes: m });
          }}
        />
        <Toggle
          label="Lock when my computer locks or sleeps"
          checked={settings.lockOnSystemLock}
          onChange={(on) => {
            save({ lockOnSystemLock: on });
          }}
        />
      </SettingsGroup>

      <SettingsGroup
        title="Unlocking"
        note="Your master password always works, and is needed after you log out."
      >
        <BiometricSettings />
        <PinSettings />
      </SettingsGroup>

      <SettingsGroup title="Clipboard">
        <Choice
          label="Clear copied passwords after"
          value={settings.clipboardClearSeconds}
          choices={CLIPBOARD_CLEAR_CHOICES}
          format={seconds}
          onChange={(s) => {
            save({ clipboardClearSeconds: s });
          }}
        />
      </SettingsGroup>
    </div>
  );
}
