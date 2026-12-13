import { bufferedRangeContaining, preferredMediaSource } from '@project/common/audio-transcode/media-source-window';
import type { MediaBufferedRange } from '@project/common/audio-transcode/media-source-window';
import { webmOpusMimeType } from '@project/common/audio-transcode/webm-audio';
import { asbTrace } from '@project/common/util/log';

/** True when MediaSource or ManagedMediaSource (iOS 17.1+ Safari) supports streaming WebM/Opus audio. */
export const supportsStreamingAudio = () => {
    const selected = preferredMediaSource();
    const supported = Boolean(selected?.ctor.isTypeSupported(webmOpusMimeType));
    asbTrace('audio/streaming', 'Browser progressive audio capability check', {
        mimeType: webmOpusMimeType,
        mediaSourceAvailable: typeof MediaSource !== 'undefined',
        managedMediaSourceAvailable: typeof globalThis !== 'undefined' && 'ManagedMediaSource' in globalThis,
        isManaged: selected?.isManaged ?? false,
        supported,
    });
    return supported;
};

/** Buffered range covering currentSec (handling disjoint ranges in condensed playback), in milliseconds. */
export const audioBufferedRangeAt = (buffered: TimeRanges, currentSec: number): MediaBufferedRange => {
    const range = bufferedRangeContaining(buffered, currentSec, 0.25);
    return range ? { start: range.start * 1000, end: range.end * 1000 } : { start: 0, end: 0 };
};
