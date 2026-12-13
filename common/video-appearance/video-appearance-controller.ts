import type { VideoAppearance, VideoAppearanceAdjustment } from '@project/common/video-appearance';
import {
    adjustedVideoAppearance,
    applyVideoAppearance,
    defaultVideoAppearance,
    storedVideoAppearance,
    videoAppearancesEqual,
} from '@project/common/video-appearance';
import { bindVideoAppearanceGestures } from '@project/common/video-appearance/gestures';
import { asbError } from '@project/common/util/log';

/** Where a video's appearance is configured: the app's settings, or a page's configuration in the extension. */
export interface VideoAppearanceStore {
    /** Reads the configured appearance, including what earlier saves changed. */
    load(): Promise<Partial<VideoAppearance> | undefined>;
    /** Saves the configured appearance, which the controller draws once storage reports it through storedChanged. */
    save(appearance: VideoAppearance): Promise<void>;
}

interface VideoAppearanceControllerOptions {
    readonly store: VideoAppearanceStore;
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
    private _bound = false;
    private _enabled = false;
    private _stored?: Partial<VideoAppearance>;
    // Drawn from the start of a touch gesture until the configuration it saved comes back
    private _preview?: VideoAppearance;
    private _appearance = defaultVideoAppearance;
    // Each change starts from the configuration the previous one saved
    private _saves: Promise<void> = Promise.resolve();
    private _unbindGestures?: () => void;

    constructor(video: HTMLVideoElement, options: VideoAppearanceControllerOptions) {
        this._video = video;
        this._options = options;
    }

    /** How the video is currently drawn. */
    get appearance(): VideoAppearance {
        return this._appearance;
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
                this._preview = appearance;
                this._draw();
            },
            onCommit: (appearance) => this._save(() => appearance),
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
    storedChanged(stored: Partial<VideoAppearance> | undefined) {
        this._stored = stored;

        if (this._preview && videoAppearancesEqual(this._preview, storedVideoAppearance(stored))) {
            this._preview = undefined;
        }

        this._draw();
    }

    /** Saves the adjusted appearance to the configuration. */
    adjust(adjustment: VideoAppearanceAdjustment) {
        this._save((current) => adjustedVideoAppearance(current, adjustment));
    }

    private _save(change: (current: VideoAppearance) => VideoAppearance) {
        this._saves = this._saves
            .then(() => this._saveChange(change))
            .then(
                (saved) => {
                    // Nothing comes back to replace the gesture's appearance
                    if (!saved) this._endPreview();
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
        const current = storedVideoAppearance(await store.load());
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
        const appearance =
            this._bound && this._enabled ? (this._preview ?? storedVideoAppearance(this._stored)) : undefined;
        applyVideoAppearance(this._video, appearance);
        this._appearance = appearance ?? defaultVideoAppearance;
        this._options.onAppearanceChange();
    }
}
