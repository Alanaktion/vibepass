import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Check,
  ChevronDown,
  CreditCard,
  KeyRound,
  LayoutGrid,
  SquareTerminal,
  StickyNote,
  UserRound,
} from 'lucide-preact';
import type { LucideIcon } from 'lucide-preact';
import type { ListView } from '../../storage/list-view';
import { CipherType, type ListSortKey } from '../../vault/types';
import { IconButton } from './IconButton';
import { Menu } from './Menu';

/** The item categories, with "All items" first. */
export const CATEGORIES: { type: CipherType | null; label: string; icon: LucideIcon }[] = [
  { type: null, label: 'All items', icon: LayoutGrid },
  { type: CipherType.Login, label: 'Logins', icon: KeyRound },
  { type: CipherType.SecureNote, label: 'Secure notes', icon: StickyNote },
  { type: CipherType.Card, label: 'Cards', icon: CreditCard },
  { type: CipherType.Identity, label: 'Identities', icon: UserRound },
  { type: CipherType.SshKey, label: 'SSH keys', icon: SquareTerminal },
];

const SORTS: { by: ListSortKey; label: string }[] = [
  { by: 'title', label: 'Title' },
  { by: 'created', label: 'Date created' },
  { by: 'modified', label: 'Date modified' },
];

/** The order names for each direction, by sort key: [ascending, descending]. */
const DIRECTIONS: Record<ListSortKey, [string, string]> = {
  title: ['A to Z', 'Z to A'],
  created: ['Oldest first', 'Newest first'],
  modified: ['Oldest first', 'Newest first'],
};

/** "Logins" for a type filter, or "items" with none, to fit in "All …" and "No … match". */
export function categoryNoun(type: CipherType | null): string {
  if (type === null) return 'items';
  const label = CATEGORIES.find((c) => c.type === type)?.label ?? 'items';
  return type === CipherType.SshKey ? label : label.toLowerCase();
}

/** The category filter and sort menu above the vault list. */
export function ListControls({
  view,
  onChange,
  sortOnly = false,
}: {
  view: ListView;
  onChange: (view: ListView) => void;
  /** Only the sort menu, for the full view, whose sidebar picks the category. */
  sortOnly?: boolean;
}) {
  const category = CATEGORIES.find((c) => c.type === view.type) ?? CATEGORIES[0];
  const CategoryIcon = category?.icon ?? LayoutGrid;

  if (sortOnly) return <SortMenu view={view} onChange={onChange} />;

  return (
    <div class="row list-controls">
      <Menu
        label="Show"
        align="start"
        trigger={(props) => (
          <button
            type="button"
            class="ghost category"
            aria-label={`Show: ${category?.label ?? 'All items'}`}
            {...props}
          >
            <CategoryIcon size={14} aria-hidden="true" />
            <span>{category?.label}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
      >
        {CATEGORIES.map(({ type, label, icon: Icon }) => (
          <button
            key={label}
            type="button"
            role="menuitemradio"
            aria-checked={type === view.type}
            class="ghost"
            onClick={() => {
              onChange({ ...view, type });
            }}
          >
            <Icon size={14} aria-hidden="true" />
            <span class="grow">{label}</span>
            {type === view.type && <Check class="check" size={14} aria-hidden="true" />}
          </button>
        ))}
      </Menu>
      <span class="grow" />
      <SortMenu view={view} onChange={onChange} />
    </div>
  );
}

/** The sort menu: what the list is sorted by, and which way. */
function SortMenu({ view, onChange }: { view: ListView; onChange: (view: ListView) => void }) {
  const { by, descending } = view.sort;
  const sortLabel = `Sort: ${SORTS.find((s) => s.by === by)?.label ?? 'Title'}, ${
    DIRECTIONS[by][descending ? 1 : 0]
  }`;
  return (
    <Menu
      label="Sort by"
      trigger={(props) => (
        <IconButton
          icon={descending ? ArrowDownWideNarrow : ArrowUpNarrowWide}
          label={sortLabel}
          {...props}
        />
      )}
    >
      {
        <>
          {SORTS.map((sort) => (
            <button
              key={sort.by}
              type="button"
              role="menuitemradio"
              aria-checked={sort.by === by}
              class="ghost"
              onClick={() => {
                if (sort.by === by) return;
                // Dates read best newest first; titles A to Z.
                onChange({ ...view, sort: { by: sort.by, descending: sort.by !== 'title' } });
              }}
            >
              <span class="grow">{sort.label}</span>
              {sort.by === by && <Check class="check" size={14} aria-hidden="true" />}
            </button>
          ))}
          <hr role="separator" />
          {DIRECTIONS[by].map((label, index) => {
            const checked = descending === (index === 1);
            return (
              <button
                key={label}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                class="ghost"
                onClick={() => {
                  onChange({ ...view, sort: { by, descending: index === 1 } });
                }}
              >
                <span class="grow">{label}</span>
                {checked && <Check class="check" size={14} aria-hidden="true" />}
              </button>
            );
          })}
        </>
      }
    </Menu>
  );
}
