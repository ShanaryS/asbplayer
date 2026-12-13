import { asbError, asbTrace } from '@project/common/util/log';

export interface MediaSourceConstructor {
    new (): MediaSource;
    isTypeSupported(mimeType: string): boolean;
}

export interface ManagedMediaSourceLike extends MediaSource {
    readonly streaming?: boolean;
}

export interface MediaSourceWindowChunk {
    readonly start: number;
    readonly end: number;
    readonly eof: boolean;
    readonly data: ArrayBuffer;
}

export interface MediaBufferSpan {
    readonly startSec: number;
    readonly endSec: number;
}

export interface MediaBufferPlan {
    /** Earliest timestamp that must not be evicted behind playback (e.g. pinned to an active repeat block). */
    readonly keepBehindSec: number;
    /** Ordered playable spans ahead of currentTime to buffer (skipping large condensed gaps). */
    readonly aheadSpans: readonly MediaBufferSpan[];
}

export interface MediaBufferPlanQuery {
    readonly behindSec: number;
    readonly aheadSec: number;
    readonly durationSec: number;
    readonly minGapSkipSec: number;
}

export interface MediaSourceWindowOptions {
    readonly element: HTMLMediaElement;
    readonly mimeType: string;
    readonly durationSec: number;
    readonly initSegment: ArrayBuffer;
    readonly behindSec: number;
    readonly aheadSec: number;
    readonly minGapSkipSec?: number;
    readonly logCategory: string;
    readonly readChunk: () => Promise<MediaSourceWindowChunk>;
    readonly seekTo: (targetSec: number) => Promise<void>;
    readonly getBufferPlan?: (currentSec: number, query: MediaBufferPlanQuery) => MediaBufferPlan | undefined;
    readonly onBuffered?: (range: MediaBufferedRange) => void;
    readonly onError: (error: unknown) => void;
}

export interface MediaSourceWindow {
    readonly url: string;
    readonly isManaged: boolean;
    dispose(): void;
}

type WindowWithManagedMediaSource = typeof globalThis & {
    ManagedMediaSource?: MediaSourceConstructor;
};

/** Prefer standard MediaSource where available; fall back to ManagedMediaSource (iPhone iOS 17.1+). */
export const preferredMediaSource = (): { ctor: MediaSourceConstructor; isManaged: boolean } | undefined => {
    if (typeof MediaSource !== 'undefined') return { ctor: MediaSource, isManaged: false };
    const managed = (globalThis as WindowWithManagedMediaSource).ManagedMediaSource;
    if (managed) return { ctor: managed, isManaged: true };
    return;
};

/** Find the buffered range covering timeSec (within toleranceSec), or undefined if unbuffered. */
export const bufferedRangeContaining = (
    buffered: TimeRanges,
    timeSec: number,
    toleranceSec = 0.25
): { start: number; end: number } | undefined => {
    for (let index = 0; index < buffered.length; ++index) {
        const start = buffered.start(index);
        const end = buffered.end(index);
        if (timeSec >= start - toleranceSec && timeSec <= end + toleranceSec) return { start, end };
    }
    return;
};

const bufferedSpanMs = (buffered: TimeRanges) =>
    buffered.length === 0
        ? { start: 0, end: 0 }
        : { start: buffered.start(0) * 1000, end: buffered.end(buffered.length - 1) * 1000 };

const pumpIntervalMs = 250;
const minimumBehindSec = 2;
const minimumAheadSec = 8;
const evictionHysteresisSec = 5;
const defaultMinGapSkipSec = 3;

/** Accepted media buffer bounds, in milliseconds, matching PlaybackEngine timestamps. */
export interface MediaBufferedRange {
    readonly start: number;
    readonly end: number;
}

/** Shared sliding-window bounds used by both on-demand audio and remuxed video. */
export const defaultMediaWindowBehindSec = 10;
export const defaultMediaWindowAheadSec = 30;

/** Combine active on-demand buffered ranges, returning the overlapping minimum when both streams are active. */
export const combinedBufferedRange = (
    activeAudio: boolean,
    audioRange: MediaBufferedRange | undefined,
    activeVideo: boolean,
    videoRange: MediaBufferedRange | undefined
): MediaBufferedRange | undefined => {
    if (!activeAudio && !activeVideo) return;
    if (activeAudio && !activeVideo) return audioRange;
    if (!activeAudio && activeVideo) return videoRange;
    if (!audioRange || !videoRange) return { start: 0, end: 0 };
    const start = Math.max(audioRange.start, videoRange.start);
    return { start, end: Math.max(start, Math.min(audioRange.end, videoRange.end)) };
};

