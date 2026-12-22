import type { ComponentChildren } from 'preact';

/** The top of Vibepass's own small windows: the icon, so it's clear who is asking, and why. */
export function WindowHeader({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <div class="window-header">
      <img src="/icons/icon-128.png" alt="" width={40} height={40} />
      <div class="text">
        <h1>{title}</h1>
        <p class="muted">{children}</p>
      </div>
    </div>
  );
}
