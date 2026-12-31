import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import { VideoAppearanceController } from '@project/common/video-appearance/video-appearance-controller';

const brighter = { ...defaultVideoAppearance, brightness: 150 };
const filterOf = (video: HTMLElement) => video.style.getPropertyValue('filter');
const scaleOf = (video: HTMLElement) => video.style.getPropertyValue('scale');
const shownZoomBadge = () => document.querySelector<HTMLElement>('div[style*="fixed"]') ?? undefined;

const touch = (type: 'touchstart' | 'touchmove' | 'touchend', points: readonly (readonly [number, number])[]) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const touches = points.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY }));
    Object.defineProperty(event, 'touches', { value: touches });
    document.body.dispatchEvent(event);
};

const pinchOut = () => {
    touch('touchstart', [
        [300, 200],
        [500, 200],
    ]);
    touch('touchmove', [
        [250, 200],
        [550, 200],
    ]);
    touch('touchend', []);
};

beforeEach(() => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        }
    );
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

/** Keeps the appearance in memory, as storage would, reporting nothing until the test does. */
const setUp = ({ failSaves = false } = {}) => {
    const video = document.createElement('video');
    document.body.appendChild(video);
    vi.spyOn(video, 'getBoundingClientRect').mockImplementation(() => {
        const scale = parseFloat(video.style.getPropertyValue('scale')) || 1;
        return new DOMRect(0, 0, 800 * scale, 400 * scale);
    });
    let stored: VideoAppearance | undefined;
    const saved: VideoAppearance[] = [];
    const store = {
        load: async () => stored,
        save: async (appearance: VideoAppearance) => {
            if (failSaves) throw new Error('Storage is full');
            stored = appearance;
            saved.push(appearance);
        },
    };
    const onAppearanceChange = vi.fn();
    const controller = new VideoAppearanceController(video, {
        store,
        parent: () => document.body,
        zIndex: 10,
        topOverlays: () => [],
        onAppearanceChange: () => onAppearanceChange(controller.appearance),
    });
    const reportStored = () => controller.storedChanged(stored);
    const setStored = (value: VideoAppearance | undefined) => {
        stored = value;
        controller.storedChanged(stored);
    };
    return { video, saved, onAppearanceChange, controller, reportStored, setStored };
};

