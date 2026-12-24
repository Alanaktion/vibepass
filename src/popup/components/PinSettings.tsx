import { useState } from 'preact/hooks';
import type { PinOptions } from '../../shared/messages';
import { sendMessage } from '../../shared/messaging';
import { usePopup } from '../context';
import { errorMessage, withReprompt } from '../lib';
import { Toggle } from './SettingsControls';

/** Matches the worker's MIN_PIN_LENGTH; the worker checks again. */
const MIN_LENGTH = 4;

/** Set up, change, or turn off unlocking with a PIN. */
export function PinSettings() {
  const ctx = usePopup();
  const pin = ctx.status.pin;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [confirm, setConfirm] = useState('');
  const [options, setOptions] = useState<PinOptions>({ afterRestart: false, reprompt: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function startEditing() {
    setOptions({ afterRestart: pin.afterRestart, reprompt: pin.repromptSetting });
    setValue('');
    setConfirm('');
    setError(null);
    setEditing(true);
  }

  async function savePin(e: Event) {
    e.preventDefault();
    if (value !== confirm) {
      setError('The PINs don’t match');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const status = await withReprompt(ctx.askMasterPassword, (answer) =>
        sendMessage('pin:set', { pin: value, ...options, ...answer }),
      );
      if (!status) return;
      ctx.onStatus(status);
      setEditing(false);
      ctx.toast(pin.set ? 'PIN changed' : 'PIN unlock is on');
    } catch (err) {
      setError(errorMessage(err, 'Could not set the PIN'));
    } finally {
      setValue('');
      setConfirm('');
      setBusy(false);
    }
  }

  function change(patch: Partial<PinOptions>) {
    withReprompt(ctx.askMasterPassword, (answer) =>
      sendMessage('pin:options', { ...patch, ...answer }),
    ).then(
      (status) => {
        if (status) ctx.onStatus(status);
      },
      (err: unknown) => {
        ctx.toast(errorMessage(err, 'Could not save'));
      },
    );
  }

  if (editing) {
    return (
      <form class="setting pin-setup" onSubmit={(e) => void savePin(e)}>
        <span class="setting-label">{pin.set ? 'Change your PIN' : 'Set up a PIN'}</span>
        <label>
          {pin.set ? 'New PIN' : 'PIN'}
          <input
            type="password"
            autocomplete="off"
            value={value}
            minLength={MIN_LENGTH}
            onInput={(e) => {
              setValue(e.currentTarget.value);
            }}
            autoFocus
            required
          />
        </label>
        <label>
          Confirm PIN
          <input
            type="password"
            autocomplete="off"
            value={confirm}
            onInput={(e) => {
              setConfirm(e.currentTarget.value);
            }}
            required
          />
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={!options.afterRestart}
            onChange={(e) => {
              setOptions({ ...options, afterRestart: !e.currentTarget.checked });
            }}
          />
          Ask for my master password after the browser restarts
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={options.reprompt}
            onChange={(e) => {
              setOptions({ ...options, reprompt: e.currentTarget.checked });
            }}
          />
          Accept my PIN for items that ask for the master password
        </label>
        <p class="setting-desc">
          Use at least {MIN_LENGTH} characters. After 5 wrong PINs, Vibepass asks for your master
          password.
        </p>
        {error && (
          <p role="alert" class="error">
            {error}
          </p>
        )}
        <div class="row end">
          <button
            type="button"
            class="secondary"
            onClick={() => {
              setEditing(false);
            }}
          >
            Cancel
          </button>
          <button type="submit" class="primary" disabled={busy || value.length < MIN_LENGTH}>
            {busy ? 'Saving…' : pin.set ? 'Change PIN' : 'Turn on PIN unlock'}
          </button>
        </div>
      </form>
    );
  }

  if (!pin.set) {
    return (
      <div class="setting">
        <div class="setting-main">
          <span class="setting-label">Unlock with a PIN</span>
          <button type="button" class="secondary small-button" onClick={startEditing}>
            Set up PIN…
          </button>
        </div>
        <p class="setting-desc">A shorter code for unlocking on this browser.</p>
      </div>
    );
  }

  return (
    <>
      <div class="setting">
        <div class="setting-main">
          <span class="setting-label">Unlock with a PIN</span>
          <span class="status-pill">On</span>
        </div>
        {!pin.unlock && (
          <p class="setting-desc">
            It works again after the next unlock with your master password.
          </p>
        )}
        <div class="row setting-actions">
          <button type="button" class="secondary small-button" onClick={startEditing}>
            Change PIN…
          </button>
          <button
            type="button"
            class="secondary small-button danger"
            onClick={() => {
              sendMessage('pin:remove').then(ctx.onStatus, (err: unknown) => {
                ctx.toast(errorMessage(err, 'Could not turn off the PIN'));
              });
            }}
          >
            Turn off PIN
          </button>
        </div>
      </div>
      <Toggle
        label="Ask for my master password after the browser restarts"
        checked={!pin.afterRestart}
        onChange={(on) => {
          change({ afterRestart: !on });
        }}
      />
      <Toggle
        label="Accept my PIN for items that ask for the master password"
        checked={pin.repromptSetting}
        onChange={(on) => {
          change({ reprompt: on });
        }}
      />
    </>
  );
}
