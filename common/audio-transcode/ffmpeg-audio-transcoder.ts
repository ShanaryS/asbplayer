import type { FfmpegRuntime, FfmpegSession } from '@project/ffmpeg/session';
import { FfmpegError } from '@project/ffmpeg/session';
import { finalizeWebmAudio, webmOpusMimeType } from '@project/common/audio-transcode/webm-audio';
import { asbTrace } from '@project/common/util/log';
import type {
    AudioClipOptions,
    OnDemandAudioStream,
    OnDemandAudioStreamOptions,
} from '@project/common/audio-transcode';

export interface AcquiredFfmpegRuntime {
    readonly sessionId: string;
    readonly runtime: FfmpegRuntime;
    release(): void;
}

export const concatArrayBuffers = (buffers: readonly ArrayBuffer[]): ArrayBuffer => {
    if (!buffers.length) return new ArrayBuffer(0);
    if (buffers.length === 1) return buffers[0];
    const total = buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const buffer of buffers) {
        merged.set(new Uint8Array(buffer), offset);
        offset += buffer.byteLength;
    }
    return merged.buffer;
};

/** Only the website loads this implementation; shared UI imports the host interface instead. */
export const openAudioStreamTrack = async ({
    file,
    fileId,
    trackIndex,
    acquireRuntime,
    signal,
}: OnDemandAudioStreamOptions & {
    acquireRuntime: (signal: AbortSignal) => Promise<AcquiredFfmpegRuntime>;
}): Promise<OnDemandAudioStream> => {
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
        const info = await acquired.runtime.openAudioStream({
            input: file,
            trackIndex,
            signal: owner.signal,
            onChunk: (chunk) => initChunks.push(chunk),
        });
        handle = info.handle;
        asbTrace('audio/transcode', 'Opened on-demand audio stream', {
            sessionId: acquired.sessionId,
            fileId,
            trackIndex,
            durationSec: info.duration,
            mimeType: info.mimeType,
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
                    .closeAudioStream({ handle: closing })
                    .catch(() => {})
                    .finally(release);
            } else {
                release();
            }
        };
        return {
            durationSec: info.duration,
            mimeType: info.mimeType,
            initSegment: concatArrayBuffers(initChunks),
            readChunk: async () => {
                if (disposed || handle === undefined) throw new FfmpegError('disposed', 'The audio stream was closed');
                const chunks: ArrayBuffer[] = [];
                const chunkInfo = await runtime.readAudioStream({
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
                if (disposed || handle === undefined) throw new FfmpegError('disposed', 'The audio stream was closed');
                await runtime.seekAudioStream({ handle, targetSeconds: targetSec, signal: owner.signal });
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

export const clipAudioTrack = async ({
    file,
    trackIndex,
    startMs,
    endMs,
    createSession,
    signal,
}: AudioClipOptions & {
    createSession: (options: { signal: AbortSignal }) => FfmpegSession;
}): Promise<Blob> => {
    signal?.throwIfAborted();
    const owner = new AbortController();
    const onAbort = () => owner.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const session = createSession({ signal: owner.signal });
    const chunks: Blob[] = [];
    try {
        const runtime = await session.load({ signal: owner.signal });
        owner.signal.throwIfAborted();
        const duration = await runtime.clipAudio({
            input: file,
            trackIndex,
            startSeconds: Math.max(0, startMs) / 1000,
            endSeconds: Math.max(startMs + 1, endMs) / 1000,
            signal: owner.signal,
            onChunk: (bytes) => {
                chunks.push(new Blob([bytes], { type: webmOpusMimeType }));
            },
        });
        owner.signal.throwIfAborted();
        return await finalizeWebmAudio(chunks, duration);
    } finally {
        signal?.removeEventListener('abort', onAbort);
        session.dispose();
    }
};
