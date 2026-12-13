import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    adjustedVideoAppearance,
    applyVideoAppearance,
    defaultVideoAppearance,
    visibleElementRect,
    visiblePictureRect,
} from '@project/common/video-appearance';
import type { VideoAppearance } from '@project/common/video-appearance';

const appearance = (overrides: Partial<VideoAppearance>): VideoAppearance => ({
    ...defaultVideoAppearance,
    ...overrides,
});

const appliedStyle = (videoAppearance: VideoAppearance) => {
    const video = document.createElement('video');
    applyVideoAppearance(video, videoAppearance);
    return video.getAttribute('style') ?? '';
};

describe('adjustedVideoAppearance', () => {
    it('zooms in steps and pans toward the side brought into view', () => {
        const zoomed = adjustedVideoAppearance(defaultVideoAppearance, 'zoomIn');
        expect(zoomed).toEqual(appearance({ zoom: 110 }));
        expect(adjustedVideoAppearance(zoomed, 'zoomOut')).toEqual(defaultVideoAppearance);
        expect(adjustedVideoAppearance(zoomed, 'panLeft')).toEqual(appearance({ zoom: 110, positionX: 45 }));
        expect(adjustedVideoAppearance(zoomed, 'panRight')).toEqual(appearance({ zoom: 110, positionX: 55 }));
        expect(adjustedVideoAppearance(zoomed, 'panUp')).toEqual(appearance({ zoom: 110, positionY: 45 }));
        expect(adjustedVideoAppearance(zoomed, 'panDown')).toEqual(appearance({ zoom: 110, positionY: 55 }));
    });

    it('stops at the limits of each range, returning the same appearance there', () => {
        expect(adjustedVideoAppearance(appearance({ zoom: 295 }), 'zoomIn')).toEqual(appearance({ zoom: 300 }));
        const atLimits = appearance({ zoom: 300, positionX: 0, positionY: 100 });
        expect(adjustedVideoAppearance(atLimits, 'zoomIn')).toBe(atLimits);
        expect(adjustedVideoAppearance(atLimits, 'panLeft')).toBe(atLimits);
        expect(adjustedVideoAppearance(atLimits, 'panDown')).toBe(atLimits);
        expect(adjustedVideoAppearance(defaultVideoAppearance, 'zoomOut')).toBe(defaultVideoAppearance);
    });
});

describe('applyVideoAppearance', () => {
    it('leaves the page styles alone at the defaults', () => {
        expect(appliedStyle(defaultVideoAppearance)).toBe('');
    });

    it('combines the filters in a fixed order when any changes', () => {
        expect(appliedStyle(appearance({ contrast: 120 }))).toBe(
            'filter: brightness(100%) contrast(120%) saturate(100%) !important;'
        );
    });

    it('positions the video without zoom through object-position only', () => {
        expect(appliedStyle(appearance({ fit: 'cover', positionY: 0 }))).toBe(
            'object-fit: cover !important; object-position: 50% 0% !important;'
        );
    });

    it('scales about the position and clips back to the layout box', () => {
        // At 2x about the point 25% across and 0% down, the visible half of the element starts 12.5% from its left
        expect(appliedStyle(appearance({ zoom: 200, positionX: 25, positionY: 0 }))).toBe(
            'object-position: 25% 0% !important; scale: 2 !important; transform-origin: 25% 0% !important; ' +
                'clip-path: inset(0% 37.5% 50% 12.5%) !important;'
        );
    });

    it('replaces only the declarations it needs and restores the page ones when they no longer apply', () => {
        const video = document.createElement('video');
        video.style.setProperty('object-fit', 'cover');
        video.style.setProperty('width', '100%');

        applyVideoAppearance(video, appearance({ fit: 'fill', brightness: 50 }));
        expect(video.style.getPropertyValue('object-fit')).toBe('fill');
        expect(video.style.getPropertyPriority('object-fit')).toBe('important');
        expect(video.style.getPropertyValue('filter')).toBe('brightness(50%) contrast(100%) saturate(100%)');

        applyVideoAppearance(video, appearance({ brightness: 50 }));
        expect(video.style.getPropertyValue('object-fit')).toBe('cover');
        expect(video.style.getPropertyPriority('object-fit')).toBe('');

        applyVideoAppearance(video, undefined);
        expect(video.style.getPropertyValue('filter')).toBe('');
        expect(video.style.getPropertyValue('width')).toBe('100%');
    });
});

describe('visibleElementRect', () => {
    afterEach(() => vi.restoreAllMocks());

    it('undoes the zoom that the bounding rectangle includes', () => {
        const video = document.createElement('video');
        // A 400x200 box at (100, 50) scaled 2x about (100, 50) within it spans (0, 0) to (800, 400)
        vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 400));
        vi.spyOn(window, 'getComputedStyle').mockReturnValue({
            scale: '2',
            transformOrigin: '100px 50px',
        } as CSSStyleDeclaration);

        expect(visibleElementRect(video).toJSON()).toEqual(new DOMRect(100, 50, 400, 200).toJSON());
    });

    it('is the bounding rectangle of an unscaled element', () => {
        const video = document.createElement('video');
        const rect = new DOMRect(10, 20, 300, 200);
        vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(rect);

        expect(visibleElementRect(video)).toBe(rect);
    });
});

describe('visiblePictureRect', () => {
    afterEach(() => vi.restoreAllMocks());

    const picture = (videoWidth: number, videoHeight: number, videoAppearance: VideoAppearance) => {
        const video = document.createElement('video');
        Object.defineProperties(video, {
            videoWidth: { value: videoWidth },
            videoHeight: { value: videoHeight },
        });
        vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 1000, 1000));
        return visiblePictureRect(video, videoAppearance);
    };

    it('excludes the bars of a fitted video', () => {
        expect(picture(1920, 1080, defaultVideoAppearance)).toEqual({
            left: 10,
            top: 20 + 218.75,
            width: 1000,
            height: 562.5,
        });
    });

    it('moves a fitted video to its position', () => {
        expect(picture(1920, 1080, appearance({ positionY: 100 }))).toEqual({
            left: 10,
            top: 20 + 437.5,
            width: 1000,
            height: 562.5,
        });
    });

    it('covers the whole box when filled, stretched or of unknown size', () => {
        const whole = { left: 10, top: 20, width: 1000, height: 1000 };
        expect(picture(1920, 1080, appearance({ fit: 'cover' }))).toEqual(whole);
        expect(picture(1920, 1080, appearance({ fit: 'fill' }))).toEqual(whole);
        expect(picture(0, 0, defaultVideoAppearance)).toEqual(whole);
    });

    it('grows the picture with zoom until the box clips it', () => {
        expect(picture(1920, 1080, appearance({ zoom: 150 }))).toEqual({
            left: 10,
            top: 20 + 78.125,
            width: 1000,
            height: 843.75,
        });
    });
});
