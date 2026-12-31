import { isMobile } from 'react-device-detect';

/** A rectangle in fractions of the mask's container, so that it keeps its place when the container resizes. */
export interface BlurMaskGeometry {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const handleSize = isMobile ? 18 : 12;
const minWidthPx = 60;
const minHeightPx = 30;
const handlesIdleHideMs = 2000;
const border = '2px dashed rgba(255,255,255,0.35)';

const defaultGeometry: BlurMaskGeometry = { x: 0.15, y: 0.78, width: 0.7, height: 0.14 }; // Where subtitles usually are

const handlePositions: { direction: ResizeDirection; style: Partial<CSSStyleDeclaration> }[] = [
    { direction: 'nw', style: { top: '0', left: '0', cursor: 'nw-resize' } },
    { direction: 'n', style: { top: '0', left: '50%', cursor: 'n-resize' } },
    { direction: 'ne', style: { top: '0', left: '100%', cursor: 'ne-resize' } },
    { direction: 'e', style: { top: '50%', left: '100%', cursor: 'e-resize' } },
    { direction: 'se', style: { top: '100%', left: '100%', cursor: 'se-resize' } },
    { direction: 's', style: { top: '100%', left: '50%', cursor: 's-resize' } },
    { direction: 'sw', style: { top: '100%', left: '0', cursor: 'sw-resize' } },
    { direction: 'w', style: { top: '50%', left: '0', cursor: 'w-resize' } },
];

interface Interaction {
    readonly pointerId: number;
    readonly direction: ResizeDirection | 'move';
    readonly startX: number;
    readonly startY: number;
    readonly startGeometry: BlurMaskGeometry;
    readonly container: DOMRect;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Draggable, resizable blur over part of a container, such as the visible area of a video. Its handles hide while
 * it is idle. Plain DOM, so it works both in the app and over pages the extension runs on.
 */
export class BlurMask {
    readonly element: HTMLDivElement;
    private readonly _handles: HTMLDivElement[];
    private _geometry: BlurMaskGeometry;
    private _interaction?: Interaction;
    private _hideHandlesTimeout?: ReturnType<typeof setTimeout>;

    constructor(container: HTMLElement, geometry: BlurMaskGeometry = defaultGeometry) {
        this._geometry = geometry;
        this.element = document.createElement('div');
        Object.assign(this.element.style, {
            position: 'absolute',
            boxSizing: 'border-box',
            backgroundColor: 'rgba(0,0,0,0.3)',
            backdropFilter: 'blur(8px)',
            borderRadius: '4px',
            userSelect: 'none',
            touchAction: 'none',
            pointerEvents: 'auto',
        });
        this.element.style.setProperty('-webkit-backdrop-filter', 'blur(8px)');
        this._handles = handlePositions.map(({ direction, style }) => {
            const handle = document.createElement('div');
            const along = direction === 'n' || direction === 's';
            const across = direction === 'e' || direction === 'w';
            Object.assign(handle.style, {
                position: 'absolute',
                width: along ? `min(50%, 120px)` : `${handleSize}px`,
                height: across ? `min(50%, 120px)` : `${handleSize}px`,
                transform: 'translate(-50%, -50%)',
                background: 'rgba(255,255,255,0.7)',
                borderRadius: '2px',
                touchAction: 'none',
                ...style,
            });
            handle.addEventListener('pointerdown', (event) => this._startInteraction(event, direction));
            this.element.appendChild(handle);
            return handle;
        });
        this.element.addEventListener('pointerdown', (event) => this._startInteraction(event, 'move'));
        // Keeps interaction with the mask from reaching whatever is beneath it, such as page-level subtitle swipes or
        // a player that toggles playback on click. Preventing pointerdown already suppresses mousedown and mouseup.
        this.element.addEventListener('touchstart', (event) => event.stopPropagation());
        this.element.addEventListener('dblclick', (event) => event.stopPropagation());
        this.element.addEventListener('click', (event) => {
            event.stopPropagation();
            this._showHandles();
        });
        window.addEventListener('pointermove', this._handlePointerMove);
        window.addEventListener('pointerup', this._handlePointerUp);
        window.addEventListener('pointercancel', this._handlePointerUp);
        window.addEventListener('pointerdown', this._handleWindowPointerDown);
        this._render();
        this._showHandles();
        container.appendChild(this.element);
    }

