import { afterEach, describe, expect, it, vi } from 'vitest';
import { DefaultKeyBinder } from '@project/common/key-binder';
import { defaultSettings } from '@project/common/settings';

const keyCodes = { v: 86, '=': 187 } as const;

const dispatchKey = (type: 'keydown' | 'keyup', key: keyof typeof keyCodes) =>
    document.dispatchEvent(new KeyboardEvent(type, { key, keyCode: keyCodes[key], bubbles: true }));

const press = (key: keyof typeof keyCodes) => {
    dispatchKey('keydown', key);
    dispatchKey('keyup', key);
};

describe('DefaultKeyBinder', () => {
    const unbinds: (() => void)[] = [];

    afterEach(() => {
        for (const unbind of unbinds.splice(0)) unbind();
    });

    it('keeps counting a held key when shortcuts are bound again while it is held', () => {
        const keyBinder = new DefaultKeyBinder({ ...defaultSettings.keyBindSet, zoomInVideo: { keys: 'V+=' } });
        const onAdjust = vi.fn();
        const unbindFirst = keyBinder.bindAdjustVideoAppearance(onAdjust, () => false);

        dispatchKey('keydown', 'v');
        press('=');
        expect(onAdjust).toHaveBeenCalledTimes(1);

        // Saving the adjustment updates settings, which binds every shortcut again while V is still held
        unbindFirst();
        unbinds.push(keyBinder.bindAdjustVideoAppearance(onAdjust, () => false));
        press('=');
        dispatchKey('keyup', 'v');
        expect(onAdjust).toHaveBeenCalledTimes(2);
        expect(onAdjust).toHaveBeenLastCalledWith(expect.any(KeyboardEvent), 'zoomIn');

        press('=');
        expect(onAdjust).toHaveBeenCalledTimes(2);
    });

    it('stops calling a handler once it is unbound', () => {
        const keyBinder = new DefaultKeyBinder({ ...defaultSettings.keyBindSet, zoomInVideo: { keys: 'V+=' } });
        const onAdjust = vi.fn();
        keyBinder.bindAdjustVideoAppearance(onAdjust, () => false)();

        dispatchKey('keydown', 'v');
        press('=');
        dispatchKey('keyup', 'v');
        expect(onAdjust).not.toHaveBeenCalled();
    });
});
