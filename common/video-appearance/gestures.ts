import type { Size } from '@project/common/video-appearance/layout';
import { fittedPictureSize, visibleElementRect } from '@project/common/video-appearance/layout';
import type { VideoAppearance, VideoAppearanceNumberKey } from '@project/common/video-appearance/video-appearance';
import { videoAppearanceRanges, videoAppearancesEqual } from '@project/common/video-appearance/video-appearance';

const pinchFingers = 2;
const panFingers = 3;
// Below this, moving the position does not visibly move the picture, so the axis is not panned
const minimumPanRangePx = 1;

interface Point {
    readonly x: number;
    readonly y: number;
}

type Range = (typeof videoAppearanceRanges)[VideoAppearanceNumberKey];

const clampedToStep = (value: number, { min, max, step }: Range) =>
    Math.min(max, Math.max(min, Math.round(value / step) * step));

// Touch panning rounds to 0.1% so high magnification (up to 8x) still moves smoothly
const clampedToTenth = (value: number, { min, max }: Range) =>
    Math.min(max, Math.max(min, Math.round(value * 10) / 10));

/** The appearance after a pinch changes the distance between the fingers by the factor. */
export const pinchedVideoAppearance = (start: VideoAppearance, factor: number): VideoAppearance => ({
    ...start,
    zoom: clampedToStep(start.zoom * factor, videoAppearanceRanges.zoom),
});

/**
 * The position after the picture moves by delta pixels along an axis. panRangePx is how far the picture moves as the
 * position goes from 0% to 100%: the difference between the box and the zoomed picture.
 */
const pannedPosition = (position: number, panRangePx: number, delta: number, range: Range) =>
    Math.abs(panRangePx) < minimumPanRangePx ? position : clampedToTenth(position + (100 * delta) / panRangePx, range);

/**
 * The appearance after the fingers move by (dx, dy) pixels over a video element's box, moving the picture with them.
 * Only the parts of the picture that the box crops or leaves empty can be brought into view.
 */
export const pannedVideoAppearance = (
    start: VideoAppearance,
    box: Size,
    picture: Size,
    dx: number,
    dy: number
): VideoAppearance => {
    const zoom = start.zoom / 100;
    return {
        ...start,
        positionX: pannedPosition(
            start.positionX,
            box.width - zoom * picture.width,
            dx,
            videoAppearanceRanges.positionX
        ),
        positionY: pannedPosition(
            start.positionY,
            box.height - zoom * picture.height,
            dy,
            videoAppearanceRanges.positionY
        ),
    };
};

export interface VideoAppearanceGestureOptions {
    /** Whether touches on the video change its appearance. */
    readonly enabled: () => boolean;
    /** The appearance a gesture starts from. */
    readonly appearance: () => VideoAppearance;
    /** Called as a gesture changes the appearance, to draw it without saving it. */
    readonly onPreview: (appearance: VideoAppearance) => void;
    /** Called when a gesture that changed the appearance ends, to save the appearance it ended with. */
    readonly onCommit: (appearance: VideoAppearance) => void;
}

interface Gesture {
    readonly fingers: number;
    readonly start: VideoAppearance;
    readonly startPoints: readonly Point[];
    readonly box: Size;
    readonly picture: Size;
    current: VideoAppearance;
}

const touchPoints = (touches: TouchList): Point[] =>
    Array.from(touches, (touch) => ({ x: touch.clientX, y: touch.clientY }));

const distance = ([a, b]: readonly Point[]) => Math.hypot(a.x - b.x, a.y - b.y);

const centroid = (points: readonly Point[]): Point => ({
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
});

/**
 * Zooms the video when two fingers pinch it and pans it when three fingers drag it, drawing the appearance as the
 * fingers move and saving it once they lift. Touches that start a gesture must all be on the video, and the page
 * does not zoom or scroll while it lasts. Returns a function that stops listening.
 */
export const bindVideoAppearanceGestures = (video: HTMLVideoElement, options: VideoAppearanceGestureOptions) => {
    let gesture: Gesture | undefined;

    const end = () => {
        if (gesture && gesture.current !== gesture.start) options.onCommit(gesture.current);
        gesture = undefined;
    };

    // A finger landing ends any gesture, and starts one when it makes two or three fingers on the video
    const handleTouchStart = (event: TouchEvent) => {
        end();
        const fingers = event.touches.length;
        if ((fingers !== pinchFingers && fingers !== panFingers) || !options.enabled()) return;

        const rect = visibleElementRect(video);
        const startPoints = touchPoints(event.touches);
        const onVideo = ({ x, y }: Point) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        if (!startPoints.every(onVideo)) return;

        const start = options.appearance();
        gesture = {
            fingers,
            start,
            startPoints,
            box: rect,
            picture: fittedPictureSize(rect, video.videoWidth, video.videoHeight, start.fit),
            current: start,
        };
    };

    const handleTouchMove = (event: TouchEvent) => {
        if (!gesture || event.touches.length !== gesture.fingers) return;
        if (event.cancelable) event.preventDefault();

        const points = touchPoints(event.touches);
        let appearance: VideoAppearance;

        if (gesture.fingers === pinchFingers) {
            const startDistance = distance(gesture.startPoints);
            if (startDistance === 0) return;
            appearance = pinchedVideoAppearance(gesture.start, distance(points) / startDistance);
        } else {
            const from = centroid(gesture.startPoints);
            const to = centroid(points);
            appearance = pannedVideoAppearance(
                gesture.start,
                gesture.box,
                gesture.picture,
                to.x - from.x,
                to.y - from.y
            );
        }

        if (videoAppearancesEqual(appearance, gesture.current)) return;
        gesture.current = appearance;
        options.onPreview(appearance);
    };

    const handleTouchEnd = (event: TouchEvent) => {
        if (gesture && event.touches.length !== gesture.fingers) end();
    };

    // Listening before the page does lets the gesture keep the page from zooming or scrolling
    const capture = { capture: true };
    window.addEventListener('touchstart', handleTouchStart, capture);
    window.addEventListener('touchmove', handleTouchMove, { capture: true, passive: false });
    window.addEventListener('touchend', handleTouchEnd, capture);
    window.addEventListener('touchcancel', handleTouchEnd, capture);
    return () => {
        window.removeEventListener('touchstart', handleTouchStart, capture);
        window.removeEventListener('touchmove', handleTouchMove, capture);
        window.removeEventListener('touchend', handleTouchEnd, capture);
        window.removeEventListener('touchcancel', handleTouchEnd, capture);
        gesture = undefined;
    };
};
