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
    zoom: { min: 100, max: 800, step: 5 },
    positionX: { min: 0, max: 100, step: 1 },
    positionY: { min: 0, max: 100, step: 1 },
};

/** Formats a zoom percentage (e.g. 150, 125, 800) in a compact multiplier form (e.g. "1.5×", "1.25×", "8.0×"). */
export const formatZoomFactor = (zoom: number): string => {
    const factor = zoom / 100;
    const text = Math.round(zoom) % 10 === 0 ? factor.toFixed(1) : factor.toFixed(2);
    return `${text}×`;
};

export const videoAppearancesEqual = (a: VideoAppearance, b: VideoAppearance) =>
    (Object.keys(defaultVideoAppearance) as (keyof VideoAppearance)[]).every((key) => a[key] === b[key]);

export const isDefaultVideoAppearance = (appearance: VideoAppearance) =>
    videoAppearancesEqual(appearance, defaultVideoAppearance);

/** What to store for a page's appearance: nothing while the video is drawn unchanged. */
export const storableVideoAppearance = (appearance: VideoAppearance): VideoAppearance | undefined =>
    isDefaultVideoAppearance(appearance) ? undefined : appearance;

export type VideoAppearanceAdjustment = 'zoomIn' | 'zoomOut' | 'panLeft' | 'panRight' | 'panUp' | 'panDown';

const zoomStepTiers = [
    { upTo: 200, step: 10 },
    { upTo: 400, step: 25 },
    { upTo: 800, step: 50 },
] as const;

const maxPanAdjustmentStep = 5;
const panViewportPercentPerPress = 10;

const roundToTenth = (value: number) => Math.round(value * 10) / 10;

const adjustedZoom = (zoom: number, direction: 1 | -1): number => {
    const { min, max } = videoAppearanceRanges.zoom;
    if (direction > 0) {
        const tier = zoomStepTiers.find(({ upTo }) => zoom < upTo);
        if (!tier) return max;
        return Math.min(tier.upTo, Math.max(min, zoom + tier.step));
    }

    // Moving down across a tier boundary uses the tier below it, so zooming in and back out hits the same stops
    const tierIndex = zoomStepTiers.findIndex(({ upTo }) => zoom <= upTo);
    const tier = tierIndex >= 0 ? zoomStepTiers[tierIndex] : zoomStepTiers[zoomStepTiers.length - 1];
    const lowerBound = tierIndex > 0 ? zoomStepTiers[tierIndex - 1].upTo : min;
    return Math.min(max, Math.max(lowerBound, zoom - tier.step));
};

// At high zoom, 1% of travel shifts the picture by (scale - 1)% of the viewport; scaling the step keeps each press
// moving at most ~10% of the visible picture
const panAdjustmentStep = (zoom: number): number => {
    const scale = zoom / 100;
    if (scale <= 1) return maxPanAdjustmentStep;
    return Math.min(maxPanAdjustmentStep, roundToTenth(panViewportPercentPerPress / (scale - 1)));
};

type PanAdjustment = Exclude<VideoAppearanceAdjustment, 'zoomIn' | 'zoomOut'>;

const panDirections: Record<PanAdjustment, { readonly field: 'positionX' | 'positionY'; readonly direction: 1 | -1 }> =
    {
        // Panning toward a side brings more of that side into view, which moves the point that stays in place toward it
        panLeft: { field: 'positionX', direction: -1 },
        panRight: { field: 'positionX', direction: 1 },
        panUp: { field: 'positionY', direction: -1 },
        panDown: { field: 'positionY', direction: 1 },
    };

/** The appearance after a keyboard shortcut adjusts it within its ranges. Unchanged at a limit. */
export const adjustedVideoAppearance = (
    appearance: VideoAppearance,
    adjustment: VideoAppearanceAdjustment
): VideoAppearance => {
    if (adjustment === 'zoomIn' || adjustment === 'zoomOut') {
        const zoom = adjustedZoom(appearance.zoom, adjustment === 'zoomIn' ? 1 : -1);
        return zoom === appearance.zoom ? appearance : { ...appearance, zoom };
    }

    const { field, direction } = panDirections[adjustment];
    const { min, max } = videoAppearanceRanges[field];
    const step = panAdjustmentStep(appearance.zoom);
    const value = Math.min(max, Math.max(min, roundToTenth(appearance[field] + direction * step)));
    return value === appearance[field] ? appearance : { ...appearance, [field]: value };
};
