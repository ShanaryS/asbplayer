import { useEffect, useRef, useState } from 'react';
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
import type { RemuxedVideoPayload } from '@project/common';
import { asbTrace } from '@project/common/util/log';
import type { OnDemandVideoRemuxStream, VideoRemuxHost } from '@project/common/video-remux';

const videoMinGapSkipSec = 5;

/**
 * Feeds copy-only remuxed MKV->fMP4 GOP fragments into a sliding MediaSource / ManagedMediaSource
 * window attached to the <video> element inside VideoPlayer.
 */
export const useRemuxedVideoStream = ({
    remux,
    video,
    videoRemuxHost,
    getBufferPlan,
    onBuffered,
    onError,
}: {
    remux: RemuxedVideoPayload;
    video: HTMLVideoElement | undefined;
    videoRemuxHost?: VideoRemuxHost;
    getBufferPlan?: (currentSec: number, query: MediaBufferPlanQuery) => MediaBufferPlan | undefined;
    onBuffered: (range: MediaBufferedRange | undefined) => void;
    onError: (remuxId: number, error: unknown) => void;
}) => {
    const [playback, setPlayback] = useState<{ url: string; remuxId: number }>();
    const latest = useRef({ remux, video, videoRemuxHost, getBufferPlan, onBuffered, onError });
    latest.current = { remux, video, videoRemuxHost, getBufferPlan, onBuffered, onError };
    const { state, remuxId } = remux;

    useEffect(() => {
        const current = latest.current.remux;
        if (current.state !== 'remuxing') {
            setPlayback(undefined);
            latest.current.onBuffered(undefined);
            return;
        }
        const element = latest.current.video;
        const host = latest.current.videoRemuxHost;
        if (!element || !host) return;

        const controller = new AbortController();
        let videoStream: OnDemandVideoRemuxStream | undefined;
        let mediaWindow: MediaSourceWindow | undefined;
        latest.current.onBuffered(undefined);

        void (async () => {
            try {
                const opened = await host.openVideoRemux({
                    file: current.file,
                    fileId: current.fileId,
                    trackIndex: current.trackIndex,
                    mimeType: current.mimeType,
                    signal: controller.signal,
                });
                if (controller.signal.aborted) {
                    opened.dispose();
                    return;
                }
                videoStream = opened;
                mediaWindow = createMediaSourceWindow({
                    element,
                    mimeType: opened.mimeType,
                    durationSec: opened.durationSec,
                    initSegment: opened.initSegment,
                    behindSec: defaultMediaWindowBehindSec,
                    aheadSec: defaultMediaWindowAheadSec,
                    minGapSkipSec: videoMinGapSkipSec,
                    logCategory: 'video/remux',
                    readChunk: () => opened.readChunk(),
                    seekTo: (targetSec) => opened.seek(targetSec),
                    getBufferPlan: (currentSec, query) => latest.current.getBufferPlan?.(currentSec, query),
                    onBuffered: (range) => latest.current.onBuffered(range),
                    onError: (error) => latest.current.onError(current.remuxId, error),
                });
                asbTrace('video/remux', 'Opened on-demand MKV->fMP4 video player', {
                    url: mediaWindow.url,
                    mimeType: opened.mimeType,
                    isManaged: mediaWindow.isManaged,
                });
                setPlayback({ url: mediaWindow.url, remuxId: current.remuxId });
            } catch (error) {
                if (!controller.signal.aborted) latest.current.onError(current.remuxId, error);
            }
        })();

        return () => {
            controller.abort();
            mediaWindow?.dispose();
            videoStream?.dispose();
        };
    }, [state, remuxId, video, videoRemuxHost]);

    return playback && playback.remuxId === remuxId ? playback.url : undefined;
};
