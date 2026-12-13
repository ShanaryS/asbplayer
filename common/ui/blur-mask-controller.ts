import type { BlurMaskGeometry } from '@project/common/ui/blur-mask';
import { BlurMask } from '@project/common/ui/blur-mask';
import type { VideoAppearance } from '@project/common/video-appearance';
import { observeLayout, visiblePictureRect } from '@project/common/video-appearance';

const layoutPollingIntervalMs = 1000; // Catches layout changes that no event reports, such as the page moving the video

interface BlurMaskControllerOptions {
    /** How the video is drawn, which decides where its picture is. */
    readonly appearance: () => VideoAppearance;
    /** The element the mask joins, which decides what it is drawn over and beneath, or the document body if none. */
    readonly parent: () => HTMLElement | undefined;
    /** Stacks the mask within its parent. */
    readonly zIndex: number;
    /** Called after the mask is shown or hidden. */
    readonly onVisibleChange: () => void;
}

interface ShownMask {
    readonly frame: HTMLDivElement;
    readonly mask: BlurMask;
    readonly stopObservingLayout: () => void;
    readonly layoutInterval: ReturnType<typeof setInterval>;
}

/**
 * Shows a draggable, resizable blur over a video's visible picture, for example to hide subtitles burned into it. The
 * mask keeps its place on the picture while hidden.
 */
export class BlurMaskController {
    private readonly _video: HTMLVideoElement;
    private readonly _options: BlurMaskControllerOptions;
    private _shown?: ShownMask;
    private _geometry?: BlurMaskGeometry;
    private _forceHide = false;

    constructor(video: HTMLVideoElement, options: BlurMaskControllerOptions) {
        this._video = video;
        this._options = options;
    }

    /** Keeps the mask out of screenshots that should show only the video. */
    setForceHide(forceHide: boolean) {
        this._forceHide = forceHide;
        this.layout();
    }

    /** Whether the mask is shown. It stays shown while kept out of a screenshot or while the video is out of view. */
    get visible() {
        return this._shown !== undefined;
    }

    toggle() {
        if (this._shown) {
            this.hide();
        } else {
            this._show();
        }
    }

    hide() {
        const shown = this._shown;
        if (!shown) return;
        this._shown = undefined;
        this._geometry = shown.mask.geometry;
        shown.stopObservingLayout();
        clearInterval(shown.layoutInterval);
        shown.mask.dispose();
        shown.frame.remove();
        this._options.onVisibleChange();
    }

    private _show() {
        if (this._shown) return;
        const frame = document.createElement('div');
        frame.style.setProperty('position', 'fixed', 'important');
        frame.style.setProperty('z-index', String(this._options.zIndex), 'important');
        frame.style.setProperty('pointer-events', 'none', 'important');
        frame.style.setProperty('margin', '0', 'important');
        frame.style.setProperty('padding', '0', 'important');
        frame.style.setProperty('border', 'none', 'important');
        frame.style.setProperty('box-sizing', 'border-box', 'important');
        this._shown = {
            frame,
            mask: new BlurMask(frame, this._geometry),
            stopObservingLayout: observeLayout([this._video], this.layout),
            layoutInterval: setInterval(this.layout, layoutPollingIntervalMs),
        };
        this.layout();
        this._options.onVisibleChange();
    }

    /** Fits the mask's frame to the video's visible picture, moving it to where it can be seen if needed. */
    readonly layout = () => {
        const shown = this._shown;
        if (!shown) return;
        const { frame } = shown;
        const parent = this._options.parent() ?? document.body;

        if (frame.parentElement !== parent) {
            parent.appendChild(frame);
        }

        const picture = visiblePictureRect(this._video, this._options.appearance());
        const visible = !this._forceHide && this._video.isConnected && picture.width > 0 && picture.height > 0;
        frame.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
        if (!visible) return;

        frame.style.setProperty('width', `${picture.width}px`, 'important');
        frame.style.setProperty('height', `${picture.height}px`, 'important');
        this._place(frame, picture.left, picture.top);
    };

    // An ancestor with a transform or filter places fixed elements relative to itself instead of the viewport, so
    // correct for wherever the frame actually lands
    private _place(frame: HTMLElement, left: number, top: number) {
        frame.style.setProperty('left', `${left}px`, 'important');
        frame.style.setProperty('top', `${top}px`, 'important');
        const placed = frame.getBoundingClientRect();
        const dx = left - placed.left;
        const dy = top - placed.top;

        if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
            frame.style.setProperty('left', `${left + dx}px`, 'important');
            frame.style.setProperty('top', `${top + dy}px`, 'important');
        }
    }
}
