import type { Rect } from '@project/common/video-appearance/layout';
import { observeLayout, placeFixedElement, visibleElementRect } from '@project/common/video-appearance/layout';
import { formatZoomFactor } from '@project/common/video-appearance/video-appearance';

const hideDelayMs = 2000;
const topInsetPx = 20;
const maxTopInsetFraction = 0.08;
const topOverlayGapPx = 12;
const maxTopOverlayFraction = 0.45; // Ignore full-height overlays (such as fullscreen dialogs) so the badge stays near the top

interface ZoomIndicatorOptions {
    /** The element the indicator joins, or the document body if none. */
    readonly parent: () => HTMLElement | undefined;
    /** Stacks the indicator within its parent. */
    readonly zIndex: number;
    /** Viewport rectangles of top-centered overlays (such as toolbars or statistics) the indicator should sit below. */
    readonly topOverlays: () => readonly Rect[];
}

const topClearanceForOverlays = (videoRect: Rect, overlays: readonly Rect[]): number => {
    const centerX = videoRect.left + videoRect.width / 2;
    const maxBottom = videoRect.top + videoRect.height * maxTopOverlayFraction;
    let clearance = 0;

    for (const overlay of overlays) {
        if (overlay.width <= 0 || overlay.height <= 0) continue;
        if (overlay.left > centerX || overlay.left + overlay.width < centerX) continue;
        const bottom = overlay.top + overlay.height;
        if (bottom <= videoRect.top || bottom > maxBottom) continue;
        clearance = Math.max(clearance, bottom - videoRect.top + topOverlayGapPx);
    }

    return clearance;
};

interface ShownIndicator {
    readonly badge: HTMLDivElement;
    readonly stopObservingLayout: () => void;
    hideTimeout?: ReturnType<typeof setTimeout>;
    persisting: boolean;
}

/**
 * Briefly displays the video's current magnification (e.g. "1.5×") near the top center of the visible video box.
 * Plain DOM so it works identically in the app and over streaming pages, including in fullscreen.
 */
export class ZoomIndicator {
    private readonly _video: HTMLVideoElement;
    private readonly _options: ZoomIndicatorOptions;
    private _shown?: ShownIndicator;
    private _forceHide = false;

    constructor(video: HTMLVideoElement, options: ZoomIndicatorOptions) {
        this._video = video;
        this._options = options;
    }

    /** Keeps the indicator out of screenshots that should show only the video. */
    setForceHide(forceHide: boolean) {
        this._forceHide = forceHide;
        this.layout();
    }

    /** Shows the magnification badge, keeping it open while persist is true or auto-hiding after a short delay. */
    show(zoom: number, options?: { readonly persist?: boolean }) {
        const shown = this._shown ?? this._create();
        shown.badge.textContent = formatZoomFactor(zoom);
        shown.persisting = Boolean(options?.persist);
        clearTimeout(shown.hideTimeout);
        shown.hideTimeout = shown.persisting ? undefined : setTimeout(() => this.hide(), hideDelayMs);
        this.layout();
    }

    /** Starts the auto-hide timer if the indicator is currently pinned open (for example, when a pinch gesture ends). */
    release() {
        const shown = this._shown;
        if (!shown || !shown.persisting) return;
        shown.persisting = false;
        clearTimeout(shown.hideTimeout);
        shown.hideTimeout = setTimeout(() => this.hide(), hideDelayMs);
    }

    hide() {
        const shown = this._shown;
        if (!shown) return;
        this._shown = undefined;
        clearTimeout(shown.hideTimeout);
        shown.stopObservingLayout();
        shown.badge.remove();
    }

    private _create(): ShownIndicator {
        const badge = document.createElement('div');
        const styles: Record<string, string> = {
            position: 'fixed',
            'z-index': String(this._options.zIndex),
            'pointer-events': 'none',
            'user-select': 'none',
            margin: '0',
            border: 'none',
            'box-sizing': 'border-box',
            display: 'inline-flex',
            'align-items': 'center',
            'justify-content': 'center',
            width: 'auto',
            height: 'auto',
            'min-width': '0',
            'max-width': 'none',
            padding: '8px 14px',
            'border-radius': '999px',
            'background-color': 'rgba(0, 0, 0, 0.65)',
            color: '#fff',
            'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            'font-size': '14px',
            'font-weight': '600',
            'line-height': '1',
            'font-variant-numeric': 'tabular-nums',
            'letter-spacing': 'normal',
            'white-space': 'nowrap',
            opacity: '1',
            transform: 'none',
        };
        for (const [property, value] of Object.entries(styles)) badge.style.setProperty(property, value, 'important');

        const shown: ShownIndicator = {
            badge,
            stopObservingLayout: observeLayout([this._video], this.layout),
            persisting: false,
        };
        this._shown = shown;
        return shown;
    }

    readonly layout = () => {
        const shown = this._shown;
        if (!shown) return;
        const { badge } = shown;
        const parent = this._options.parent() ?? document.body;

        if (badge.parentElement !== parent) parent.appendChild(badge);

        const rect = visibleElementRect(this._video);
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(window.innerWidth, rect.right);
        const bottom = Math.min(window.innerHeight, rect.bottom);
        const width = right - left;
        const height = bottom - top;
        const visible = !this._forceHide && this._video.isConnected && width > 0 && height > 0;
        badge.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
        if (!visible) return;

        const badgeRect = badge.getBoundingClientRect();
        const defaultInsetTop = Math.min(topInsetPx, height * maxTopInsetFraction);
        const overlayClearance = topClearanceForOverlays({ left, top, width, height }, this._options.topOverlays());
        const maxInsetTop = Math.max(0, (height - badgeRect.height) / 2);
        const insetTop = Math.min(maxInsetTop, Math.max(defaultInsetTop, overlayClearance));
        placeFixedElement(badge, left + (width - badgeRect.width) / 2, top + insetTop);
    };
}
