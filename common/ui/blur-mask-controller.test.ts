import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import { BlurMaskController } from '@project/common/ui/blur-mask-controller';

// A 1000x600 box showing a 1920x800 video: fitting it leaves bars above and below a 1000x416.67 picture
const videoBox = new DOMRect(0, 100, 1000, 600);
const pictureTop = 100 + (600 - (800 * 1000) / 1920) / 2;
const pictureHeight = (800 * 1000) / 1920;

const transformedAncestorOffset = { x: 30, y: 20 }; // Where an ancestor with a transform puts fixed descendants

let video: HTMLVideoElement;
let appearance: VideoAppearance;
let parent: HTMLElement | undefined;

const createController = (onVisibleChange = () => {}) =>
    new BlurMaskController(video, { appearance: () => appearance, parent: () => parent, zIndex: 10, onVisibleChange });

const frameRect = (frame: HTMLElement) => ({
    left: parseFloat(frame.style.left),
    top: parseFloat(frame.style.top),
    width: parseFloat(frame.style.width),
    height: parseFloat(frame.style.height),
});

const shownFrame = () => document.querySelector<HTMLElement>('div[style*="fixed"]') ?? undefined;

const dispatchPointer = (target: EventTarget, type: string, clientX: number, clientY: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
    Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } });
    target.dispatchEvent(event);
};

beforeEach(() => {
    video = document.createElement('video');
    Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 800 } });
    document.body.appendChild(video);
    appearance = defaultVideoAppearance;
    parent = undefined;
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
        }
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this === video) return videoBox;
        const offset = this.closest('[data-transformed]') ? transformedAncestorOffset : { x: 0, y: 0 };
        const { left, top, width, height } = this.style;
        return new DOMRect(
            (parseFloat(left) || 0) + offset.x,
            (parseFloat(top) || 0) + offset.y,
            parseFloat(width) || 0,
            parseFloat(height) || 0
        );
    });
});

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('BlurMaskController', () => {
    it('covers only the visible picture, and keeps the mask where it was left when shown again', () => {
        const onVisibleChange = vi.fn();
        const controller = createController(() => onVisibleChange(controller.visible));

        controller.toggle();
        const frame = shownFrame()!;
        expect(onVisibleChange).toHaveBeenLastCalledWith(true);
        expect(frame.parentElement).toBe(document.body);
        expect(frame.style.zIndex).toBe('10');
        expect(frameRect(frame).left).toBeCloseTo(0);
        expect(frameRect(frame).top).toBeCloseTo(pictureTop);
        expect(frameRect(frame).width).toBeCloseTo(1000);
        expect(frameRect(frame).height).toBeCloseTo(pictureHeight);

        const mask = frame.firstElementChild as HTMLElement;
        const startX = parseFloat(mask.style.left);
        dispatchPointer(mask, 'pointerdown', 500, 500);
        dispatchPointer(window, 'pointermove', 400, 500);
        dispatchPointer(window, 'pointerup', 400, 500);
        const draggedX = parseFloat(mask.style.left);
        expect(draggedX).toBeCloseTo(startX - 10);

        controller.toggle();
        expect(shownFrame()).toBeUndefined();
        expect(onVisibleChange).toHaveBeenLastCalledWith(false);

        controller.toggle();
        expect(parseFloat((shownFrame()!.firstElementChild as HTMLElement).style.left)).toBeCloseTo(draggedX);
    });

    it('follows zoom, joins its parent, and corrects for a transformed ancestor', () => {
        const controller = createController();
        controller.toggle();

        appearance = { ...defaultVideoAppearance, zoom: 200 };
        controller.layout();
        expect(frameRect(shownFrame()!)).toEqual({ left: 0, top: 100, width: 1000, height: 600 }); // Cropped to the box

        parent = document.createElement('div');
        parent.dataset.transformed = '';
        document.body.appendChild(parent);
        controller.layout();
        const frame = shownFrame()!;
        expect(frame.parentElement).toBe(parent);
        expect(frame.getBoundingClientRect()).toMatchObject({ left: 0, top: 100 });
    });

    it('stays out of clean screenshots and out of sight while the video has no picture', () => {
        const controller = createController();
        controller.toggle();
        const frame = shownFrame()!;

        controller.setForceHide(true);
        expect(frame.style.visibility).toBe('hidden');
        controller.setForceHide(false);
        expect(frame.style.visibility).toBe('visible');

        video.remove();
        controller.layout();
        expect(frame.style.visibility).toBe('hidden');
    });
});
