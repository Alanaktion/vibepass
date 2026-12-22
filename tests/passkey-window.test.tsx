import { act, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { PasskeyVerification } from '../src/popup/PasskeyVerification';

function open() {
  let receive: (message: unknown) => void = () => undefined;
  const postMessage = vi.fn();
  browser.runtime.connect = vi.fn(() => ({
    onMessage: { addListener: (listener: typeof receive) => (receive = listener) },
    onDisconnect: { addListener: vi.fn() },
    postMessage,
    disconnect: vi.fn(),
  })) as unknown as typeof browser.runtime.connect;
  const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);
  render(<PasskeyVerification id="request" />);
  const send = (message: unknown) =>
    act(() => {
      receive(message);
    });
  return { send, postMessage, close };
}

const password = () => screen.getByLabelText<HTMLInputElement>('Master password');
const verify = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Verify/ });

describe('passkey confirmation window', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names the site, and keeps the scheme when it is not https', async () => {
    const { send } = open();
    await send({ origin: 'https://github.com' });
    expect(screen.getByText('github.com')).toBeTruthy();
    await send({ origin: 'http://localhost:8091' });
    expect(screen.getByText('http://localhost:8091')).toBeTruthy();
  });

  it('sends one answer at a time, clears the field, and lets a wrong password be retried', async () => {
    const { send, postMessage } = open();
    await send({ origin: 'https://github.com' });
    fireEvent.input(password(), { target: { value: 'wrong' } });
    const form = password().form;
    if (!form) throw new Error('No form');
    await act(() => void fireEvent.submit(form));
    await act(() => void fireEvent.submit(form));
    expect(postMessage.mock.calls).toEqual([['wrong']]);
    expect(password().value).toBe('');
    expect(verify().disabled).toBe(true);

    await send({ error: 'Verification failed. Try again.' });
    expect(screen.getByRole('alert').textContent).toContain('Verification failed');
    expect(verify().disabled).toBe(false);
    expect(document.activeElement).toBe(password());
  });

  it('closes on Escape', async () => {
    const { send, close } = open();
    await send({ origin: 'https://github.com' });
    fireEvent.keyDown(password(), { key: 'Escape' });
    expect(close).toHaveBeenCalled();
  });
});
