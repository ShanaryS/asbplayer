import type { AsbplayerSettings, SettingsProvider } from '@project/common/settings';
import { asbError } from '@project/common/util/log';

/**
 * Loads settings for a page that shows its changes before saving them. Storage reports saves back as updates, and a
 * load that reads storage before a change is saved brings back the earlier value. Loads therefore wait for pending
 * saves, and a load overtaken by a save is repeated, so that the last load always follows the last save.
 */
export class SettingsLoader {
    private readonly _settingsProvider: Pick<SettingsProvider, 'getAll' | 'set'>;
    private readonly _onLoaded: (settings: AsbplayerSettings) => void;
    private _pendingSaves = 0;
    private _startedSaves = 0;
    private _loadAfterSaves = false;

    constructor(
        settingsProvider: Pick<SettingsProvider, 'getAll' | 'set'>,
        onLoaded: (settings: AsbplayerSettings) => void
    ) {
        this._settingsProvider = settingsProvider;
        this._onLoaded = onLoaded;
    }

    load() {
        if (this._pendingSaves) {
            this._loadAfterSaves = true;
            return;
        }

        const startedSaves = this._startedSaves;
        void this._settingsProvider
            .getAll()
            .then((settings) => {
                if (this._startedSaves === startedSaves) {
                    this._onLoaded(settings);
                } else {
                    this.load();
                }
            })
            .catch((error) => asbError('app/settings', 'Failed to load settings:', error));
    }

    /** Saves a change that the page already shows. */
    async save(settings: Partial<AsbplayerSettings>) {
        ++this._pendingSaves;
        ++this._startedSaves;

        try {
            await this._settingsProvider.set(settings);
        } finally {
            --this._pendingSaves;

            if (!this._pendingSaves && this._loadAfterSaves) {
                this._loadAfterSaves = false;
                this.load();
            }
        }
    }
}
