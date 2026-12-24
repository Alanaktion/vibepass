import { useState } from 'preact/hooks';
import { sendMessage } from '../../shared/messaging';
import { useBiometricSupport } from '../biometric';
import { usePopup } from '../context';
import { errorMessage, withReprompt } from '../lib';
import { Toggle } from './SettingsControls';

/** Turn Touch ID or Windows Hello unlock on or off, where the browser and device can do it. */
export function BiometricSettings() {
  const ctx = usePopup();
  const support = useBiometricSupport();
  const [busy, setBusy] = useState(false);
  if (!support.available && !ctx.status.biometric) return null;

  async function toggle(on: boolean) {
    setBusy(true);
    try {
      // Turning it on opens a window for the browser's prompt, which usually closes this popup.
      const status = on
        ? await withReprompt(ctx.askMasterPassword, (answer) =>
            sendMessage('biometric:enroll', { ...answer }),
          )
        : await sendMessage('biometric:remove');
      if (!status) return;
      ctx.onStatus(status);
      if (on) ctx.toast(`${support.label} unlock is on`);
    } catch (err) {
      ctx.toast(errorMessage(err, 'Could not change biometric unlock'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Toggle
      label={`Unlock with ${support.label || 'biometrics'}`}
      description="Uses a passkey on this device. If that passkey is deleted, unlock with your master password and turn this on again."
      checked={ctx.status.biometric}
      disabled={busy || (!support.available && !ctx.status.biometric)}
      onChange={(on) => void toggle(on)}
    />
  );
}
