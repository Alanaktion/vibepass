import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

interface Props {
  /** The menu's accessible name. */
  label: string;
  /** Renders the button that opens the menu, given the ARIA and click props it needs. */
  trigger: (props: {
    'aria-haspopup': 'menu';
    'aria-expanded': boolean;
    onClick: () => void;
  }) => ComponentChildren;
  /** The menu's items. Picking one (any `menuitem*` role) closes the menu. */
  children: ComponentChildren;
  /** Which edge of the trigger the menu lines up with. */
  align?: 'start' | 'end';
}

/**
 * A button with a drop-down menu. Keyboard: Enter or Space opens it on the checked item (or the
 * first), Up and Down move, Enter picks, Escape closes it and returns focus, Tab closes it.
 */
export function Menu({ label, trigger, children, align = 'end' }: Props) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    (
      menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
      menu?.querySelector<HTMLButtonElement>('button')
    )?.focus();
    const onPointer = (e: PointerEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  function close() {
    setOpen(false);
    anchorRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }

  function onKeyDown(e: KeyboardEvent) {
    const items = Array.from(menuRef.current?.querySelectorAll('button') ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }

  return (
    <div class="menu-anchor" ref={anchorRef}>
      {trigger({
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        onClick: () => {
          setOpen((o) => !o);
        },
      })}
      {open && (
        <div
          class={align === 'start' ? 'menu start' : 'menu'}
          role="menu"
          aria-label={label}
          ref={menuRef}
          onKeyDown={onKeyDown}
          onClick={(e) => {
            if ((e.target as Element).closest('[role^="menuitem"]')) close();
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}
