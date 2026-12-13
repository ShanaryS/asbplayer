import { describe, expect, it, vi } from 'vitest';
import type { AsbplayerSettings } from '@project/common/settings';
import { defaultSettings } from '@project/common/settings';
import { SettingsLoader } from '@project/client/src/services/settings-loader';

/** Storage whose reads and writes finish when the test says so. */
class ControlledStorage {
    stored: AsbplayerSettings = defaultSettings;
    readonly reads: { finish: () => void }[] = [];
    readonly writes: { finish: () => void }[] = [];

    getAll() {
        return new Promise<AsbplayerSettings>((resolve) => {
            // A read sees storage as it is when the read happens, which may be before later writes land
            const snapshot = this.stored;
            this.reads.push({ finish: () => resolve(snapshot) });
        });
    }

    set(settings: Partial<AsbplayerSettings>) {
        return new Promise<void>((resolve) => {
            this.writes.push({
                finish: () => {
                    this.stored = { ...this.stored, ...settings };
                    resolve();
                },
            });
        });
    }
}

const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('SettingsLoader', () => {
    it('shows what it loads while nothing is being saved', async () => {
        const storage = new ControlledStorage();
        const onLoaded = vi.fn();
        const loader = new SettingsLoader(storage, onLoaded);

        loader.load();
        storage.reads[0].finish();
        await flush();
        expect(onLoaded).toHaveBeenCalledWith(defaultSettings);
    });

    it('waits for pending saves before loading', async () => {
        const storage = new ControlledStorage();
        const onLoaded = vi.fn();
        const loader = new SettingsLoader(storage, onLoaded);

        const saved = loader.save({ seekDuration: 7 });
        // Storage reporting the save back before it finishes
        loader.load();
        expect(storage.reads).toHaveLength(0);

        storage.writes[0].finish();
        await saved;
        expect(storage.reads).toHaveLength(1);
        storage.reads[0].finish();
        await flush();
        expect(onLoaded).toHaveBeenCalledTimes(1);
        expect(onLoaded.mock.calls[0][0].seekDuration).toBe(7);
    });

    it('loads again when a save starts while it reads, keeping the earlier value from being shown', async () => {
        const storage = new ControlledStorage();
        const onLoaded = vi.fn();
        const loader = new SettingsLoader(storage, onLoaded);

        loader.load();
        const saved = loader.save({ seekDuration: 7 });
        storage.reads[0].finish();
        await flush();
        expect(onLoaded).not.toHaveBeenCalled();

        storage.writes[0].finish();
        await saved;
        storage.reads[1].finish();
        await flush();
        expect(onLoaded).toHaveBeenCalledTimes(1);
        expect(onLoaded.mock.calls[0][0].seekDuration).toBe(7);
    });

    it('loads again when a save starts and finishes while it reads', async () => {
        const storage = new ControlledStorage();
        const onLoaded = vi.fn();
        const loader = new SettingsLoader(storage, onLoaded);

        loader.load();
        const saved = loader.save({ seekDuration: 7 });
        storage.writes[0].finish();
        await saved;
        storage.reads[0].finish();
        await flush();
        expect(onLoaded).not.toHaveBeenCalled();

        storage.reads[1].finish();
        await flush();
        expect(onLoaded.mock.calls[0][0].seekDuration).toBe(7);
    });
});
