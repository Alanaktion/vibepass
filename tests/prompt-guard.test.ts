import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InlineMenu } from '../src/content/menu';
import { hostStyle, PromptGuard, SETTLE_MS } from '../src/content/prompt-guard';

/** Stands in for the browser's visibility report: call `see` with what it would say. */
let see: (isVisible: boolean) => void;
let now = 0;

function mount() {
  const host = document.createElement('div');
  host.setAttribute('style', hostStyle(['position: fixed', 'top: 10px']));
  document.documentElement.append(host);
  return { host, guard: new PromptGuard(host) };
}
const settle = () => (now += SETTLE_MS);
const mutations = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('prompt guard', () => {
  beforeEach(() => {
    now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: unknown[]) => void) {
          see = (isVisible) => {
            callback([{ isVisible, isIntersecting: true }]);
          };
        }
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    document.documentElement.querySelectorAll(':scope > div').forEach((el) => {
      el.remove();
    });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts only after the host was visible in place for a moment', () => {
    const { guard } = mount();
    settle();
    expect(guard.accepts()).toBe(false); // The browser hasn't said it's visible.
    see(true);
    expect(guard.accepts()).toBe(true);
    see(false);
    expect(guard.accepts()).toBe(false);
    see(true);
    expect(guard.accepts()).toBe(false); // Uncovered just now.
    settle();
    expect(guard.accepts()).toBe(true);
  });

  it('settles again after Vibepass moves the host', () => {
    const { host, guard } = mount();
    see(true);
    settle();
    host.style.setProperty('top', '50px', 'important');
    guard.moved();
    expect(guard.accepts()).toBe(false);
    settle();
    expect(guard.accepts()).toBe(true);
  });

  it('never accepts again once the page changed the style, even if it is put back', async () => {
    const { host, guard } = mount();
    see(true);
    const style = host.getAttribute('style') ?? '';
    host.style.setProperty('opacity', '0', 'important');
    await mutations();
    host.setAttribute('style', style);
    await mutations();
    settle();
    expect(guard.accepts()).toBe(false);
  });

  it('ignores custom properties, which other extensions add', async () => {
    const { host, guard } = mount();
    see(true);
    host.style.setProperty('--darkreader-inline-bgcolor', '#111');
    await mutations();
    settle();
    expect(guard.accepts()).toBe(true);
  });

  it('refuses a host the page moved into another element', () => {
    const { host, guard } = mount();
    see(true);
    settle();
    document.body.append(host);
    expect(guard.accepts()).toBe(false);
    host.remove();
  });

  it('guards menu picks, and still keeps Enter from submitting the form', () => {
    const onPick = vi.fn();
    const menu = new InlineMenu({ onPick });
    const anchor = document.createElement('input');
    document.body.append(anchor);
    menu.open(anchor, [{ kind: 'generate' }]);
    see(true);
    menu.move(1);
    expect(menu.pickActive()).toBe(true);
    expect(onPick).not.toHaveBeenCalled();
    settle();
    expect(menu.pickActive()).toBe(true);
    expect(onPick).toHaveBeenCalledOnce();
    menu.close();
    anchor.remove();
  });
});
