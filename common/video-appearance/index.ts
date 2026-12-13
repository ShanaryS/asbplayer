// Express string union types as string arrays so that they're accessible to zod for import validation.
export const videoFits = ['contain', 'cover', 'fill'] as const;
export type VideoFit = (typeof videoFits)[number];

/**
 * How a video is drawn inside its element. Brightness, contrast, saturation and zoom are percentages where 100
 * leaves the video unchanged. The position is the point of the video, in percent of its width and height, that
 * stays in place when it is cropped by the fit or magnified by zoom.
 */
export interface VideoAppearance {
    readonly brightness: number;
    readonly contrast: number;
    readonly saturation: number;
    readonly fit: VideoFit;
    readonly zoom: number;
    readonly positionX: number;
    readonly positionY: number;
}

export const defaultVideoAppearance: VideoAppearance = {
    brightness: 100,
    contrast: 100,
    saturation: 100,
    fit: 'contain',
    zoom: 100,
    positionX: 50,
    positionY: 50,
};

export type VideoAppearanceNumberKey = Exclude<keyof VideoAppearance, 'fit'>;

export const videoAppearanceRanges: { [K in VideoAppearanceNumberKey]: { min: number; max: number; step: number } } = {
    brightness: { min: 0, max: 200, step: 5 },
    contrast: { min: 0, max: 200, step: 5 },
    saturation: { min: 0, max: 200, step: 5 },
    zoom: { min: 100, max: 300, step: 5 },
    positionX: { min: 0, max: 100, step: 1 },
    positionY: { min: 0, max: 100, step: 1 },
};

export const videoAppearancesEqual = (a: VideoAppearance, b: VideoAppearance) =>
    (Object.keys(defaultVideoAppearance) as (keyof VideoAppearance)[]).every((key) => a[key] === b[key]);

export const isDefaultVideoAppearance = (appearance: VideoAppearance) =>
    videoAppearancesEqual(appearance, defaultVideoAppearance);

/** Fills fields missing from a stored appearance, which another version of asbplayer may have written. */
export const storedVideoAppearance = (stored: Partial<VideoAppearance> | undefined): VideoAppearance =>
    stored === undefined ? defaultVideoAppearance : { ...defaultVideoAppearance, ...stored };

/** What to store for a page's appearance: nothing while the video is drawn unchanged. */
export const storableVideoAppearance = (appearance: VideoAppearance): VideoAppearance | undefined =>
    isDefaultVideoAppearance(appearance) ? undefined : appearance;

export type VideoAppearanceAdjustment = 'zoomIn' | 'zoomOut' | 'panLeft' | 'panRight' | 'panUp' | 'panDown';

const zoomAdjustmentStep = 10;
const panAdjustmentStep = 5;

const adjustmentDeltas: {
    [A in VideoAppearanceAdjustment]: { readonly field: VideoAppearanceNumberKey; readonly delta: number };
} = {
    zoomIn: { field: 'zoom', delta: zoomAdjustmentStep },
    zoomOut: { field: 'zoom', delta: -zoomAdjustmentStep },
    // Panning toward a side brings more of that side into view, which moves the point that stays in place toward it
    panLeft: { field: 'positionX', delta: -panAdjustmentStep },
    panRight: { field: 'positionX', delta: panAdjustmentStep },
    panUp: { field: 'positionY', delta: -panAdjustmentStep },
    panDown: { field: 'positionY', delta: panAdjustmentStep },
};

/** The appearance after a keyboard shortcut adjusts it within its ranges. Unchanged at a limit. */
export const adjustedVideoAppearance = (
    appearance: VideoAppearance,
    adjustment: VideoAppearanceAdjustment
): VideoAppearance => {
    const { field, delta } = adjustmentDeltas[adjustment];
    const { min, max } = videoAppearanceRanges[field];
    const value = Math.min(max, Math.max(min, appearance[field] + delta));
    return value === appearance[field] ? appearance : { ...appearance, [field]: value };
};

type VideoAppearanceCssProperty =
    | 'filter'
    | 'object-fit'
    | 'object-position'
    | 'scale'
    | 'transform-origin'
    | 'clip-path';

/**
 * CSS declarations that draw a video element with the appearance. Values left at their defaults produce no
 * declaration so that the page's own styles stay in effect.
 *
 * Zoom scales the element about the position and clips it back to its layout box, so the page layout and anything
 * positioned over the video are unaffected. The individual `scale` property composes with the page's own transform.
 */
