import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rect } from '@project/common/video-appearance';
import { ZoomIndicator } from '@project/common/video-appearance/zoom-indicator';

const badgeWidth = 56;
const badgeHeight = 30;
const transformedAncestorOffset = { x: 30, y: 20 };

let video: HTMLVideoElement;
let parent: HTMLElement | undefined;
let topOverlays: Rect[];

const shownBadge = () => document.querySelector<HTMLElement>('div[style*="fixed"]') ?? undefined;

const mockBadgeRect = (badge: HTMLElement, offset = { x: 0, y: 0 }) => {
    vi.spyOn(badge, 'getBoundingClientRect').mockImplementation(
        () =>
            new DOMRect(
                (parseFloat(badge.style.left) || 0) + offset.x,
                (parseFloat(badge.style.top) || 0) + offset.y,
                badgeWidth,
                badgeHeight
            )
    );
};

beforeEach(() => {
    vi.useFakeTimers();
    video = document.createElement('video');
    document.body.appendChild(video);
    parent = undefined;
    topOverlays = [];
    vi.stubGlobal('innerWidth', 1200);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        }
    );
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 800, 400));
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

describe('ZoomIndicator', () => {
    it('shows the compact magnification near the top center of the visible video and auto-hides', () => {
        const indicator = new ZoomIndicator(video, {
            parent: () => parent,
            zIndex: 10,
            topOverlays: () => topOverlays,
        });
        indicator.show(150);

        const badge = shownBadge()!;
        expect(badge).toBeDefined();
        expect(badge.textContent).toBe('1.5×');
        expect(badge.style.visibility).toBe('visible');
        expect(badge.style.pointerEvents).toBe('none');

        mockBadgeRect(badge);
        indicator.layout();
        expect(parseFloat(badge.style.left)).toBeCloseTo(100 + (800 - badgeWidth) / 2);
        expect(parseFloat(badge.style.top)).toBeCloseTo(50 + 20);

        // Updating resets the auto-hide timer
        vi.advanceTimersByTime(1500);
        indicator.show(225);
        expect(badge.textContent).toBe('2.25×');
        vi.advanceTimersByTime(1500);
        expect(shownBadge()).toBe(badge);

        vi.advanceTimersByTime(500);
        expect(shownBadge()).toBeUndefined();
    });

    it('clips positioning to the viewport and compensates for a transformed parent', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        parent = container;
        // Video starts above the viewport top edge (-100..300 => visible top 0..300)
        vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, -100, 800, 400));

        const indicator = new ZoomIndicator(video, {
            parent: () => parent,
            zIndex: 25,
            topOverlays: () => topOverlays,
        });
        indicator.show(300);

        const badge = shownBadge()!;
        expect(badge.parentElement).toBe(container);
        mockBadgeRect(badge, transformedAncestorOffset);
        indicator.layout();

        expect(parseFloat(badge.style.left)).toBeCloseTo(100 + (800 - badgeWidth) / 2 - transformedAncestorOffset.x);
        expect(parseFloat(badge.style.top)).toBeCloseTo(20 - transformedAncestorOffset.y);
        indicator.hide();
    });

    it('stays open while persisting during a pinch, hides after release, and respects forceHide', () => {
        const indicator = new ZoomIndicator(video, {
            parent: () => parent,
            zIndex: 10,
            topOverlays: () => topOverlays,
        });
        indicator.show(175, { persist: true });

        vi.advanceTimersByTime(5000);
        const badge = shownBadge()!;
        expect(badge.textContent).toBe('1.75×');

        indicator.setForceHide(true);
        expect(badge.style.visibility).toBe('hidden');
        indicator.setForceHide(false);
        expect(badge.style.visibility).toBe('visible');

        indicator.release();
        vi.advanceTimersByTime(1999);
        expect(shownBadge()).toBe(badge);
        vi.advanceTimersByTime(1);
        expect(shownBadge()).toBeUndefined();
    });

    it('drops below top-centered overlays while ignoring off-center or full-height ones', () => {
        topOverlays = [
            // Overlaps center (x=500) near the top of the video (top=50, height=400): bottom=116 => top=116+12=128
            { left: 350, top: 60, width: 300, height: 56 },
            // Off to the right edge (does not overlap center x=500): ignored
            { left: 820, top: 60, width: 80, height: 140 },
            // Full-height overlay (bottom=450 > 50 + 400*0.45): ignored
            { left: 100, top: 50, width: 800, height: 400 },
        ];
        const indicator = new ZoomIndicator(video, {
            parent: () => parent,
            zIndex: 10,
            topOverlays: () => topOverlays,
        });
        indicator.show(200);

        const badge = shownBadge()!;
        mockBadgeRect(badge);
        indicator.layout();
        expect(parseFloat(badge.style.top)).toBeCloseTo(116 + 12);
        indicator.hide();
    });
});
