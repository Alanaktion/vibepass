import { describe, expect, it } from 'vitest';
import browser from 'webextension-polyfill';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/storage/settings';
import { splitShortcut } from '../src/popup/components/SettingsControls';

describe('settings', () => {
  it('starts with fill on page load off and every suggestion kind on', async () => {
    await browser.storage.local.remove('settings');
    const settings = await loadSettings();
    expect(settings.autofillOnPageLoad).toBe(false);
    expect(settings).toMatchObject({
      inlineMenu: true,
      inlineMenuLogins: true,
      inlineMenuCards: true,
      inlineMenuIdentities: true,
    });
  });

  it('keeps identities off for someone who turned off the old cards-and-identities box', async () => {
    await browser.storage.local.remove('settings');
    const { inlineMenuIdentities, ...rest } = DEFAULT_SETTINGS;
    // An old copy had no identities key at all.
    await browser.storage.local.set({ settings: { ...rest, inlineMenuCards: false } });
    expect(inlineMenuIdentities).toBe(true);
    expect(await loadSettings()).toMatchObject({
      inlineMenuCards: false,
      inlineMenuIdentities: false,
    });
    // Once saved with the new key, the user's own choice wins.
    await saveSettings({ inlineMenuIdentities: true });
    expect(await loadSettings()).toMatchObject({
      inlineMenuCards: false,
      inlineMenuIdentities: true,
    });
  });
});

describe('shortcut display', () => {
  it('splits Chrome and Firefox shortcuts into keys', () => {
    expect(splitShortcut('Ctrl+Shift+L', false)).toEqual(['Ctrl', 'Shift', 'L']);
    expect(splitShortcut('MacCtrl+Shift+L', false)).toEqual(['Ctrl', 'Shift', 'L']);
    expect(splitShortcut('Command+Shift+Space', true)).toEqual(['⌘', '⇧', 'Space']);
    expect(splitShortcut('⇧⌘L', true)).toEqual(['⇧', '⌘', 'L']);
    expect(splitShortcut('⌥⇧Space', true)).toEqual(['⌥', '⇧', 'Space']);
    expect(splitShortcut('', true)).toEqual([]);
  });
});
