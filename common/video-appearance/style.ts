import type { VideoAppearance } from '@project/common/video-appearance/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance/video-appearance';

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

    if (fit !== defaultVideoAppearance.fit) css['object-fit'] = fit;

    const position = `${positionX}% ${positionY}%`;

    if (positionX !== 50 || positionY !== 50) css['object-position'] = position;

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

    if (!saved.size) savedDeclarations.delete(element);
    else savedDeclarations.set(element, saved);
};
