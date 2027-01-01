/**
 * Clickjacking guard for the inline menu, save banner, and passkey prompt. Their hosts sit in the
 * page's document, so a page could make one invisible, cover it, or slide it under the pointer,
 * and turn a real click on something else into a pick. A pick counts only when the host kept the
 * style Vibepass gave it and the user could see it, in place, for a moment first.
 */

/** Long enough that a click aimed at something else doesn't land on a prompt that just showed. */
export const SETTLE_MS = 500;

interface VisibilityEntry extends IntersectionObserverEntry {
  isVisible?: boolean;
}

/** The host's inline style. `all` first: a page rule can't set a property left out below it. */
export function hostStyle(rules: string[]): string {
  return ['all: initial', ...rules].map((rule) => `${rule} !important`).join('; ');
}

/** For the prompts' shadow styles: the page can style a host's own pseudo-elements otherwise. */
export const GUARD_STYLE = ':host::before, :host::after { content: none !important; }';

export class PromptGuard {
  private readonly mutations: MutationObserver;
  private readonly visibility: IntersectionObserver | null = null;
  private readonly topLayer: boolean;
  /** Where Vibepass put the host: the document element, or the modal dialog it is for. */
  private readonly parent: HTMLElement | null;
  private expected: string;
  private tampered = false;
  /** Null until the browser first says; then what it said last. */
  private visible: boolean | null = null;
  private since = performance.now();

  /** Watch a host that is in the document and, where supported, open as a popover. */
  constructor(private readonly host: HTMLElement) {
    this.expected = this.style();
    this.topLayer = this.inTopLayer();
    this.parent = host.parentElement;
    this.mutations = new MutationObserver(() => {
      if (!this.intact()) this.tampered = true;
    });
    this.mutations.observe(host, { attributes: true, attributeFilter: ['style', 'popover'] });
    this.mutations.observe(host.parentNode ?? document.documentElement, { childList: true });
    if (typeof IntersectionObserver === 'undefined') {
      this.visible = true;
      return;
    }
    // v2 (Chrome) also sees opacity and anything drawn on top. shortcut: Firefox has no v2, so
    // a cover that lets clicks through goes unnoticed there, until it ships isVisible.
    this.visibility = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1] as VisibilityEntry | undefined;
        if (!entry) return;
        const visible = entry.isVisible ?? entry.isIntersecting;
        if (visible && this.visible === false) this.since = performance.now();
        this.visible = visible;
      },
      { trackVisibility: true, delay: 100 } as IntersectionObserverInit,
    );
    this.visibility.observe(host);
  }

  /** Vibepass itself moved the host: keep the new style, and let it settle again. */
  moved(): void {
    const style = this.style();
    if (style === this.expected) return;
    this.expected = style;
    this.since = performance.now();
  }

  /** Whether a trusted click or key press now may count as the user's choice. */
  accepts(): boolean {
    return (
      !this.tampered &&
      this.intact() &&
      this.visible === true &&
      performance.now() - this.since >= SETTLE_MS
    );
  }

  stop(): void {
    this.mutations.disconnect();
    this.visibility?.disconnect();
  }

  private intact(): boolean {
    // Page zoom multiplies through every ancestor, so it can shrink the host to a speck.
    const zoom = (this.host as { currentCSSZoom?: number }).currentCSSZoom ?? 1;
    return (
      this.host.isConnected &&
      this.host.parentElement === this.parent &&
      this.style() === this.expected &&
      this.inTopLayer() === this.topLayer &&
      zoom >= 0.5
    );
  }

  /** Without custom properties: extensions such as Dark Reader add theirs, and they do nothing. */
  private style(): string {
    return this.host.style.cssText.replace(/--[\w-]+:[^;]*;\s*/g, '').trim();
  }

  private inTopLayer(): boolean {
    try {
      return this.host.matches(':popover-open');
    } catch {
      return false; // No popover support.
    }
  }
}
