import browser from './browser';

/**
 * Temporary breadcrumbs for biometric setup and unlock, kept in `storage.session` (memory only)
 * so the biometric window can show what the worker did, even when the worker restarted. Events
 * are short static labels; never pass secrets, keys, or vault data.
 */
export type TraceSource = 'worker' | 'window';

const MAX = 60;
const keyOf = (source: TraceSource) => `biometricTrace:${source}`;
let chain = Promise.resolve();

function stamp(): string {
  return new Date().toISOString().slice(11, 23);
}

export function trace(source: TraceSource, event: string): void {
  const line = `${stamp()} ${source} ${event}`;
  chain = chain
    .then(async () => {
      const key = keyOf(source);
      const list = ((await browser.storage.session.get(key))[key] as string[] | undefined) ?? [];
      list.push(line);
      await browser.storage.session.set({ [key]: list.slice(-MAX) });
    })
    .catch(() => undefined);
}

/** Both sources, in time order. */
export async function readTrace(): Promise<string[]> {
  await chain;
  const lists = await Promise.all(
    (['worker', 'window'] as const).map(async (source) => {
      const key = keyOf(source);
      return ((await browser.storage.session.get(key))[key] as string[] | undefined) ?? [];
    }),
  ).catch(() => [[], []]);
  return lists.flat().sort();
}

export function clearTrace(source: TraceSource): void {
  chain = chain.then(() => browser.storage.session.remove(keyOf(source))).catch(() => undefined);
}
