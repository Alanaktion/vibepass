import { FolderOpen, Trash2 } from 'lucide-preact';
import type { Settings } from '../../storage/settings';
import { usePopup } from '../context';
import type { SaveSettings } from './SettingsView';
import { NavRow, SettingsGroup, Toggle } from './SettingsControls';
import { ScopeSettings } from './ScopeSettings';

interface Props {
  settings: Settings;
  save: SaveSettings;
  onOpen: (view: 'folders' | 'trash') => void;
}

/** Editing, organizing, and how items look. */
export function VaultSettings({ settings, save, onOpen }: Props) {
  const ctx = usePopup();

  function setEditing(on: boolean) {
    if (!on) {
      save({ allowEdits: false });
      return;
    }
    void ctx
      .confirm(
        'Editing is new in Vibepass. It is tested against Bitwarden’s own code, but keep a backup of your vault (export it from the web vault) until you trust it.',
        'Turn on editing',
      )
      .then((ok) => {
        if (ok) save({ allowEdits: true });
      });
  }

  return (
    <div class="settings-page">
      <ScopeSettings />

      <SettingsGroup title="Editing">
        <Toggle
          label="Let Vibepass edit my vault (new)"
          description="Add and edit items, save logins from web pages, and organize folders and the trash."
          checked={settings.allowEdits}
          onChange={setEditing}
        />
        {settings.allowEdits && (
          <>
            <NavRow
              icon={FolderOpen}
              label="Folders"
              onClick={() => {
                onOpen('folders');
              }}
            />
            <NavRow
              icon={Trash2}
              label="Trash"
              onClick={() => {
                onOpen('trash');
              }}
            />
          </>
        )}
      </SettingsGroup>

      <SettingsGroup title="Appearance">
        <Toggle
          label="Show website icons"
          description="Loaded from your server’s icon service, which then sees which sites you have."
          checked={settings.useServerIcons}
          onChange={(on) => {
            save({ useServerIcons: on });
          }}
        />
      </SettingsGroup>
    </div>
  );
}
