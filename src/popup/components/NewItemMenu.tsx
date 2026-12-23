import { CreditCard, KeyRound, Plus, SquareTerminal, StickyNote, UserRound } from 'lucide-preact';
import type { LucideIcon } from 'lucide-preact';
import type { NewItemType } from '../../vault/draft';
import { CipherType } from '../../vault/types';
import { IconButton } from './IconButton';
import { Menu } from './Menu';

const CHOICES: { type: NewItemType; label: string; icon: LucideIcon }[] = [
  { type: CipherType.Login, label: 'Login', icon: KeyRound },
  { type: CipherType.SecureNote, label: 'Secure note', icon: StickyNote },
  { type: CipherType.Card, label: 'Card', icon: CreditCard },
  { type: CipherType.Identity, label: 'Identity', icon: UserRound },
  { type: CipherType.SshKey, label: 'SSH key', icon: SquareTerminal },
];

/** The "New item" button and its menu. */
export function NewItemMenu({ onNew }: { onNew: (type: NewItemType) => void }) {
  return (
    <Menu
      label="New item"
      trigger={(props) => <IconButton icon={Plus} label="New item" {...props} />}
    >
      {CHOICES.map(({ type, label, icon: Icon }) => (
        <button
          key={type}
          type="button"
          role="menuitem"
          class="ghost"
          onClick={() => {
            onNew(type);
          }}
        >
          <Icon size={14} aria-hidden="true" />
          {label}
        </button>
      ))}
    </Menu>
  );
}