const videoAppearanceCss = (appearance: VideoAppearance): Partial<Record<VideoAppearanceCssProperty, string>> => {
    const css: Partial<Record<VideoAppearanceCssProperty, string>> = {};
    const { brightness, contrast, saturation, fit, zoom, positionX, positionY } = appearance;

    // Filters apply in order, so the order is fixed to give the same picture everywhere
    if (brightness !== 100 || contrast !== 100 || saturation !== 100) {
        css.filter = `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturation}%)`;
    }

    if (fit !== defaultVideoAppearance.fit) {
        css['object-fit'] = fit;
    }

    const position = `${positionX}% ${positionY}%`;

    if (positionX !== 50 || positionY !== 50) {
        css['object-position'] = position;
    }

    if (zoom !== 100) {
        const scale = zoom / 100;
        // After scaling about the origin, the layout box is the part of the element this far in from each edge
        const hiddenFraction = 1 - 1 / scale;
        const inset = (percent: number) => `${percent * hiddenFraction}%`;
        css.scale = String(scale);
        css['transform-origin'] = position;
        css['clip-path'] =
            `inset(${inset(positionY)} ${inset(100 - positionX)} ${inset(100 - positionY)} ${inset(positionX)})`;
    }

    return css;
};

interface SavedDeclaration {
    readonly value: string;
    readonly priority: string;
}

// Inline declarations the page had before an appearance replaced them, restored when it no longer applies
const savedDeclarations = new WeakMap<HTMLElement, Map<VideoAppearanceCssProperty, SavedDeclaration>>();

/** Draws the video element with the appearance, or with its own styles again when the appearance is undefined. */
export const applyVideoAppearance = (element: HTMLElement, appearance: VideoAppearance | undefined) => {
    const css = appearance === undefined ? {} : videoAppearanceCss(appearance);
    const saved = savedDeclarations.get(element) ?? new Map<VideoAppearanceCssProperty, SavedDeclaration>();

    for (const [property, declaration] of saved) {
        if (property in css) continue;
        element.style.setProperty(property, declaration.value, declaration.priority);
        saved.delete(property);
    }

    for (const [property, value] of Object.entries(css) as [VideoAppearanceCssProperty, string][]) {
        if (!saved.has(property)) {
            saved.set(property, {
                value: element.style.getPropertyValue(property),
                priority: element.style.getPropertyPriority(property),
            });
        }
        // Pages restyle their players, so the appearance takes precedence over their inline styles
        element.style.setProperty(property, value, 'important');
    }

    if (saved.size === 0) {
        savedDeclarations.delete(element);
    } else {
        savedDeclarations.set(element, saved);
    }
};

export interface Rect {
    readonly left: number;
    readonly top: number;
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

    if (!Number.isFinite(scale) || scale === 1) {
        return rect;
    }

    const [originX, originY] = style.transformOrigin.split(' ').map((value) => parseFloat(value));
    const { left, top, width, height } = unscaledRect(rect, scale, originX || 0, originY || 0);
    return new DOMRect(left, top, width, height);
};

export interface Size {
    readonly width: number;
    readonly height: number;
}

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

/** Calls onLayoutChange whenever the elements may have moved or resized. Returns a function that stops observing. */
export const observeLayout = (elements: readonly Element[], onLayoutChange: () => void) => {
    const resizeObserver = new ResizeObserver(onLayoutChange);
    const videos = elements.filter((element) => element instanceof HTMLVideoElement);

    for (const element of elements) {
        resizeObserver.observe(element);
    }

    for (const video of videos) {
        video.addEventListener('loadedmetadata', onLayoutChange);
    }

    window.addEventListener('resize', onLayoutChange);
    window.addEventListener('transitionend', onLayoutChange, true);
    window.addEventListener('scroll', onLayoutChange, true);
    document.addEventListener('fullscreenchange', onLayoutChange);
    return () => {
        resizeObserver.disconnect();

        for (const video of videos) {
            video.removeEventListener('loadedmetadata', onLayoutChange);
        }

        window.removeEventListener('resize', onLayoutChange);
        window.removeEventListener('transitionend', onLayoutChange, true);
        window.removeEventListener('scroll', onLayoutChange, true);
        document.removeEventListener('fullscreenchange', onLayoutChange);
    };
};
