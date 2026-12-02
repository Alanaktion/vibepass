import { ChevronRight, type LucideIcon } from 'lucide-preact';
import { Fragment, type ComponentChildren } from 'preact';
import { useId } from 'preact/hooks';
import { isMac } from '../lib';

/** A titled box of settings rows. */
export function SettingsGroup({
  title,
  note,
  children,
}: {
  title?: string;
  note?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class="settings-group">
      {title && <h2>{title}</h2>}
      <div class="group-body">{children}</div>
      {note && <p class="group-note">{note}</p>}
    </section>
  );
}

interface ToggleProps {
  label: string;
  description?: ComponentChildren;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  children?: ComponentChildren;
}

/** One on/off setting: its name and a switch on one line, what it does underneath. */
export function Toggle({ label, description, checked, disabled, onChange, children }: ToggleProps) {
  const id = useId();
  return (
    <div class={disabled ? 'setting disabled' : 'setting'}>
      <label class="setting-main">
        <span class="setting-label">{label}</span>
        <input
          type="checkbox"
          role="switch"
          class="switch"
          checked={checked}
          disabled={disabled}
          aria-describedby={description ? id : undefined}
          onChange={(e) => {
            onChange(e.currentTarget.checked);
          }}
        />
      </label>
      {description && (
        <p id={id} class="setting-desc">
          {description}
        </p>
      )}
      {children}
    </div>
  );
}

interface ChoiceProps<T extends number> {
  label: string;
  value: T;
  choices: readonly T[];
  format: (value: T) => string;
  onChange: (value: T) => void;
}

/** A setting with a short list of choices, shown as a compact menu at the end of its row. */
export function Choice<T extends number>({
  label,
  value,
  choices,
  format,
  onChange,
}: ChoiceProps<T>) {
  return (
    <div class="setting">
      <label class="setting-main">
        <span class="setting-label">{label}</span>
        <select
          value={String(value)}
          onChange={(e) => {
            const picked = choices.find((c) => String(c) === e.currentTarget.value);
            if (picked !== undefined) onChange(picked);
          }}
        >
          {choices.map((c) => (
            <option key={c} value={String(c)}>
              {format(c)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

interface NavRowProps {
  icon: LucideIcon;
  label: string;
  summary?: string;
  onClick: () => void;
  page?: string;
}

/** A row that opens a settings page or another screen. */
export function NavRow({ icon: Icon, label, summary, onClick, page }: NavRowProps) {
  const id = useId();
  return (
    <button
      type="button"
      class="setting nav-row"
      data-page={page}
      aria-label={label}
      aria-describedby={summary ? id : undefined}
      onClick={onClick}
    >
      <span class="nav-icon" aria-hidden="true">
        <Icon size={15} />
      </span>
      <span class="setting-text">
        <span class="setting-label">{label}</span>
        {summary && (
          <span id={id} class="setting-desc">
            {summary}
          </span>
        )}
      </span>
      <ChevronRight size={16} class="chevron" aria-hidden="true" />
    </button>
  );
}

/** A key combination as separate key caps: "Ctrl+Shift+L" or "⇧⌘L"; " / " between choices. */
export function Keys({ shortcut }: { shortcut: string }) {
  return (
    <span class="keys">
      {shortcut.split(' / ').map((combo, i) => (
        <Fragment key={combo}>
          {i > 0 && <span class="keys-or">or</span>}
          {splitShortcut(combo).map((key) => (
            <kbd key={key}>{key}</kbd>
          ))}
        </Fragment>
      ))}
    </span>
  );
}

const MAC_NAMES: Record<string, string> = {
  Command: '⌘',
  MacCtrl: '⌃',
  Ctrl: '⌃',
  Alt: '⌥',
  Option: '⌥',
  Shift: '⇧',
};

/**
 * Chrome reports shortcuts as "Ctrl+Shift+L", or on macOS as symbols run together ("⇧⌘L");
 * Firefox as "Ctrl+Shift+L" or "Command+Shift+L". Show one cap per key, with the Mac symbols on
 * a Mac.
 */
export function splitShortcut(shortcut: string, mac = isMac()): string[] {
  if (!shortcut) return [];
  if (shortcut.includes('+')) {
    return shortcut
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => (mac ? (MAC_NAMES[part] ?? part) : part === 'MacCtrl' ? 'Ctrl' : part));
  }
  const keys: string[] = [];
  let rest = shortcut;
  while (rest && '⌃⌥⇧⌘'.includes(rest.charAt(0))) {
    keys.push(rest.charAt(0));
    rest = rest.slice(1);
  }
  if (rest) keys.push(rest);
  return keys;
}
