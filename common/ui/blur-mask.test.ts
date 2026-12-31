import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlurMask } from '@project/common/ui/blur-mask';

const dispatchPointer = (
    target: EventTarget,
    type: 'pointerdown' | 'pointermove' | 'pointerup',
    { pointerId = 1, pointerType = 'touch', clientX = 0, clientY = 0, button = 0 } = {}
) => {
    const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
    Object.defineProperties(event, {
        pointerId: { value: pointerId },
        pointerType: { value: pointerType },
        clientX: { value: clientX },
        clientY: { value: clientY },
        button: { value: button },
    });
    target.dispatchEvent(event);
};

const drag = (target: EventTarget, from: [number, number], to: [number, number], pointerId = 7) => {
    dispatchPointer(target, 'pointerdown', { pointerId, clientX: from[0], clientY: from[1] });
    dispatchPointer(window, 'pointermove', { pointerId, clientX: to[0], clientY: to[1] });
    dispatchPointer(window, 'pointerup', { pointerId, clientX: to[0], clientY: to[1] });
};

const createMask = () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 500));
    const mask = new BlurMask(container, { x: 0.1, y: 0.5, width: 0.4, height: 0.2 });
    return { container, mask };
};

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

describe('BlurMask', () => {
    it('positions itself in fractions of its container', () => {
        const { mask } = createMask();
        expect(mask.element.style.left).toBe('10%');
        expect(mask.element.style.top).toBe('50%');
        expect(mask.element.style.width).toBe('40%');
        expect(mask.element.style.height).toBe('20%');
    });

    it('drags within its container with touch, without passing touches or clicks to the page', () => {
        const { container, mask } = createMask();
        const onPageEvent = vi.fn();
        for (const type of ['touchstart', 'click', 'dblclick']) container.addEventListener(type, onPageEvent);

        mask.element.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        drag(mask.element, [200, 300], [300, 350]);
        mask.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        mask.element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        expect(mask.geometry).toEqual({ x: 0.2, y: 0.6, width: 0.4, height: 0.2 });

        drag(mask.element, [300, 350], [5000, 5000]);
        expect(mask.geometry).toEqual({ x: 0.6, y: 0.8, width: 0.4, height: 0.2 });
        expect(onPageEvent).not.toHaveBeenCalled();
    });

    it('resizes from a handle, keeping the opposite edges and a minimum size', () => {
        const { mask } = createMask();
        const northWest = mask.element.firstElementChild!;

        drag(northWest, [100, 250], [50, 200]);
        expect(mask.geometry.x).toBeCloseTo(0.05);
        expect(mask.geometry.y).toBeCloseTo(0.4);
        expect(mask.geometry.x + mask.geometry.width).toBeCloseTo(0.5);
        expect(mask.geometry.y + mask.geometry.height).toBeCloseTo(0.7);

        // 60px by 30px is the smallest the mask gets in a 1000px by 500px container
        drag(northWest, [50, 200], [5000, 5000]);
        expect(mask.geometry.width).toBeCloseTo(0.06);
        expect(mask.geometry.height).toBeCloseTo(0.06);
        expect(mask.geometry.x + mask.geometry.width).toBeCloseTo(0.5);
    });

    it('hides its handles when the page is used and removes itself when disposed', () => {
        const { container, mask } = createMask();
        const handle = mask.element.firstElementChild as HTMLElement;
        expect(handle.style.display).toBe('');

        dispatchPointer(document.body, 'pointerdown', { pointerId: 2 });
        expect(handle.style.display).toBe('none');

        mask.element.click();
        expect(handle.style.display).toBe('');

        mask.dispose();
        expect(container.childElementCount).toBe(0);
    });
});
