import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AudioTranscodeHost, AudioConversion } from '@project/common/audio-transcode';
import {
    registerFfmpegAudioClipSource,
    unregisterFfmpegAudioClipSource,
} from '@project/common/audio-clip/audio-clip-source';
import type { FileWithId } from '@project/common/file-selector';
import { audioCodecDisplayName, audioTrackRequiringTranscode, probeAudioTracks } from '@project/common/media-probe';
import type { ProbedAudioTrack } from '@project/common/media-probe';
import { asbError, asbTrace, asbWarn } from '@project/common/util/log';

type TranscodedAudio = AudioConversion & {
    /** Mining must use the chosen audio, even if conversion is unavailable or fails. */
    readonly required: boolean;
    /** Display name of the source codec being converted, e.g. "E-AC-3". */
    readonly codecName?: string;
    readonly fail: (conversionId: number, error: unknown) => void;
};

/**
 * Selects an explicit audio choice or unsupported source audio for on-demand windowed streaming
 * and FFmpeg-backed audio clipping.
 */
export const useTranscodedAudio = (
    videoFile: FileWithId | undefined,
    host: AudioTranscodeHost | undefined,
    audioTrackIndex?: number,
    requireExternalAudio = false
): TranscodedAudio => {
    const request = useMemo(
        () => ({ videoFile, host, audioTrackIndex, requireExternalAudio }),
        [videoFile, host, audioTrackIndex, requireExternalAudio]
    );
    const [result, setResult] = useState<{
        request: typeof request;
        conversion: AudioConversion;
        track?: ProbedAudioTrack;
        required: boolean;
    }>();
    const nextConversionId = useRef(0);

    useEffect(() => {
        const { videoFile, host, audioTrackIndex, requireExternalAudio } = request;
        if (!videoFile || !host) return;

        const controller = new AbortController();
        const { signal } = controller;
        const conversionId = ++nextConversionId.current;
        let track: ProbedAudioTrack | undefined;
        let required = audioTrackIndex !== undefined || requireExternalAudio;
        let registeredClipKey: string | undefined;
        const update = (conversion: AudioConversion) => setResult({ request, conversion, track, required });

        void (async () => {
            try {
                if (audioTrackIndex !== undefined) {
                    track = (await probeAudioTracks(videoFile.file, signal)).find(
                        (candidate) => candidate.trackIndex === audioTrackIndex
                    );
                } else if (requireExternalAudio) {
                    const tracks = await probeAudioTracks(videoFile.file, signal);
                    track = tracks.find((candidate) => candidate.isDefault) ?? tracks[0];
                }
                if (signal.aborted) return;
                if (!track && !requireExternalAudio) track = await audioTrackRequiringTranscode(videoFile.file);
                if (signal.aborted) return;
                required = track !== undefined;
                if (!track || !host.supportsAudioPlayback()) {
                    update({ state: 'idle' });
                    return;
                }

                const clipKey = `ffmpeg-audio:${videoFile.id}:${track.trackIndex}:${conversionId}`;
                registerFfmpegAudioClipSource(clipKey, {
                    file: videoFile.file,
                    trackIndex: track.trackIndex,
                    clipAudio: host.clipAudio,
                });
                registeredClipKey = clipKey;
                asbTrace('audio/transcode', 'Using on-demand audio stream', {
                    fileId: videoFile.id,
                    trackIndex: track.trackIndex,
                    codec: track.codec,
                });
                update({
                    state: 'on-demand',
                    conversionId,
                    file: videoFile.file,
                    fileId: videoFile.id,
                    trackIndex: track.trackIndex,
                    clipKey,
                });
            } catch (error) {
                if (signal.aborted) return;
                asbError('audio/transcode', 'Failed to prepare on-demand audio stream', {
                    fileId: videoFile.id,
                    trackIndex: track?.trackIndex,
                    codec: track?.codec,
                    error,
                });
                update({ state: 'failed', error });
            }
        })();

        return () => {
            controller.abort();
            if (registeredClipKey) unregisterFfmpegAudioClipSource(registeredClipKey);
        };
    }, [request]);

    const fail = useCallback(
        (conversionId: number, error: unknown) => {
            asbWarn('audio/transcode', 'On-demand audio stream failed during playback', { conversionId, error });
            setResult((current) =>
                current?.request === request && current.conversion.conversionId === conversionId
                    ? { ...current, conversion: { state: 'failed', error } }
                    : current
            );
        },
        [request]
    );

    if (!videoFile || !host) return { state: 'idle', required: false, fail };
    if (result?.request !== request) {
        return audioTrackIndex !== undefined || requireExternalAudio
            ? { state: 'pending', required: true, fail }
            : { state: 'idle', required: false, fail };
    }
    return {
        ...result.conversion,
        required: result.required,
        codecName: result.track ? audioCodecDisplayName(result.track.codec) : undefined,
        fail,
    };
};
