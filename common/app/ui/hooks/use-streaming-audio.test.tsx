import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { useStreamingAudio } from '@project/common/app/ui/hooks/use-streaming-audio';
import type { AudioTranscodeHost, OnDemandAudioStream } from '@project/common/audio-transcode';
import type { TranscodedAudioPayload } from '@project/common';
import type { MediaBufferedRange } from '@project/common/audio-transcode/media-source-window';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource extends EventTarget {
    static isTypeSupported = () => true;
    readyState = 'closed';
}

let root: Root;
let container: HTMLDivElement;
let created: MediaSource[];
let released: string[];
let buffered: (MediaBufferedRange | undefined)[];
let audioElement: HTMLAudioElement;
const originalMediaSource = Object.getOwnPropertyDescriptor(globalThis, 'MediaSource');

const makeStream = (): OnDemandAudioStream & { disposed: boolean } => ({
    durationSec: 60,
    mimeType: 'audio/webm; codecs="opus"',
    initSegment: new Uint8Array([1, 2, 3, 4]).buffer,
    disposed: false,
    readChunk: vi.fn(async () => ({ start: 0, end: 2, eof: true, data: new ArrayBuffer(0) })),
    seek: vi.fn(async () => {}),
    dispose() {
        this.disposed = true;
    },
});

const Harness = ({ conversion, host }: { conversion: TranscodedAudioPayload; host?: AudioTranscodeHost }) => {
    const url = useStreamingAudio({
        conversion,
        audioElement,
        audioTranscodeHost: host,
        onBuffered: (range) => buffered.push(range),
        onError: (error) => {
            throw error;
        },
    });
    return <output>{url}</output>;
};

const onDemand = (conversionId = 1): TranscodedAudioPayload => ({
    state: 'on-demand',
    conversionId,
    file: new File(['media'], 'video.mkv'),
    fileId: `file-${conversionId}`,
    trackIndex: 0,
    clipKey: `clip-${conversionId}`,
    required: true,
});

const url = () => container.querySelector('output')!.textContent;

beforeEach(() => {
    root = createRoot((container = document.createElement('div')));
    audioElement = document.createElement('audio');
    created = [];
    released = [];
    buffered = [];
    Object.defineProperty(globalThis, 'MediaSource', { value: FakeSource, configurable: true });
    URL.createObjectURL = vi.fn((value: MediaSource) => {
        created.push(value);
        return `blob:audio-${created.length}`;
    });
    URL.revokeObjectURL = vi.fn((u: string) => released.push(u));
});

afterEach(async () => {
    await act(async () => root.unmount());
    if (originalMediaSource) Object.defineProperty(globalThis, 'MediaSource', originalMediaSource);
    else delete (globalThis as { MediaSource?: unknown }).MediaSource;
    vi.restoreAllMocks();
});

it('opens an on-demand MediaSource window and disposes both stream and URL when idle or replaced', async () => {
    const streams = [makeStream(), makeStream()];
    let index = 0;
    const host: AudioTranscodeHost = {
        supportsAudioPlayback: () => true,
        openAudioStream: vi.fn(async () => streams[index++]),
        clipAudio: vi.fn(),
    };

    await act(async () => root.render(<Harness conversion={onDemand(1)} host={host} />));
    expect(url()).toBe('blob:audio-1');
    expect(created[0]).toBeInstanceOf(FakeSource);
    expect(streams[0].disposed).toBe(false);

    await act(async () => root.render(<Harness conversion={onDemand(2)} host={host} />));
    expect(streams[0].disposed).toBe(true);
    expect(released).toEqual(['blob:audio-1']);
    expect(url()).toBe('blob:audio-2');

    await act(async () => root.render(<Harness conversion={{ state: 'idle', required: false }} host={host} />));
    expect(streams[1].disposed).toBe(true);
    expect(released).toEqual(['blob:audio-1', 'blob:audio-2']);
    expect(url()).toBe('');
});
