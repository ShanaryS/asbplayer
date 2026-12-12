import type { FfmpegSession } from '@project/ffmpeg/session';
import { FfmpegError } from '@project/ffmpeg/session';
import { concatArrayBuffers } from '@project/common/audio-transcode/ffmpeg-audio-transcoder';
import type { AcquiredFfmpegRuntime } from '@project/common/audio-transcode/ffmpeg-audio-transcoder';
import { asbTrace } from '@project/common/util/log';
import type {
    OnDemandVideoRemuxOptions,
    OnDemandVideoRemuxStream,
    VideoRemuxGopOptions,
    VideoRemuxGopResult,
} from '@project/common/video-remux/video-remuxer';

/** Open a stateful, pull-based video-only MKV->fMP4 remux stream backed by FFmpeg WASM. */
export const openVideoRemuxTrack = async ({
    file,
    fileId,
    trackIndex,
    mimeType,
    acquireRuntime,
    signal,
}: OnDemandVideoRemuxOptions & {
    acquireRuntime: (signal: AbortSignal) => Promise<AcquiredFfmpegRuntime>;
}): Promise<OnDemandVideoRemuxStream> => {
    signal.throwIfAborted();
    const owner = new AbortController();
    const onAbort = () => owner.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    let acquired: AcquiredFfmpegRuntime | undefined;
    let handle: number | undefined;
    try {
        acquired = await acquireRuntime(owner.signal);
        owner.signal.throwIfAborted();
        const initChunks: ArrayBuffer[] = [];
        const info = await acquired.runtime.openVideoRemux({
            input: file,
            trackIndex,
            signal: owner.signal,
            onChunk: (chunk) => initChunks.push(chunk),
        });
        handle = info.handle;
        asbTrace('video/remux', 'Opened on-demand MKV->fMP4 video remux stream', {
            sessionId: acquired.sessionId,
            fileId,
            trackIndex,
            mimeType,
            durationSec: info.duration,
        });

        let disposed = false;
        const runtime = acquired.runtime;
        const release = acquired.release;
        const dispose = () => {
            if (disposed) return;
            disposed = true;
            signal.removeEventListener('abort', onAbort);
            const closing = handle;
            handle = undefined;
            owner.abort();
            if (closing !== undefined) {
                void runtime
                    .closeVideoRemux({ handle: closing })
                    .catch(() => {})
                    .finally(release);
            } else {
                release();
            }
        };

        return {
            durationSec: info.duration,
            mimeType,
            initSegment: concatArrayBuffers(initChunks),
            readChunk: async () => {
                if (disposed || handle === undefined) {
                    throw new FfmpegError('disposed', 'The video remux stream was closed');
                }
                const chunks: ArrayBuffer[] = [];
                const chunkInfo = await runtime.readVideoRemux({
                    handle,
                    signal: owner.signal,
                    onChunk: (chunk) => chunks.push(chunk),
                });
                return {
                    ...chunkInfo,
                    data: concatArrayBuffers(chunks),
                };
            },
            seek: async (targetSec: number) => {
                if (disposed || handle === undefined) {
                    throw new FfmpegError('disposed', 'The video remux stream was closed');
                }
                await runtime.seekVideoRemux({ handle, targetSeconds: targetSec, signal: owner.signal });
            },
            dispose,
        };
    } catch (error) {
        signal.removeEventListener('abort', onAbort);
        owner.abort();
        acquired?.release();
        throw error;
    }
};

/** Extract a standalone 1-GOP MP4 around targetSeconds for single-frame screenshot decoding. */
export const remuxVideoGopTrack = async ({
    file,
    trackIndex,
    targetSeconds,
    createSession,
    signal,
}: VideoRemuxGopOptions & {
    createSession: (options: { signal: AbortSignal }) => FfmpegSession;
}): Promise<VideoRemuxGopResult> => {
    signal?.throwIfAborted();
    const owner = new AbortController();
    const onAbort = () => owner.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const session = createSession({ signal: owner.signal });
    const chunks: Blob[] = [];
    try {
        const runtime = await session.load({ signal: owner.signal });
        owner.signal.throwIfAborted();
        const info = await runtime.remuxVideoGop({
            input: file,
            trackIndex,
            targetSeconds: Math.max(0, targetSeconds),
            signal: owner.signal,
            onChunk: (bytes) => {
                chunks.push(new Blob([bytes], { type: 'video/mp4' }));
            },
        });
        owner.signal.throwIfAborted();
        return {
            blob: new Blob(chunks, { type: 'video/mp4' }),
            startSeconds: info.start,
            endSeconds: info.end,
        };
    } finally {
        signal?.removeEventListener('abort', onAbort);
        session.dispose();
    }
};
