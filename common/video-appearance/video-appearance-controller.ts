import type { Rect } from '@project/common/video-appearance/layout';
import { applyVideoAppearance } from '@project/common/video-appearance/style';
import type { VideoAppearance, VideoAppearanceAdjustment } from '@project/common/video-appearance/video-appearance';
import {
    adjustedVideoAppearance,
    defaultVideoAppearance,
    videoAppearancesEqual,
} from '@project/common/video-appearance/video-appearance';
import { bindVideoAppearanceGestures } from '@project/common/video-appearance/gestures';
import { ZoomIndicator } from '@project/common/video-appearance/zoom-indicator';
import { asbError } from '@project/common/log';

/** Where a video's appearance is configured: the app's settings, or a page's configuration in the extension. */
export interface VideoAppearanceStore {
    /** Reads the configured appearance, including what earlier saves changed. */
    load(): Promise<VideoAppearance | undefined>;
    /** Saves the configured appearance, which the controller draws once storage reports it through storedChanged. */
    save(appearance: VideoAppearance): Promise<void>;
}

interface VideoAppearanceControllerOptions {
    readonly store: VideoAppearanceStore;
    /** The element overlays such as the zoom indicator join, or the document body if none. */
    readonly parent: () => HTMLElement | undefined;
    /** Stacks the zoom indicator within its parent. */
    readonly zIndex: number;
    /** Viewport rectangles of top-centered overlays the zoom indicator should sit below. */
    readonly topOverlays: () => readonly Rect[];
    /** Called after the video is drawn with a different appearance. */
    readonly onAppearanceChange: () => void;
}

/**
 * Draws a video with its configured appearance while bound and enabled. Keyboard adjustments and touch gestures save
 * changes to the configuration, which the video follows once storage reports them.
 */
export class VideoAppearanceController {
    private readonly _video: HTMLVideoElement;
    private readonly _options: VideoAppearanceControllerOptions;
    private readonly _zoomIndicator: ZoomIndicator;
    private _bound = false;
    private _enabled = false;
    private _active = false;
    private _stored?: VideoAppearance;
    // Drawn from the start of a touch gesture until the configuration it saved comes back
    private _preview?: VideoAppearance;
    private _appearance = defaultVideoAppearance;
    // Each change starts from the configuration the previous one saved
    private _saves: Promise<void> = Promise.resolve();
    private _unbindGestures?: () => void;

    constructor(video: HTMLVideoElement, options: VideoAppearanceControllerOptions) {
        this._video = video;
        this._options = options;
        this._zoomIndicator = new ZoomIndicator(video, {
            parent: options.parent,
            zIndex: options.zIndex,
            topOverlays: options.topOverlays,
        });
    }

    /** How the video is currently drawn. */
    get appearance(): VideoAppearance {
        return this._appearance;
    }

    /** Keeps overlays such as the zoom indicator out of screenshots that should show only the video. */
    setForceHide(forceHide: boolean) {
        this._zoomIndicator.setForceHide(forceHide);
    }

    /** The configured appearance is drawn, and gestures change it, only while enabled. */
    setEnabled(enabled: boolean) {
        if (this._enabled === enabled) return;
        this._enabled = enabled;
        this._draw();
    }

    bind() {
        if (this._bound) return;
        this._bound = true;
        this._unbindGestures = bindVideoAppearanceGestures(this._video, {
            enabled: () => this._enabled,
            appearance: () => this._appearance,
            onPreview: (appearance) => {
                const zoomChanged = appearance.zoom !== this._appearance.zoom;
                this._preview = appearance;
                this._draw();
                if (zoomChanged) this._zoomIndicator.show(appearance.zoom, { persist: true });
            },
            onCommit: (appearance) => {
                this._zoomIndicator.release();
                this._save(() => appearance);
            },
        });
        this._draw();
    }

    unbind() {
        if (!this._bound) return;
        this._bound = false;
        this._unbindGestures?.();
        this._unbindGestures = undefined;
        this._preview = undefined;
        this._draw();
    }

    /** Follows the configured appearance as storage reports it, whether this controller or another saved it. */
    storedChanged(stored: VideoAppearance | undefined) {
        this._stored = stored;

        if (this._preview && videoAppearancesEqual(this._preview, stored ?? defaultVideoAppearance)) {
            this._preview = undefined;
        }

        this._draw();
    }

    /** Saves the adjusted appearance to the configuration. */
    adjust(adjustment: VideoAppearanceAdjustment) {
        this._save((current) => adjustedVideoAppearance(current, adjustment), {
            showZoomAtLimit: adjustment === 'zoomIn' || adjustment === 'zoomOut',
        });
    }

    private _save(
        change: (current: VideoAppearance) => VideoAppearance,
        options?: { readonly showZoomAtLimit?: boolean }
    ) {
        this._saves = this._saves
            .then(() => this._saveChange(change))
            .then(
                (saved) => {
                    if (!saved) {
                        // Nothing comes back to replace the gesture's appearance
                        this._endPreview();
                        if (options?.showZoomAtLimit && this._active) this._zoomIndicator.show(this._appearance.zoom);
                    }
                },
                (error) => {
                    this._endPreview();
                    asbError('video/appearance', 'Failed to save the video appearance:', error);
                }
            );
    }

    /** Returns whether the change was saved, which it is not when it leaves the configuration as it was. */
    private async _saveChange(change: (current: VideoAppearance) => VideoAppearance) {
        const { store } = this._options;
        const current = (await store.load()) ?? defaultVideoAppearance;
        const changed = change(current);
        if (videoAppearancesEqual(changed, current)) return false;
        await store.save(changed);
        return true;
    }

    private _endPreview() {
        if (!this._preview) return;
        this._preview = undefined;
        this._draw();
    }

    private _draw() {
        const wasActive = this._active;
        const previousZoom = this._appearance.zoom;
        const active = this._bound && this._enabled;
        const appearance = active ? (this._preview ?? this._stored ?? defaultVideoAppearance) : undefined;
        applyVideoAppearance(this._video, appearance);
        this._active = active;
        this._appearance = appearance ?? defaultVideoAppearance;

        if (!active) {
            this._zoomIndicator.hide();
        } else if (wasActive && !this._preview && this._appearance.zoom !== previousZoom) {
            this._zoomIndicator.show(this._appearance.zoom);
        }

        this._options.onAppearanceChange();
    }
}
