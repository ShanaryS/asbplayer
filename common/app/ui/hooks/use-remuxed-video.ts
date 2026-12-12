import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileWithId } from '@project/common/file-selector';
import { videoRequiresRemux } from '@project/common/media-probe';
import { asbError, asbTrace } from '@project/common/util/log';
import type { VideoRemuxHost, VideoRemuxState } from '@project/common/video-remux';
import {
    registerFfmpegVideoScreenshotSource,
    unregisterFfmpegVideoScreenshotSource,
} from '@project/common/video-remux';

export type RemuxedVideoResult = (
    | VideoRemuxState
    | { readonly state: 'probing'; readonly remuxId?: never; readonly error?: never }
) & {
    readonly fail: (remuxId: number, error: unknown) => void;
};

/**
 * Probes whether a Matroska video needs copy-only fMP4 remuxing (e.g. on iOS 17.1+ Safari/PWA)
 * and registers its session-scoped 1-GOP screenshot source for mining.
 */
export const useRemuxedVideo = (
    videoFile: FileWithId | undefined,
    host: VideoRemuxHost | undefined
): RemuxedVideoResult => {
    const request = useMemo(() => ({ videoFile, host }), [videoFile, host]);
    const [result, setResult] = useState<{ request: typeof request; remux: VideoRemuxState }>();
    const nextRemuxId = useRef(0);

    useEffect(() => {
        const { videoFile, host } = request;
        if (!videoFile || !host) return;

        const controller = new AbortController();
        const { signal } = controller;
        const remuxId = ++nextRemuxId.current;
        let registeredRemuxKey: string | undefined;

        void (async () => {
            try {
                const target = await videoRequiresRemux(videoFile.file, signal);
                if (signal.aborted) return;
                if (!target) {
                    setResult({ request, remux: { state: 'idle' } });
                    return;
                }

                const remuxKey = `ffmpeg-video:${videoFile.id}:${target.trackIndex}:${remuxId}`;
                registerFfmpegVideoScreenshotSource(remuxKey, {
                    file: videoFile.file,
                    trackIndex: target.trackIndex,
                    remuxGop: host.remuxVideoGop,
                });
                registeredRemuxKey = remuxKey;

                asbTrace('video/remux', 'Using on-demand MKV->fMP4 video remux', {
                    fileId: videoFile.id,
                    trackIndex: target.trackIndex,
                    codec: target.codec,
                    mimeType: target.mimeType,
                });
                setResult({
                    request,
                    remux: {
                        state: 'remuxing',
                        remuxId,
                        file: videoFile.file,
                        fileId: videoFile.id,
                        trackIndex: target.trackIndex,
                        mimeType: target.mimeType,
                        codec: target.codec,
                        remuxKey,
                    },
                });
            } catch (error) {
                if (signal.aborted) return;
                asbError('video/remux', 'Failed to prepare MKV->fMP4 video remux', { error });
                setResult({ request, remux: { state: 'failed', error } });
            }
        })();

        return () => {
            controller.abort();
            if (registeredRemuxKey) unregisterFfmpegVideoScreenshotSource(registeredRemuxKey);
        };
    }, [request]);

    const fail = useCallback(
        (remuxId: number, error: unknown) => {
            asbError('video/remux', 'MKV->fMP4 video remux failed', { remuxId, error });
            setResult((current) =>
                current?.request === request && current.remux.remuxId === remuxId
                    ? { request, remux: { state: 'failed', error } }
                    : current
            );
        },
        [request]
    );

    if (!videoFile || !host) return { state: 'idle', fail };
    if (result?.request !== request) return { state: 'probing', fail };
    return { ...result.remux, fail };
};
