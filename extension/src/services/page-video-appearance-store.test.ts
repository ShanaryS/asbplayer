import { describe, expect, it, vi } from 'vitest';
import type { GenericPageConfig } from '@project/common/global-state';
import { InMemoryGlobalStateProvider } from '@project/common/global-state/global-state-test-utils';
import { SettingsProvider } from '@project/common/settings';
import { MockSettingsStorage } from '@project/common/settings/mock-settings-storage';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import { PageVideoAppearanceStore } from '@project/extension/src/services/page-video-appearance-store';
import type { VideoAppearanceSource } from '@project/extension/src/services/page-video-appearance-store';

const brighter = { ...defaultVideoAppearance, brightness: 150 };
const zoomed = { ...defaultVideoAppearance, zoom: 200 };

const genericPages = (pages: Record<string, GenericPageConfig>) => ({ genericSubtitleParser: { pages } });

const setUp = (source: VideoAppearanceSource, pages: Record<string, GenericPageConfig> = {}) => {
    const globalState = new InMemoryGlobalStateProvider(genericPages(pages));
    const settings = new SettingsProvider(new MockSettingsStorage());
    const onSettingsSaved = vi.fn();
    const store = new PageVideoAppearanceStore(source, { globalState, settings, onSettingsSaved });
    return { globalState, settings, onSettingsSaved, store };
};

describe('PageVideoAppearanceStore', () => {
    it('reports the All Other Sites config of its host while observed', async () => {
        const { globalState, store } = setUp(
            { host: 'example.com' },
            { 'example.com': { parse: 'off', appearance: brighter } }
        );
        const onStored = vi.fn();

        const stopObserving = store.observe(onStored);
        await expect.poll(() => onStored.mock.calls).toEqual([[brighter]]);

        await globalState.set(genericPages({ 'example.com': { parse: 'base', appearance: zoomed } }));
        expect(onStored).toHaveBeenLastCalledWith(zoomed);
        await globalState.set(genericPages({ 'other.com': { parse: 'base', appearance: brighter } }));
        expect(onStored).toHaveBeenLastCalledWith(undefined);

        stopObserving();
        await globalState.set(genericPages({ 'example.com': { parse: 'base', appearance: brighter } }));
        expect(onStored).toHaveBeenCalledTimes(3);
    });

    it('reports the appearance of its built-in page from the settings it is given while observed', async () => {
        const { settings, store } = setUp({ pageKey: 'netflix' });
        const streamingPages = await settings.getSingle('streamingPages');
        const withNetflixAppearance = (appearance = brighter) => ({
            streamingPages: { ...streamingPages, netflix: { ...streamingPages.netflix, appearance } },
        });
        const onStored = vi.fn();

        store.settingsChanged(withNetflixAppearance());
        const stopObserving = store.observe(onStored);
        expect(onStored).not.toHaveBeenCalled();

        store.settingsChanged(withNetflixAppearance());
        expect(onStored).toHaveBeenLastCalledWith(brighter);

        stopObserving();
        store.settingsChanged(withNetflixAppearance(zoomed));
        expect(onStored).toHaveBeenCalledTimes(1);
    });

    it('saves to its built-in page settings and announces the change', async () => {
        const { settings, onSettingsSaved, store } = setUp({ pageKey: 'netflix' });
        const { overrides } = (await settings.getSingle('streamingPages')).netflix;

        await store.save(zoomed);
        expect((await settings.getSingle('streamingPages')).netflix).toEqual({ overrides, appearance: zoomed });
        expect(await store.load()).toEqual(zoomed);
        expect(onSettingsSaved).toHaveBeenCalledTimes(1);

        // Pages drawn unchanged store nothing
        await store.save(defaultVideoAppearance);
        expect((await settings.getSingle('streamingPages')).netflix).toEqual({ overrides, appearance: undefined });
        expect(await store.load()).toBeUndefined();
    });

    it('saves to the All Other Sites config of its host, which every page of the host follows', async () => {
        const { globalState, onSettingsSaved, store } = setUp(
            { host: 'example.com' },
            { 'example.com': { parse: 'base' } }
        );

        await store.save(zoomed);
        expect(globalState.state.genericSubtitleParser.pages['example.com']).toEqual({
            parse: 'base',
            appearance: zoomed,
        });
        expect(await store.load()).toEqual(zoomed);
        expect(onSettingsSaved).not.toHaveBeenCalled();
    });
});
