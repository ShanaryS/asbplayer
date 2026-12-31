import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import VideoAppearanceFields from '@project/common/ui/components/VideoAppearanceFields';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (locKey: string) => locKey }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const renderFields = (appearance: VideoAppearance, onChange: (appearance: VideoAppearance) => void) => {
    act(() =>
        root.render(
            <ThemeProvider theme={createTheme()}>
                <VideoAppearanceFields appearance={appearance} onChange={onChange} />
            </ThemeProvider>
        )
    );
    return Array.from(container.querySelectorAll<HTMLInputElement>('input[type="range"]'));
};

describe('VideoAppearanceFields', () => {
    it('maps the zoom slider across 1x-3x in 5% steps and 3x-8x in 10% steps using compact labels', () => {
        const onChange = vi.fn();
        // Sliders are ordered: brightness, contrast, saturation, zoom, positionX, positionY
        const zoomSlider = renderFields(defaultVideoAppearance, onChange)[3];
        expect(zoomSlider.min).toBe('0');
        expect(zoomSlider.max).toBe('90');
        expect(zoomSlider.value).toBe('0');
        expect(zoomSlider.getAttribute('aria-valuenow')).toBe('100');
        expect(zoomSlider.getAttribute('aria-valuetext')).toBe('1.0×');

        // Position 40 is the 3x split; position 90 is 8x
        renderFields({ ...defaultVideoAppearance, zoom: 300 }, onChange);
        expect(zoomSlider.value).toBe('40');
        expect(zoomSlider.getAttribute('aria-valuenow')).toBe('300');
        expect(zoomSlider.getAttribute('aria-valuetext')).toBe('3.0×');

        renderFields({ ...defaultVideoAppearance, zoom: 800 }, onChange);
        expect(zoomSlider.value).toBe('90');
        expect(zoomSlider.getAttribute('aria-valuenow')).toBe('800');
        expect(zoomSlider.getAttribute('aria-valuetext')).toBe('8.0×');

        // Moving the slider to position 50 commits 400% (300 + 10 * 10)
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        act(() => {
            setValue.call(zoomSlider, '50');
            zoomSlider.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(onChange).toHaveBeenLastCalledWith({ ...defaultVideoAppearance, zoom: 400 });
    });
});
