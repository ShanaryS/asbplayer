import type { VideoAppearance, VideoFit } from '@project/common/video-appearance/video-appearance';

export interface Rect {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

export interface Size {
    readonly width: number;
    readonly height: number;
}

/**
 * Undoes a scale about an origin, given in pixels from the unscaled box's top left, on a bounding rectangle.
 * This is the unscaled box: what a zoomed video clips itself to.
 */
const unscaledRect = (rect: Rect, scale: number, originX: number, originY: number): Rect => {
    if (scale === 1 || scale <= 0) return rect;
    return {
        left: rect.left + originX * (scale - 1),
        top: rect.top + originY * (scale - 1),
        width: rect.width / scale,
        height: rect.height / scale,
    };
};

/**
 * The part of the viewport where an element is shown. Unlike getBoundingClientRect, it excludes the zoom of a video
 * appearance, which clips the magnified video to this area.
 */
export const visibleElementRect = (element: Element): DOMRect => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const scale = parseFloat(style.scale);

    if (!Number.isFinite(scale) || scale === 1) return rect;

    const [originX, originY] = style.transformOrigin.split(' ').map((value) => parseFloat(value));
    const { left, top, width, height } = unscaledRect(rect, scale, originX || 0, originY || 0);
    return new DOMRect(left, top, width, height);
};

/** The size of the picture once fitted into a video element's box, before zoom. It fills the box while unknown. */
export const fittedPictureSize = (box: Size, videoWidth: number, videoHeight: number, fit: VideoFit): Size => {
    if (fit === 'fill' || videoWidth <= 0 || videoHeight <= 0) return { width: box.width, height: box.height };
    const fitScale = (fit === 'contain' ? Math.min : Math.max)(box.width / videoWidth, box.height / videoHeight);
    return { width: videoWidth * fitScale, height: videoHeight * fitScale };
};

/**
 * The area within a video element's box, in the box's coordinates, where the picture is visible. That excludes the
 * bars left by fitting the video inside the box and anything cropped by filling it or by zoom.
 */
const renderedVideoRect = (box: Rect, videoWidth: number, videoHeight: number, appearance: VideoAppearance): Rect => {
    const positionX = appearance.positionX / 100;
    const positionY = appearance.positionY / 100;
    const { width, height } = fittedPictureSize(box, videoWidth, videoHeight, appearance.fit);
    const content: Rect = {
        left: (box.width - width) * positionX,
        top: (box.height - height) * positionY,
        width,
        height,
    };

    const zoom = appearance.zoom / 100;
    const originX = box.width * positionX;
    const originY = box.height * positionY;
    const zoomedX = (x: number) => originX + (x - originX) * zoom;
    const zoomedY = (y: number) => originY + (y - originY) * zoom;
    const left = Math.max(0, zoomedX(content.left));
    const top = Math.max(0, zoomedY(content.top));
    const right = Math.min(box.width, zoomedX(content.left + content.width));
    const bottom = Math.min(box.height, zoomedY(content.top + content.height));

    return {
        left: box.left + left,
        top: box.top + top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
    };
};

/** The part of the viewport where a video element's picture is visible. */
export const visiblePictureRect = (video: HTMLVideoElement, appearance: VideoAppearance): Rect =>
    renderedVideoRect(visibleElementRect(video), video.videoWidth, video.videoHeight, appearance);

/**
 * Places a fixed-position element at viewport coordinates (left, top). An ancestor with a transform or filter places
 * fixed elements relative to itself instead of the viewport, so this corrects for wherever the element actually lands.
 */
export const placeFixedElement = (element: HTMLElement, left: number, top: number) => {
    element.style.setProperty('left', `${left}px`, 'important');
    element.style.setProperty('top', `${top}px`, 'important');
    const placed = element.getBoundingClientRect();
    const dx = left - placed.left;
    const dy = top - placed.top;

    if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
        element.style.setProperty('left', `${left + dx}px`, 'important');
        element.style.setProperty('top', `${top + dy}px`, 'important');
    }
};

/** The fullscreen element holding the video, if any, which hides content drawn outside it. */
export const fullscreenAncestor = (video: HTMLElement): HTMLElement | undefined => {
    const element = document.fullscreenElement;
    return element instanceof HTMLElement && element !== video && element.contains(video) ? element : undefined;
};

/** The viewport rectangle of an overlay element while it is visibly rendered, or undefined while hidden. */
export const visibleOverlayRect = (element: Element): Rect | undefined => {
    const view = element.ownerDocument.defaultView ?? window;
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
};

/** Calls onLayoutChange whenever the elements may have moved or resized. Returns a function that stops observing. */
export const observeLayout = (elements: readonly Element[], onLayoutChange: () => void) => {
    const resizeObserver = new ResizeObserver(onLayoutChange);
    const videos = elements.filter((element) => element instanceof HTMLVideoElement);

    for (const element of elements) resizeObserver.observe(element);
    for (const video of videos) video.addEventListener('loadedmetadata', onLayoutChange);

    window.addEventListener('resize', onLayoutChange);
    window.addEventListener('transitionend', onLayoutChange, true);
    window.addEventListener('scroll', onLayoutChange, true);
    document.addEventListener('fullscreenchange', onLayoutChange);
    return () => {
        resizeObserver.disconnect();
        for (const video of videos) video.removeEventListener('loadedmetadata', onLayoutChange);
        window.removeEventListener('resize', onLayoutChange);
        window.removeEventListener('transitionend', onLayoutChange, true);
        window.removeEventListener('scroll', onLayoutChange, true);
        document.removeEventListener('fullscreenchange', onLayoutChange);
    };
};
