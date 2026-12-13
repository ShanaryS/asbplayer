/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    bufferedRangeContaining,
    combinedBufferedRange,
    createMediaSourceWindow,
    preferredMediaSource,
} from '@project/common/audio-transcode/media-source-window';

class FakeTimeRanges {
    constructor(private readonly ranges: [number, number][] = []) {}
    get length() {
        return this.ranges.length;
    }
    start(index: number) {
        return this.ranges[index][0];
    }
    end(index: number) {
        return this.ranges[index][1];
    }
}

class FakeSourceBuffer extends EventTarget {
    updating = false;
    ranges: [number, number][] = [];
    appended: ArrayBuffer[] = [];
    removed: [number, number][] = [];
    aborted = 0;
    nextAppendThrowsQuota = false;

    get buffered(): TimeRanges {
        return new FakeTimeRanges(this.ranges);
    }

    appendBuffer(data: ArrayBuffer) {
        if (this.nextAppendThrowsQuota) {
            this.nextAppendThrowsQuota = false;
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        this.appended.push(data);
        const view = new DataView(data);
        // Test chunks encode [startSec, endSec] as two Float64s; init segment has byteLength 4.
        if (data.byteLength === 16) {
            const start = view.getFloat64(0);
            const end = view.getFloat64(8);
            this.mergeRange(start, end);
        }
        queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    }

    remove(start: number, end: number) {
        this.removed.push([start, end]);
        this.ranges = this.ranges.flatMap(([s, e]): [number, number][] => {
            if (e <= start || s >= end) return [[s, e]];
            const kept: [number, number][] = [];
            if (s < start) kept.push([s, start]);
            if (e > end) kept.push([end, e]);
            return kept;
        });
        queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    }

    abort() {
        this.aborted++;
    }

    private mergeRange(start: number, end: number) {
        this.ranges.push([start, end]);
        this.ranges.sort((a, b) => a[0] - b[0]);
        const merged: [number, number][] = [];
        for (const [s, e] of this.ranges) {
            const last = merged.at(-1);
            if (last && s <= last[1] + 0.15) last[1] = Math.max(last[1], e);
            else merged.push([s, e]);
        }
        this.ranges = merged;
    }
}

class FakeMediaSource extends EventTarget {
    static supportedTypes = new Set<string>(['audio/webm; codecs="opus"', 'audio/mp4; codecs="mp4a.40.2"']);
    static isTypeSupported(mimeType: string) {
        return this.supportedTypes.has(mimeType);
    }
    static instances: FakeMediaSource[] = [];

    readyState: ReadyState = 'closed';
    duration = NaN;
    streaming = true;
    ended = false;
    sourceBuffer?: FakeSourceBuffer;

    constructor() {
        super();
        FakeMediaSource.instances.push(this);
    }

    addSourceBuffer() {
        this.sourceBuffer = new FakeSourceBuffer();
        return this.sourceBuffer as unknown as SourceBuffer;
    }

    endOfStream() {
        this.ended = true;
        this.readyState = 'ended';
    }

    open() {
        this.readyState = 'open';
        this.dispatchEvent(new Event('sourceopen'));
    }
}

class FakeMediaElement extends EventTarget {
    currentTime = 0;
    disableRemotePlayback?: boolean;
}

const makeChunk = (start: number, end: number) => {
    const buffer = new ArrayBuffer(16);
    const view = new DataView(buffer);
    view.setFloat64(0, start);
    view.setFloat64(8, end);
    return buffer;
};

const flushMicrotasks = async (turns = 12) => {
    for (let i = 0; i < turns; ++i) await Promise.resolve();
};

const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
    FakeMediaSource.instances = [];
    vi.useFakeTimers();
    URL.createObjectURL = vi.fn(() => 'blob:ms-test');
    URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
    vi.useRealTimers();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    for (const name of ['MediaSource', 'ManagedMediaSource']) {
        const original = originalGlobals[name];
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
    }
});

describe('preferredMediaSource', () => {
    it('prefers MediaSource over ManagedMediaSource when both exist', () => {
        class FakeMms extends FakeMediaSource {}
        Object.assign(globalThis, { MediaSource: FakeMediaSource, ManagedMediaSource: FakeMms });
        expect(preferredMediaSource()).toEqual({ ctor: FakeMediaSource, isManaged: false });
    });

    it('falls back to ManagedMediaSource on iPhone when MediaSource is absent', () => {
        Reflect.deleteProperty(globalThis, 'MediaSource');
        Object.assign(globalThis, { ManagedMediaSource: FakeMediaSource });
        expect(preferredMediaSource()).toEqual({ ctor: FakeMediaSource, isManaged: true });
    });
});

describe('bufferedRangeContaining', () => {
    it('finds the range covering a timestamp and returns undefined for gaps', () => {
        const ranges = new FakeTimeRanges([
            [0, 10],
            [600, 630],
        ]) as unknown as TimeRanges;
        expect(bufferedRangeContaining(ranges, 5)).toEqual({ start: 0, end: 10 });
        expect(bufferedRangeContaining(ranges, 610)).toEqual({ start: 600, end: 630 });
        expect(bufferedRangeContaining(ranges, 300)).toBeUndefined();
    });
});

