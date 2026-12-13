import type { GlobalStateProvider } from '@project/common/global-state';
import { genericPageConfigForHost, setGenericPageConfigForHost } from '@project/common/global-state/generic-pages';
import type { AsbplayerSettings, PageSettings, SettingsProvider } from '@project/common/settings';
import type { VideoAppearance } from '@project/common/video-appearance';
import { storableVideoAppearance } from '@project/common/video-appearance';
import type { VideoAppearanceStore } from '@project/common/video-appearance/video-appearance-controller';
import { asbError } from '@project/common/util/log';

/** Where a page's video appearance is configured: its built-in integration, or its host under All Other Sites. */
export type VideoAppearanceSource = { readonly pageKey: keyof PageSettings } | { readonly host: string };

interface PageVideoAppearanceStoreOptions {
    readonly globalState: GlobalStateProvider;
    readonly settings: SettingsProvider;
    /** Called after the appearance is saved to settings, so that open pages, this one included, reload them. */
    readonly onSettingsSaved: () => void;
}

type StoredListener = (stored: Partial<VideoAppearance> | undefined) => void;

/** The video appearance configured for a page, which every video of the page follows. */
export class PageVideoAppearanceStore implements VideoAppearanceStore {
    private readonly _source: VideoAppearanceSource;
    private readonly _options: PageVideoAppearanceStoreOptions;
    private _onStored?: StoredListener;

    constructor(source: VideoAppearanceSource, options: PageVideoAppearanceStoreOptions) {
        this._source = source;
        this._options = options;
    }

    async load() {
        const { globalState, settings } = this._options;
        if ('host' in this._source) return (await genericPageConfigForHost(globalState, this._source.host)).appearance;
        return (await settings.getSingle('streamingPages'))[this._source.pageKey].appearance;
    }

    async save(appearance: VideoAppearance) {
        const { globalState, settings, onSettingsSaved } = this._options;

        if ('host' in this._source) {
            const { host } = this._source;
            const config = await genericPageConfigForHost(globalState, host);
            // Global state updates reach every page of the host, this one included
            await setGenericPageConfigForHost(globalState, host, {
                ...config,
                appearance: storableVideoAppearance(appearance),
            });
            return;
        }

        const { pageKey } = this._source;
        const streamingPages = await settings.getSingle('streamingPages');
        await settings.set({
            streamingPages: {
                ...streamingPages,
                [pageKey]: { ...streamingPages[pageKey], appearance: storableVideoAppearance(appearance) },
            },
        });
        onSettingsSaved();
    }

    /**
     * Reports the configured appearance as it loads and as any page changes it, until the returned function is called.
     * A built-in page's appearance is reported from the settings passed to settingsChanged.
     */
    observe(onStored: StoredListener) {
        this._onStored = onStored;
        const stopObserving = () => {
            if (this._onStored === onStored) this._onStored = undefined;
        };

        if (!('host' in this._source)) return stopObserving;

        // All Other Sites configs live in global state, which settings updates do not cover
        const { globalState } = this._options;
        const { host } = this._source;
        let updatedBeforeLoad = false;
        const unsubscribe = globalState.onUpdated((state) => {
            if (!state.genericSubtitleParser) return;
            updatedBeforeLoad = true;
            onStored(state.genericSubtitleParser.pages[host]?.appearance);
        });
        genericPageConfigForHost(globalState, host)
            .then((config) => {
                if (this._onStored === onStored && !updatedBeforeLoad) onStored(config.appearance);
            })
            .catch((error) => asbError('video/appearance', 'Failed to load the video appearance:', error));
        return () => {
            unsubscribe();
            stopObserving();
        };
    }

    settingsChanged(settings: Pick<AsbplayerSettings, 'streamingPages'>) {
        if ('pageKey' in this._source) this._onStored?.(settings.streamingPages[this._source.pageKey]?.appearance);
    }
}
