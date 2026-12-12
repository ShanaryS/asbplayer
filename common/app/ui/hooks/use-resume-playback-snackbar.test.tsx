import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { TranscodedAudioPayload } from '@project/common';
import { useResumePlaybackSnackbar } from '@project/common/app/ui/hooks/use-resume-playback-snackbar';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Props {
    conversion: TranscodedAudioPayload;
    onDismiss: () => void;
    subtitlesReady: boolean;
    blocked: boolean;
}

const Harness = ({ conversion, onDismiss, subtitlesReady, blocked }: Props) => {
    const [position, setPosition] = useState<number | undefined>(600_000);
    const snackbar = useResumePlaybackSnackbar({
        position,
        conversion,
        subtitlesReady,
        blocked,
        onDismiss: () => {
            setPosition(undefined);
            onDismiss();
        },
    });
    return (
        <button
            data-open={snackbar.open}
            data-position={position}
            onClick={snackbar.close}
            onMouseEnter={snackbar.onMouseEnter}
            onMouseLeave={snackbar.onMouseLeave}
        />
    );
};

let root: Root;
let container: HTMLDivElement;
let onDismiss: Mock;
const onDemand = (conversionId = 1): TranscodedAudioPayload => ({
    state: 'on-demand',
    conversionId,
    file: new File(['media'], 'video.mkv'),
    fileId: 'video-1',
    trackIndex: 0,
    clipKey: `clip-${conversionId}`,
    required: true,
});
const render = async (
    conversion: TranscodedAudioPayload = { state: 'pending', required: true },
    subtitlesReady = true,
    blocked = false
) => {
    await act(async () =>
        root.render(
            <Harness conversion={conversion} onDismiss={onDismiss} subtitlesReady={subtitlesReady} blocked={blocked} />
        )
    );
};
const advance = async (ms: number) => {
    await act(async () => vi.advanceTimersByTimeAsync(ms));
};
const button = () => container.querySelector('button')!;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onDismiss = vi.fn();
});
afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
});

it('retains a timed-out resume offer while audio is pending and reopens when on-demand audio is ready', async () => {
    await render({ state: 'pending', required: true });
    await advance(6_000);
    expect(button().dataset.open).toBe('false');
    expect(onDismiss).not.toHaveBeenCalled();

    await render(onDemand());
    expect(button().dataset.open).toBe('true');

    await advance(6_000);
    expect(button().dataset.open).toBe('false');
    expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('waits for both on-demand audio and subtitles before dismissing on timeout', async () => {
    await render(onDemand(), false);
    await advance(6_000);
    expect(button().dataset.open).toBe('false');
    expect(onDismiss).not.toHaveBeenCalled();

    await render(onDemand(), true);
    expect(button().dataset.open).toBe('true');

    await advance(6_000);
    expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('hides the snackbar without dismissing while blocked by the picker', async () => {
    await render(onDemand(), true, true);
    expect(button().dataset.open).toBe('false');
    await advance(6_000);
    expect(onDismiss).not.toHaveBeenCalled();

    await render(onDemand(), true, false);
    expect(button().dataset.open).toBe('true');
});