describe('createMediaSourceWindow', () => {
    it('sets disableRemotePlayback on ManagedMediaSource, fills ahead window, evicts behind, and seeks on jump', async () => {
        Reflect.deleteProperty(globalThis, 'MediaSource');
        Object.assign(globalThis, { ManagedMediaSource: FakeMediaSource });

        const element = new FakeMediaElement();
        let cursor = 0;
        const seeks: number[] = [];
        const onError = vi.fn();

        const windowController = createMediaSourceWindow({
            element: element as unknown as HTMLMediaElement,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            durationSec: 1000,
            initSegment: new ArrayBuffer(4),
            behindSec: 10,
            aheadSec: 20,
            logCategory: 'test/ms',
            readChunk: async () => {
                const start = cursor;
                const end = Math.min(1000, cursor + 10);
                cursor = end;
                return { start, end, eof: end >= 1000, data: makeChunk(start, end) };
            },
            seekTo: async (targetSec) => {
                seeks.push(targetSec);
                cursor = targetSec;
            },
            onError,
        });

        expect(windowController.isManaged).toBe(true);
        expect(element.disableRemotePlayback).toBe(true);

        const ms = FakeMediaSource.instances[0];
        ms.open();
        await flushMicrotasks(25);

        expect(ms.duration).toBe(1000);
        // Should have buffered [0..20] without reading all the way to 1000s.
        expect(ms.sourceBuffer!.ranges).toEqual([[0, 20]]);

        // Seek to an unbuffered timestamp 600s -> clears stale range, calls seekTo(600), buffers [600..620].
        element.currentTime = 600;
        element.dispatchEvent(new Event('seeking'));
        await flushMicrotasks(30);

        expect(seeks).toContain(600);
        expect(ms.sourceBuffer!.ranges).toEqual([[600, 620]]);

        // Advance playback to 616s (past behindSec + 5s hysteresis) -> behind eviction trims < 606s, fills up to 636s.
        element.currentTime = 616;
        element.dispatchEvent(new Event('timeupdate'));
        await flushMicrotasks(30);

        expect(ms.sourceBuffer!.ranges[0][0]).toBeGreaterThanOrEqual(606);
        expect(ms.sourceBuffer!.ranges[0][1]).toBeGreaterThanOrEqual(636);
        expect(onError).not.toHaveBeenCalled();

        windowController.dispose();
    });

    it('follows PlaybackEngine buffer plans to skip condensed gaps, keep repeat ranges pinned, and report contiguous seek-bar bounds', async () => {
        Object.assign(globalThis, { MediaSource: FakeMediaSource });
        const element = new FakeMediaElement();
        let cursor = 0;
        const seeks: number[] = [];
        const bufferedReports: { readonly start: number; readonly end: number }[] = [];
        let mode: 'condensed' | 'repeat' = 'condensed';

        const windowController = createMediaSourceWindow({
            element: element as unknown as HTMLMediaElement,
            mimeType: 'audio/webm; codecs="opus"',
            durationSec: 200,
            initSegment: new ArrayBuffer(4),
            behindSec: 10,
            aheadSec: 20,
            minGapSkipSec: 3,
            logCategory: 'test/ms',
            readChunk: async () => {
                const start = cursor;
                const end = Math.min(200, cursor + 5);
                cursor = end;
                return { start, end, eof: end >= 200, data: makeChunk(start, end) };
            },
            seekTo: async (targetSec) => {
                seeks.push(targetSec);
                cursor = targetSec;
            },
            getBufferPlan: () =>
                mode === 'condensed'
                    ? {
                          keepBehindSec: 0,
                          aheadSpans: [
                              { startSec: 0, endSec: 5 },
                              { startSec: 60, endSec: 70 },
                          ],
                      }
                    : {
                          keepBehindSec: 0,
                          aheadSpans: [{ startSec: 0, endSec: 5 }],
                      },
            onBuffered: (range) => bufferedReports.push(range),
            onError: vi.fn(),
        });

        const ms = FakeMediaSource.instances[0];
        ms.open();
        await flushMicrotasks(40);

        // Skipped [5..60] without clearing [0..5], buffered [60..70], and reported contiguous [0..70s] for the seek bar.
        expect(seeks).toContain(60);
        expect(ms.sourceBuffer!.ranges).toEqual([
            [0, 5],
            [60, 70],
        ]);
        expect(bufferedReports[bufferedReports.length - 1]).toEqual({ start: 0, end: 70_000 });

        // Switch to repeat mode pinned at keepBehindSec=0: even if currentTime advances past behindSec, 0s is kept.
        mode = 'repeat';
        element.currentTime = 4;
        element.dispatchEvent(new Event('timeupdate'));
        await flushMicrotasks(20);
        expect(ms.sourceBuffer!.ranges[0][0]).toBe(0);

        windowController.dispose();
    });
});

describe('combinedBufferedRange', () => {
    it('returns the single active stream range or the overlapping minimum when both are active', () => {
        expect(
            combinedBufferedRange(false, { start: 0, end: 10_000 }, false, { start: 0, end: 20_000 })
        ).toBeUndefined();
        expect(combinedBufferedRange(true, { start: 0, end: 10_000 }, false, undefined)).toEqual({
            start: 0,
            end: 10_000,
        });
        expect(combinedBufferedRange(false, undefined, true, { start: 5_000, end: 30_000 })).toEqual({
            start: 5_000,
            end: 30_000,
        });
        expect(combinedBufferedRange(true, { start: 0, end: 12_000 }, true, { start: 0, end: 30_000 })).toEqual({
            start: 0,
            end: 12_000,
        });
        expect(combinedBufferedRange(true, { start: 2_000, end: 30_000 }, true, { start: 0, end: 8_000 })).toEqual({
            start: 2_000,
            end: 8_000,
        });
        expect(combinedBufferedRange(true, { start: 0, end: 30_000 }, true, undefined)).toEqual({ start: 0, end: 0 });
        expect(combinedBufferedRange(true, { start: 0, end: 10_000 }, true, { start: 60_000, end: 70_000 })).toEqual({
            start: 60_000,
            end: 60_000,
        });
    });
});