    get geometry() {
        return this._geometry;
    }

    dispose() {
        window.removeEventListener('pointermove', this._handlePointerMove);
        window.removeEventListener('pointerup', this._handlePointerUp);
        window.removeEventListener('pointercancel', this._handlePointerUp);
        window.removeEventListener('pointerdown', this._handleWindowPointerDown);
        clearTimeout(this._hideHandlesTimeout);
        this.element.remove();
    }

    private _startInteraction(event: PointerEvent, direction: ResizeDirection | 'move') {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (this._interaction || !this.element.parentElement) return;
        event.preventDefault();
        event.stopPropagation();
        (event.currentTarget as Element | null)?.setPointerCapture?.(event.pointerId);
        this._interaction = {
            pointerId: event.pointerId,
            direction,
            startX: event.clientX,
            startY: event.clientY,
            startGeometry: this._geometry,
            container: this.element.parentElement.getBoundingClientRect(),
        };
        this._showHandles();
    }

    private readonly _handlePointerMove = (event: PointerEvent) => {
        const interaction = this._interaction;
        if (interaction?.pointerId !== event.pointerId) return;
        const { container, startGeometry: start, direction } = interaction;
        if (container.width <= 0 || container.height <= 0) return;
        const dx = (event.clientX - interaction.startX) / container.width;
        const dy = (event.clientY - interaction.startY) / container.height;

        if (direction === 'move') {
            this._geometry = {
                ...start,
                x: clamp(start.x + dx, 0, 1 - start.width),
                y: clamp(start.y + dy, 0, 1 - start.height),
            };
        } else {
            const minWidth = Math.min(1, minWidthPx / container.width);
            const minHeight = Math.min(1, minHeightPx / container.height);
            let left = start.x;
            let top = start.y;
            let right = start.x + start.width;
            let bottom = start.y + start.height;
            if (direction.includes('w')) left = clamp(left + dx, 0, right - minWidth);
            if (direction.includes('e')) right = clamp(right + dx, left + minWidth, 1);
            if (direction.includes('n')) top = clamp(top + dy, 0, bottom - minHeight);
            if (direction.includes('s')) bottom = clamp(bottom + dy, top + minHeight, 1);
            this._geometry = { x: left, y: top, width: right - left, height: bottom - top };
        }

        this._render();
    };

    private readonly _handlePointerUp = (event: PointerEvent) => {
        if (this._interaction?.pointerId !== event.pointerId) return;
        this._interaction = undefined;
        this._showHandles();
    };

    private readonly _handleWindowPointerDown = (event: PointerEvent) => {
        if (event.target instanceof Node && this.element.contains(event.target)) return;
        clearTimeout(this._hideHandlesTimeout);
        this._setHandlesVisible(false);
    };

    // Shows the handles, then hides them once the mask has been idle for a while
    private readonly _showHandles = () => {
        this._setHandlesVisible(true);
        clearTimeout(this._hideHandlesTimeout);
        this._hideHandlesTimeout = setTimeout(() => {
            if (!this._interaction) this._setHandlesVisible(false);
        }, handlesIdleHideMs);
    };

    private _setHandlesVisible(visible: boolean) {
        this.element.style.border = visible ? border : 'none';
        this.element.style.cursor = visible ? 'move' : 'default';

        for (const handle of this._handles) {
            handle.style.display = visible ? '' : 'none';
        }
    }

    private _render() {
        const { x, y, width, height } = this._geometry;
        Object.assign(this.element.style, {
            left: `${x * 100}%`,
            top: `${y * 100}%`,
            width: `${width * 100}%`,
            height: `${height * 100}%`,
        });
    }
}
