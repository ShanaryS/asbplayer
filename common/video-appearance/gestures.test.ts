import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import {
    bindVideoAppearanceGestures,
    pannedVideoAppearance,
    pinchedVideoAppearance,
} from '@project/common/video-appearance/gestures';

const appearance = (overrides: Partial<VideoAppearance>): VideoAppearance => ({
    ...defaultVideoAppearance,
    ...overrides,
});

describe('pinchedVideoAppearance', () => {
    it('scales the zoom by the pinch in steps of the zoom range, within its limits', () => {
        expect(pinchedVideoAppearance(defaultVideoAppearance, 1.5)).toEqual(appearance({ zoom: 150 }));
        expect(pinchedVideoAppearance(defaultVideoAppearance, 1.23)).toEqual(appearance({ zoom: 125 }));
        expect(pinchedVideoAppearance(appearance({ zoom: 150 }), 0.5)).toEqual(appearance({ zoom: 100 }));
        expect(pinchedVideoAppearance(appearance({ zoom: 200 }), 2)).toEqual(appearance({ zoom: 400 }));
        expect(pinchedVideoAppearance(appearance({ zoom: 500 }), 2)).toEqual(appearance({ zoom: 800 }));
    });
});

describe('pannedVideoAppearance', () => {
    const box = { width: 800, height: 400 };

    it('moves a magnified picture with the fingers, bringing the side they move away from into view', () => {
        const zoomed = appearance({ zoom: 200 });
        // The doubled picture can move by 800px horizontally and 400px vertically
        expect(pannedVideoAppearance(zoomed, box, box, 80, -40)).toEqual(
            appearance({ zoom: 200, positionX: 40, positionY: 60 })
        );
        expect(pannedVideoAppearance(zoomed, box, box, -2000, 0)).toEqual(appearance({ zoom: 200, positionX: 100 }));

        // At 8x on an 800px box, total travel is 5600px, so 28px is 0.5% and keeps 0.1% precision
        const highZoom = appearance({ zoom: 800 });
        expect(pannedVideoAppearance(highZoom, box, box, 28, -14)).toEqual(
            appearance({ zoom: 800, positionX: 49.5, positionY: 50.5 })
        );
    });

    it('moves a fitted picture within the bars beside it, and not along an axis that it fills', () => {
        const pillarboxed = { width: 400, height: 400 };
        expect(pannedVideoAppearance(defaultVideoAppearance, box, pillarboxed, 40, 40)).toEqual(
            appearance({ positionX: 60 })
        );
    });
});

type Point = readonly [number, number];

const touch = (type: 'touchstart' | 'touchmove' | 'touchend', points: readonly Point[]) => {
    const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
    const touches = points.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY }));
    Object.defineProperty(event, 'touches', { value: touches });
    document.body.dispatchEvent(event);
    return event;
};

describe('bindVideoAppearanceGestures', () => {
    let unbind: (() => void) | undefined;

    afterEach(() => {
        unbind?.();
        unbind = undefined;
    });

    const bind = (start: VideoAppearance, enabled = true) => {
        const video = document.createElement('video');
        vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 400));
        const onPreview = vi.fn<(appearance: VideoAppearance) => void>();
        const onCommit = vi.fn<(appearance: VideoAppearance) => void>();
        unbind = bindVideoAppearanceGestures(video, {
            enabled: () => enabled,
            appearance: () => start,
            onPreview,
            onCommit,
        });
        return { onPreview, onCommit };
    };

    it('zooms while two fingers pinch the video, keeping the page from zooming, and saves once they lift', () => {
        const { onPreview, onCommit } = bind(defaultVideoAppearance);

        touch('touchstart', [[300, 200]]);
        touch('touchstart', [
            [300, 200],
            [500, 200],
        ]);
        const move = touch('touchmove', [
            [250, 200],
            [550, 200],
        ]);
        expect(move.defaultPrevented).toBe(true);
        expect(onPreview).toHaveBeenLastCalledWith(appearance({ zoom: 150 }));
        expect(onCommit).not.toHaveBeenCalled();

        touch('touchend', [[550, 200]]);
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(appearance({ zoom: 150 }));
    });

    it('pans while three fingers drag the video', () => {
        const { onPreview, onCommit } = bind(appearance({ zoom: 200 }));
        const start: Point[] = [
            [300, 200],
            [400, 200],
            [500, 200],
        ];

        touch('touchstart', start);
        touch(
            'touchmove',
            start.map(([x, y]) => [x + 80, y - 40])
        );
        touch('touchend', []);

        expect(onPreview).toHaveBeenLastCalledWith(appearance({ zoom: 200, positionX: 40, positionY: 60 }));
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(appearance({ zoom: 200, positionX: 40, positionY: 60 }));
    });

    it('ends a pinch when a third finger lands, saving it before the pan starts', () => {
        const { onCommit } = bind(defaultVideoAppearance);
        const pinch: Point[] = [
            [300, 200],
            [500, 200],
        ];

        touch('touchstart', pinch);
        touch('touchmove', [
            [250, 200],
            [550, 200],
        ]);
        touch('touchstart', [...pinch, [400, 300]]);
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(appearance({ zoom: 150 }));
    });

    it('leaves touches alone while disabled, off the video, or without a change to save', () => {
        const pinch = (from: Point[], to: Point[]) => {
            touch('touchstart', from);
            const move = touch('touchmove', to);
            touch('touchend', []);
            return move;
        };
        const disabled = bind(defaultVideoAppearance, false);
        expect(
            pinch(
                [
                    [300, 200],
                    [500, 200],
                ],
                [
                    [250, 200],
                    [550, 200],
                ]
            ).defaultPrevented
        ).toBe(false);
        expect(disabled.onPreview).not.toHaveBeenCalled();
        unbind?.();

        const enabled = bind(defaultVideoAppearance);
        pinch(
            [
                [300, 200],
                [900, 200],
            ],
            [
                [250, 200],
                [950, 200],
            ]
        );
        pinch(
            [
                [300, 200],
                [500, 200],
            ],
            [
                [301, 200],
                [501, 200],
            ]
        );
        expect(enabled.onPreview).not.toHaveBeenCalled();
        expect(enabled.onCommit).not.toHaveBeenCalled();
    });
});
