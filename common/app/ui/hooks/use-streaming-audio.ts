import { useEffect, useRef, useState } from 'react';
import type { AudioTranscodeHost, OnDemandAudioStream } from '@project/common/audio-transcode';
import {
    createMediaSourceWindow,
    defaultMediaWindowAheadSec,
    defaultMediaWindowBehindSec,
} from '@project/common/audio-transcode/media-source-window';
import type {
    MediaBufferedRange,
    MediaBufferPlan,
    MediaBufferPlanQuery,
    MediaSourceWindow,
} from '@project/common/audio-transcode/media-source-window';
import { asbTrace } from '@project/common/util/log';
import type { TranscodedAudioPayload } from '@project/common';

/** MSE/ManagedMediaSource stays in the document that owns the audio element. */
export const useStreamingAudio = ({
    conversion,
    audioElement,
    audioTranscodeHost,
    getBufferPlan,
    onBuffered,
    onError,
}: {
    conversion: TranscodedAudioPayload;
    audioElement?: HTMLAudioElement | null;
    audioTranscodeHost?: AudioTranscodeHost;
    getBufferPlan?: (currentSec: number, query: MediaBufferPlanQuery) => MediaBufferPlan | undefined;
    onBuffered: (range: MediaBufferedRange | undefined) => void;
    onError: (conversionId: number, error: unknown) => void;
}) => {
    const [playback, setPlayback] = useState<{ url: string; conversionId: number }>();
    const latest = useRef({ conversion, audioElement, audioTranscodeHost, getBufferPlan, onBuffered, onError });
    latest.current = { conversion, audioElement, audioTranscodeHost, getBufferPlan, onBuffered, onError };
    const { state, conversionId } = conversion;

    useEffect(() => {
        const current = latest.current.conversion;
        if (current.state !== 'on-demand') {
            setPlayback(undefined);
            latest.current.onBuffered(undefined);
            return;
        }
        const element = latest.current.audioElement;
        const host = latest.current.audioTranscodeHost;
        if (!element || !host) return;

        const controller = new AbortController();
        let audioStream: OnDemandAudioStream | undefined;
        let mediaWindow: MediaSourceWindow | undefined;
        latest.current.onBuffered(undefined);

        void (async () => {
            try {
                const opened = await host.openAudioStream({
                    file: current.file,
                    fileId: current.fileId,
                    trackIndex: current.trackIndex,
                    signal: controller.signal,
                });
                if (controller.signal.aborted) {
                    opened.dispose();
                    return;
                }
                audioStream = opened;
                mediaWindow = createMediaSourceWindow({
                    element,
                    mimeType: opened.mimeType,
                    durationSec: opened.durationSec,
                    initSegment: opened.initSegment,
                    behindSec: defaultMediaWindowBehindSec,
                    aheadSec: defaultMediaWindowAheadSec,
                    logCategory: 'audio/streaming',
                    readChunk: () => opened.readChunk(),
                    seekTo: (targetSec) => opened.seek(targetSec),
                    getBufferPlan: (currentSec, query) => latest.current.getBufferPlan?.(currentSec, query),
                    onBuffered: (range) => latest.current.onBuffered(range),
                    onError: (error) => latest.current.onError(current.conversionId, error),
                });
                asbTrace('audio/streaming', 'Opened on-demand windowed audio player', {
                    url: mediaWindow.url,
                    mimeType: opened.mimeType,
                    isManaged: mediaWindow.isManaged,
                });
                setPlayback({ url: mediaWindow.url, conversionId: current.conversionId });
            } catch (error) {
                if (!controller.signal.aborted) latest.current.onError(current.conversionId, error);
            }
        })();

        return () => {
            controller.abort();
            mediaWindow?.dispose();
            audioStream?.dispose();
        };
    }, [state, conversionId, audioElement, audioTranscodeHost]);

    return playback && playback.conversionId === conversionId ? playback.url : undefined;
};
