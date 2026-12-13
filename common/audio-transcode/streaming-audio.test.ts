/** @vitest-environment node */
import { afterEach, expect, it } from 'vitest';
import { audioBufferedRangeAt, supportsStreamingAudio } from '@project/common/audio-transcode/streaming-audio';
import { webmOpusMimeType } from '@project/common/audio-transcode/webm-audio';

const ranges = (entries: [number, number][]): TimeRanges => ({
    length: entries.length,
    start: (index) => entries[index][0],
    end: (index) => entries[index][1],
});

afterEach(() => {
    delete (globalThis as { MediaSource?: unknown }).MediaSource;
    delete (globalThis as { ManagedMediaSource?: unknown }).ManagedMediaSource;
});

it('resolves the buffered range covering the current playback position', () => {
    expect(audioBufferedRangeAt(ranges([]), 0)).toEqual({ start: 0, end: 0 });
    expect(
        audioBufferedRangeAt(
            ranges([
                [4, 10],
                [60, 80],
            ]),
            5
        )
    ).toEqual({ start: 4_000, end: 10_000 });
    expect(
        audioBufferedRangeAt(
            ranges([
                [4, 10],
                [60, 80],
            ]),
            65
        )
    ).toEqual({ start: 60_000, end: 80_000 });
    expect(
        audioBufferedRangeAt(
            ranges([
                [4, 10],
                [60, 80],
            ]),
            30
        )
    ).toEqual({ start: 0, end: 0 });
});

it('supports WebM/Opus via MediaSource or ManagedMediaSource', () => {
    expect(supportsStreamingAudio()).toBe(false);

    Object.defineProperty(globalThis, 'ManagedMediaSource', {
        value: { isTypeSupported: (mime: string) => mime === webmOpusMimeType },
        configurable: true,
    });
    expect(supportsStreamingAudio()).toBe(true);

    Object.defineProperty(globalThis, 'MediaSource', {
        value: { isTypeSupported: (mime: string) => mime === webmOpusMimeType },
        configurable: true,
    });
    expect(supportsStreamingAudio()).toBe(true);

    Object.defineProperty(globalThis, 'MediaSource', {
        value: { isTypeSupported: () => false },
        configurable: true,
    });
    expect(supportsStreamingAudio()).toBe(false);
});