describe('VideoAppearanceController', () => {
    it('draws the configured appearance while bound and enabled, reporting each appearance it draws', () => {
        const { video, onAppearanceChange, controller } = setUp();

        controller.storedChanged(brighter);
        controller.setEnabled(true);
        expect(filterOf(video)).toBe('');

        controller.bind();
        expect(filterOf(video)).toContain('brightness(150%)');
        expect(onAppearanceChange).toHaveBeenLastCalledWith(brighter);

        controller.setEnabled(false);
        expect(filterOf(video)).toBe('');
        expect(onAppearanceChange).toHaveBeenLastCalledWith(defaultVideoAppearance);
        controller.setEnabled(true);

        controller.storedChanged({ ...defaultVideoAppearance, zoom: 200 });
        expect(filterOf(video)).toBe('');
        expect(scaleOf(video)).toBe('2');

        controller.unbind();
        expect(scaleOf(video)).toBe('');
        controller.storedChanged(brighter);
        expect(filterOf(video)).toBe('');
    });

    it('saves adjustments, each starting from the configuration the previous one saved', async () => {
        const { video, saved, controller, reportStored } = setUp();
        controller.bind();
        controller.setEnabled(true);

        controller.adjust('zoomIn');
        controller.adjust('zoomIn');
        controller.adjust('panLeft');
        await expect.poll(() => saved.length).toBe(3);
        expect(saved.at(-1)).toEqual({ ...defaultVideoAppearance, zoom: 120, positionX: 45 });
        // Drawn once storage reports it
        expect(scaleOf(video)).toBe('');
        reportStored();
        expect(scaleOf(video)).toBe('1.2');

        controller.adjust('panRight');
        controller.adjust('zoomOut');
        controller.adjust('zoomOut');
        await expect.poll(() => saved.length).toBe(6);
        expect(saved.at(-1)).toEqual(defaultVideoAppearance);

        // Nothing to save at a limit
        controller.adjust('zoomOut');
        controller.adjust('zoomIn');
        await expect.poll(() => saved.length).toBe(7);
        expect(saved.at(-1)).toEqual({ ...defaultVideoAppearance, zoom: 110 });
        controller.unbind();
    });

    it('zooms its video with a pinch while enabled, keeping the zoom drawn until the saved appearance comes back', async () => {
        const { video, saved, controller, reportStored } = setUp();
        controller.bind();

        pinchOut();
        expect(scaleOf(video)).toBe('');

        controller.setEnabled(true);
        pinchOut();
        expect(scaleOf(video)).toBe('1.5');
        await expect.poll(() => saved).toEqual([{ ...defaultVideoAppearance, zoom: 150 }]);
        expect(scaleOf(video)).toBe('1.5');

        // An earlier appearance coming back does not replace the pinch's
        controller.storedChanged(undefined);
        expect(scaleOf(video)).toBe('1.5');
        reportStored();
        expect(scaleOf(video)).toBe('1.5');

        // Once its zoom has come back, the video follows the configuration again
        controller.storedChanged({ ...defaultVideoAppearance, zoom: 200 });
        expect(scaleOf(video)).toBe('2');
        controller.unbind();
    });

    it('goes back to the configured appearance when a pinch fails to save', async () => {
        const { video, controller } = setUp({ failSaves: true });
        controller.storedChanged(brighter);
        controller.bind();
        controller.setEnabled(true);

        pinchOut();
        expect(scaleOf(video)).toBe('1.5');
        await expect.poll(() => scaleOf(video)).toBe('');
        expect(filterOf(video)).toContain('brightness(150%)');
        controller.unbind();
    });

    it('shows the zoom indicator only for zoom changes while active, pinning during pinch and hiding on disable or forceHide', async () => {
        vi.useFakeTimers();
        const { controller, reportStored, setStored } = setUp();

        // Initial load and enabling do not flash the indicator
        controller.storedChanged({ ...defaultVideoAppearance, zoom: 200 });
        controller.bind();
        controller.setEnabled(true);
        expect(shownZoomBadge()).toBeUndefined();

        // Non-zoom changes do not show the indicator
        controller.storedChanged({ ...defaultVideoAppearance, zoom: 200, brightness: 130 });
        expect(shownZoomBadge()).toBeUndefined();

        // Pinch pins the indicator until release, then auto-hides after 2s
        touch('touchstart', [
            [300, 200],
            [500, 200],
        ]);
        touch('touchmove', [
            [250, 200],
            [550, 200],
        ]);
        expect(shownZoomBadge()?.textContent).toBe('3.0×');
        vi.advanceTimersByTime(4000);
        expect(shownZoomBadge()?.textContent).toBe('3.0×');

        touch('touchend', []);
        await vi.advanceTimersByTimeAsync(0);
        reportStored();
        expect(controller.appearance.zoom).toBe(300);
        expect(shownZoomBadge()?.textContent).toBe('3.0×');
        vi.advanceTimersByTime(1999);
        expect(shownZoomBadge()?.textContent).toBe('3.0×');
        vi.advanceTimersByTime(1);
        expect(shownZoomBadge()).toBeUndefined();

        // Keyboard zoom change shows the indicator, respects forceHide, and hides on disable
        controller.adjust('zoomIn');
        await vi.advanceTimersByTimeAsync(0);
        reportStored();
        expect(controller.appearance.zoom).toBe(325);
        expect(shownZoomBadge()?.textContent).toBe('3.25×');

        controller.setForceHide(true);
        expect(shownZoomBadge()?.style.visibility).toBe('hidden');
        controller.setForceHide(false);
        expect(shownZoomBadge()?.style.visibility).toBe('visible');

        controller.setEnabled(false);
        expect(shownZoomBadge()).toBeUndefined();

        // Re-enabling does not flash, while pressing zoomOut at 1x limit briefly shows 1.0x
        setStored(undefined);
        controller.setEnabled(true);
        expect(shownZoomBadge()).toBeUndefined();
        controller.adjust('zoomOut');
        await vi.advanceTimersByTimeAsync(0);
        expect(shownZoomBadge()?.textContent).toBe('1.0×');
        controller.unbind();
        expect(shownZoomBadge()).toBeUndefined();
    });
});