/**
 * Reusable sliding-window MSE / ManagedMediaSource controller for on-demand pull-based streams.
 * Keeps [currentTime - behindSec, currentTime + aheadSec] buffered (or the spans supplied by
 * PlaybackEngine in repeat/condensed modes), handles unbuffered seeks by aborting stale reads/appends,
 * and recovers from QuotaExceededError and MMS evictions.
 */
export const createMediaSourceWindow = ({
    element,
    mimeType,
    durationSec,
    initSegment,
    behindSec,
    aheadSec,
    minGapSkipSec = defaultMinGapSkipSec,
    logCategory,
    readChunk,
    seekTo,
    getBufferPlan,
    onBuffered,
    onError,
}: MediaSourceWindowOptions): MediaSourceWindow => {
    const selected = preferredMediaSource();
    if (!selected) throw new Error('MediaSource and ManagedMediaSource are unavailable');

    const { ctor, isManaged } = selected;
    if (isManaged) {
        // Required on iOS Safari ManagedMediaSource so sourceopen fires without an AirPlay source.
        (element as HTMLMediaElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    }

    const mediaSource = new ctor() as ManagedMediaSourceLike;
    const url = URL.createObjectURL(mediaSource);
    let sourceBuffer: SourceBuffer | undefined;
    let disposed = false;
    let pumping = false;
    let repumpRequested = false;
    let initialized = false;
    let hasAppendedData = false;
    let eofReached = false;
    let streamPositionSec = 0;
    let seekGeneration = 0;
    let activeBehindSec = behindSec;
    let activeAheadSec = aheadSec;
    let quotaExceeded = false;
    let bufferedEvicted = false;

    const fail = (error: unknown) => {
        if (disposed) return;
        asbError(logCategory, 'Sliding media buffer failed', { error, mimeType });
        dispose();
        onError(error);
    };

    const waitForUpdateEnd = (buffer: SourceBuffer) =>
        new Promise<void>((resolve, reject) => {
            if (!buffer.updating) {
                resolve();
                return;
            }
            const onEnd = () => {
                cleanup();
                resolve();
            };
            const onErr = () => {
                cleanup();
                reject(new Error('SourceBuffer update failed'));
            };
            const cleanup = () => {
                buffer.removeEventListener('updateend', onEnd);
                buffer.removeEventListener('error', onErr);
            };
            buffer.addEventListener('updateend', onEnd);
            buffer.addEventListener('error', onErr);
        });

    const appendBytes = async (buffer: SourceBuffer, bytes: ArrayBuffer) => {
        if (disposed || mediaSource.readyState !== 'open') return false;
        await waitForUpdateEnd(buffer);
        if (disposed || mediaSource.readyState !== 'open') return false;
        try {
            buffer.appendBuffer(bytes);
        } catch (error) {
            if (error instanceof DOMException && error.name === 'QuotaExceededError') {
                quotaExceeded = true;
                activeBehindSec = Math.max(minimumBehindSec, Math.floor(activeBehindSec / 2));
                activeAheadSec = Math.max(minimumAheadSec, Math.floor(activeAheadSec / 2));
                asbTrace(logCategory, 'Buffer quota exceeded; tightening sliding window', {
                    activeBehindSec,
                    activeAheadSec,
                });
                return false;
            }
            throw error;
        }
        await waitForUpdateEnd(buffer);
        if (!disposed) onBuffered?.(bufferedSpanMs(buffer.buffered));
        return true;
    };

    const removeRange = async (buffer: SourceBuffer, start: number, end: number) => {
        if (disposed || mediaSource.readyState !== 'open' || end <= start) return;
        await waitForUpdateEnd(buffer);
        if (disposed || mediaSource.readyState !== 'open') return;
        buffer.remove(start, end);
        await waitForUpdateEnd(buffer);
        if (!disposed) onBuffered?.(bufferedSpanMs(buffer.buffered));
    };

    const resolveBufferPlan = (currentSec: number): MediaBufferPlan =>
        getBufferPlan?.(currentSec, {
            behindSec: activeBehindSec,
            aheadSec: activeAheadSec,
            durationSec,
            minGapSkipSec,
        }) ?? {
            keepBehindSec: Math.max(0, currentSec - activeBehindSec),
            aheadSpans: [
                {
                    startSec: currentSec,
                    endSec:
                        durationSec > 0
                            ? Math.min(durationSec, currentSec + activeAheadSec)
                            : currentSec + activeAheadSec,
                },
            ],
        };

    const nextNeededAhead = (buffered: TimeRanges, spans: readonly MediaBufferSpan[]) => {
        for (const span of spans) {
            if (span.endSec <= span.startSec + 0.1) continue;
            const covering = bufferedRangeContaining(buffered, span.startSec, 0.35);
            if (!covering) return span.startSec;
            if (covering.end < span.endSec - 0.1) return covering.end;
        }
        return;
    };

    const evictOutsideWindow = async (buffer: SourceBuffer, currentSec: number, plan: MediaBufferPlan) => {
        const keepStart = Math.max(0, plan.keepBehindSec);
        const furthestAheadSec = plan.aheadSpans.length
            ? plan.aheadSpans[plan.aheadSpans.length - 1].endSec
            : currentSec;
        const keepEnd = Math.max(currentSec + activeAheadSec, furthestAheadSec) + 5;
        const buffered = buffer.buffered;
        const toRemove: [number, number][] = [];
        for (let index = 0; index < buffered.length; ++index) {
            const start = buffered.start(index);
            const end = buffered.end(index);
            if (end <= keepStart) {
                toRemove.push([start, end]);
            } else if (start < keepStart - evictionHysteresisSec) {
                toRemove.push([start, keepStart]);
            }
            if (start >= keepEnd) toRemove.push([start, end]);
        }
        for (const [start, end] of toRemove) {
            if (disposed || mediaSource.readyState !== 'open') return;
            await removeRange(buffer, start, end);
        }
    };

    const canStream = () => !isManaged || mediaSource.streaming !== false;

    const runPump = async () => {
        if (disposed || !sourceBuffer || mediaSource.readyState === 'closed') return;
        const buffer = sourceBuffer;

        if (!initialized) {
            const ok = await appendBytes(buffer, initSegment);
            if (!ok || disposed) return;
            initialized = true;
        }

        const generation = seekGeneration;
        const currentSec = Number.isFinite(element.currentTime) && element.currentTime >= 0 ? element.currentTime : 0;
        const plan = resolveBufferPlan(currentSec);

        if (quotaExceeded) {
            quotaExceeded = false;
            await evictOutsideWindow(buffer, currentSec, plan);
            if (disposed || generation !== seekGeneration) return;
        }

        await evictOutsideWindow(buffer, currentSec, plan);
        if (disposed || generation !== seekGeneration) return;

        const currentRange = bufferedRangeContaining(buffer.buffered, currentSec, 0.35);

        // Always prioritize current playback time if unbuffered (e.g. user seek or MMS eviction around currentTime).
        if (!currentRange) {
            if (hasAppendedData || currentSec > 0.35) {
                const seekTarget = Math.max(0, currentSec);
                if (mediaSource.readyState === 'open') {
                    await waitForUpdateEnd(buffer);
                    if (disposed || generation !== seekGeneration) return;
                    if (buffer.updating) buffer.abort();
                }
                // Clear stale distant ranges before appending post-seek fragments.
                if (buffer.buffered.length && mediaSource.readyState === 'open') {
                    await removeRange(buffer, 0, Infinity);
                    if (disposed || generation !== seekGeneration) return;
                }
                asbTrace(logCategory, 'Seeking on-demand stream to unbuffered timestamp', { seekTarget });
                await seekTo(seekTarget);
                if (disposed || generation !== seekGeneration) return;
                streamPositionSec = seekTarget;
                eofReached = false;
                bufferedEvicted = false;
            }
        } else {
            const neededSec = nextNeededAhead(buffer.buffered, plan.aheadSpans);
            if (neededSec === undefined) return;
            if (eofReached && neededSec >= streamPositionSec - 0.5) return;

            if (neededSec > streamPositionSec + 1.5) {
                // Jump forward across a skipped condensed gap without clearing earlier buffered spans.
                asbTrace(logCategory, 'Skipping condensed gap in on-demand stream', {
                    fromSec: streamPositionSec,
                    toSec: neededSec,
                });
                await seekTo(neededSec);
                if (disposed || generation !== seekGeneration) return;
                streamPositionSec = neededSec;
                eofReached = false;
                bufferedEvicted = false;
            } else if (bufferedEvicted && neededSec < streamPositionSec - 1.5) {
                // Producer cursor diverged from buffered tail after a browser/MMS eviction.
                const resumeAt = Math.max(0, neededSec - 0.1);
                await seekTo(resumeAt);
                if (disposed || generation !== seekGeneration) return;
                streamPositionSec = resumeAt;
                eofReached = false;
                bufferedEvicted = false;
            }
        }

        if (!canStream()) return;

        const chunk = await readChunk();
        if (disposed || generation !== seekGeneration) return;

        if (chunk.data.byteLength) {
            const appended = await appendBytes(buffer, chunk.data);
            if (!appended || disposed || generation !== seekGeneration) return;
            hasAppendedData = true;
            streamPositionSec = chunk.end;
        }
        if (chunk.eof) {
            eofReached = true;
            if (mediaSource.readyState === 'open' && !buffer.updating) {
                try {
                    mediaSource.endOfStream();
                } catch {
                    // Ignore if a seek reopened or closed the MediaSource concurrently.
                }
            }
            return;
        }

        // Continue filling remaining planned spans on the next turn so seeking can preempt cleanly.
        const updatedSec = Number.isFinite(element.currentTime) && element.currentTime >= 0 ? element.currentTime : 0;
        const updatedRange = bufferedRangeContaining(buffer.buffered, updatedSec, 0.35);
        if (!updatedRange || nextNeededAhead(buffer.buffered, resolveBufferPlan(updatedSec).aheadSpans) !== undefined) {
            repumpRequested = true;
        }
    };

    const pump = () => {
        if (disposed || !sourceBuffer) return;
        if (pumping) {
            repumpRequested = true;
            return;
        }
        pumping = true;
        repumpRequested = false;
        void runPump()
            .catch(fail)
            .finally(() => {
                pumping = false;
                if (repumpRequested && !disposed) {
                    repumpRequested = false;
                    queueMicrotask(pump);
                }
            });
    };

    const onSeeking = () => {
        if (disposed || !sourceBuffer) return;
        const currentSec = element.currentTime;
        if (bufferedRangeContaining(sourceBuffer.buffered, currentSec, 0.25)) {
            pump();
            return;
        }
        ++seekGeneration;
        eofReached = false;
        pump();
    };

    const onTimeUpdate = () => pump();
    const onStartStreaming = () => {
        asbTrace(logCategory, 'ManagedMediaSource startstreaming');
        pump();
    };
    const onEndStreaming = () => {
        asbTrace(logCategory, 'ManagedMediaSource endstreaming');
    };
    const onBufferedChange = () => {
        if (disposed || !sourceBuffer) return;
        bufferedEvicted = true;
        onBuffered?.(bufferedSpanMs(sourceBuffer.buffered));
        pump();
    };
    const onSourceOpen = () => {
        if (disposed || mediaSource.readyState !== 'open' || sourceBuffer) return;
        try {
            if (Number.isFinite(durationSec) && durationSec > 0) mediaSource.duration = durationSec;
            sourceBuffer = mediaSource.addSourceBuffer(mimeType);
            sourceBuffer.addEventListener('bufferedchange', onBufferedChange);
            asbTrace(logCategory, 'Opened sliding media buffer', { mimeType, durationSec, isManaged });
            pump();
        } catch (error) {
            fail(error);
        }
    };

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        ++seekGeneration;
        clearInterval(interval);
        mediaSource.removeEventListener('sourceopen', onSourceOpen);
        mediaSource.removeEventListener('startstreaming', onStartStreaming);
        mediaSource.removeEventListener('endstreaming', onEndStreaming);
        sourceBuffer?.removeEventListener('bufferedchange', onBufferedChange);
        element.removeEventListener('seeking', onSeeking);
        element.removeEventListener('timeupdate', onTimeUpdate);
        if (mediaSource.readyState === 'open' && sourceBuffer?.updating) {
            try {
                sourceBuffer.abort();
            } catch {
                // Ignore abort failures during teardown.
            }
        }
        URL.revokeObjectURL(url);
    };

    mediaSource.addEventListener('sourceopen', onSourceOpen);
    if (isManaged) {
        mediaSource.addEventListener('startstreaming', onStartStreaming);
        mediaSource.addEventListener('endstreaming', onEndStreaming);
    }
    element.addEventListener('seeking', onSeeking);
    element.addEventListener('timeupdate', onTimeUpdate);
    const interval = setInterval(pump, pumpIntervalMs);

    return { url, isManaged, dispose };
};
