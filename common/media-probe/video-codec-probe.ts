import { preferredMediaSource } from '@project/common/audio-transcode/media-source-window';
import ByteReader from '@project/common/media-probe/byte-reader';
import { ebmlHeaderId, ebmlHeaderIdBytes } from '@project/common/media-probe/ebml';
import { matroskaVideoTracks } from '@project/common/media-probe/matroska';
import { asbTrace, asbWarn } from '@project/common/util/log';

export interface ProbedVideoTrack {
    /** Position among the video tracks, matching ffmpeg's `0:v:<index>` stream specifier. */
    readonly trackIndex: number;
    readonly codec: string;
    readonly codecId: string;
    readonly isDefault: boolean;
    /** RFC 6381 fMP4 MIME type for MSE/ManagedMediaSource, or undefined when the codec cannot be remuxed to fMP4. */
    readonly fmp4MimeType?: string;
}

export interface RemuxVideoTarget {
    readonly trackIndex: number;
    readonly codec: string;
    readonly mimeType: string;
}

const matroskaMimeType = 'video/x-matroska';
const hevcProfileSpaces = ['', 'A', 'B', 'C'] as const;

const hex2 = (value: number) => value.toString(16).padStart(2, '0');

const reverseBits32 = (value: number) => {
    let input = value >>> 0;
    let reversed = 0;
    for (let bit = 0; bit < 32; ++bit) {
        reversed = ((reversed << 1) | (input & 1)) >>> 0;
        input >>>= 1;
    }
    return reversed >>> 0;
};

/** Build RFC 6381 fMP4 MIME type from a Matroska video CodecID and CodecPrivate bytes. */
export const fmp4MimeTypeForMatroskaVideo = (codecId: string, codecPrivate?: Uint8Array): string | undefined => {
    const normalized = codecId.toUpperCase();

    if (normalized === 'V_MPEG4/ISO/AVC') {
        if (!codecPrivate || codecPrivate.length < 4 || codecPrivate[0] !== 1) return;
        return `video/mp4; codecs="avc1.${hex2(codecPrivate[1])}${hex2(codecPrivate[2])}${hex2(codecPrivate[3])}"`;
    }

    if (normalized === 'V_MPEGH/ISO/HEVC') {
        if (!codecPrivate || codecPrivate.length < 13) return;
        const profileByte = codecPrivate[1];
        const profileSpace = hevcProfileSpaces[(profileByte >> 6) & 0x3];
        const tier = (profileByte >> 5) & 0x1 ? 'H' : 'L';
        const profileIdc = profileByte & 0x1f;
        const compatRaw =
            ((codecPrivate[2] << 24) | (codecPrivate[3] << 16) | (codecPrivate[4] << 8) | codecPrivate[5]) >>> 0;
        const compatHex = reverseBits32(compatRaw).toString(16).toUpperCase();
        const levelIdc = codecPrivate[12];

        const constraints = codecPrivate.subarray(6, 12);
        let lastNonZero = constraints.length - 1;
        while (lastNonZero >= 0 && constraints[lastNonZero] === 0) --lastNonZero;
        let constraintSuffix = '';
        for (let index = 0; index <= lastNonZero; ++index) {
            constraintSuffix += `.${constraints[index].toString(16).toUpperCase()}`;
        }
        return `video/mp4; codecs="hvc1.${profileSpace}${profileIdc}.${compatHex}.${tier}${levelIdc}${constraintSuffix}"`;
    }

    if (normalized === 'V_AV1') {
        if (!codecPrivate || codecPrivate.length < 4 || (codecPrivate[0] & 0x80) === 0) return;
        const seqProfile = (codecPrivate[1] >> 5) & 0x07;
        const seqLevelIdx0 = String(codecPrivate[1] & 0x1f).padStart(2, '0');
        const seqTier0 = (codecPrivate[2] >> 7) & 0x01 ? 'H' : 'M';
        const highBitdepth = (codecPrivate[2] >> 6) & 0x01;
        const twelveBit = (codecPrivate[2] >> 5) & 0x01;
        const bitDepth = highBitdepth ? (twelveBit ? '12' : '10') : '08';
        return `video/mp4; codecs="av01.${seqProfile}.${seqLevelIdx0}${seqTier0}.${bitDepth}"`;
    }

    if (normalized === 'V_VP9') {
        let profile = 0;
        let level = 41;
        let bitDepth = 8;
        if (codecPrivate) {
            let offset = 0;
            while (offset + 2 <= codecPrivate.length) {
                const featureId = codecPrivate[offset];
                const length = codecPrivate[offset + 1];
                if (offset + 2 + length > codecPrivate.length) break;
                if (length === 1) {
                    const value = codecPrivate[offset + 2];
                    if (featureId === 1) profile = value;
                    else if (featureId === 2) level = value;
                    else if (featureId === 3) bitDepth = value;
                }
                offset += 2 + length;
            }
        }
        return `video/mp4; codecs="vp09.${String(profile).padStart(2, '0')}.${String(level).padStart(2, '0')}.${String(bitDepth).padStart(2, '0')}"`;
    }

    return;
};

const codecNameFromMatroskaVideo = (codecId: string) => {
    const normalized = codecId.toUpperCase();
    if (normalized === 'V_MPEG4/ISO/AVC') return 'h264';
    if (normalized === 'V_MPEGH/ISO/HEVC') return 'hevc';
    if (normalized === 'V_AV1') return 'av1';
    if (normalized === 'V_VP9') return 'vp9';
    return codecId.toLowerCase();
};

const videoTracksByBlob = new WeakMap<Blob, Promise<readonly ProbedVideoTrack[] | undefined>>();

const probeMatroskaVideoTracksInternal = async (blob: Blob): Promise<readonly ProbedVideoTrack[] | undefined> => {
    const reader = new ByteReader(blob);
    if ((await reader.unsignedInt(0, ebmlHeaderIdBytes)) !== ebmlHeaderId) return;
    const tracks = await matroskaVideoTracks(reader);
    if (!tracks) return;
    return tracks.map((track, trackIndex) => ({
        trackIndex,
        codec: codecNameFromMatroskaVideo(track.codecId),
        codecId: track.codecId,
        isDefault: track.isDefault,
        fmp4MimeType: fmp4MimeTypeForMatroskaVideo(track.codecId, track.codecPrivate),
    }));
};

/** Discover Matroska video tracks and their fMP4 codec MIME strings without loading FFmpeg. */
export const probeMatroskaVideoTracks = async (
    blob: Blob,
    signal?: AbortSignal
): Promise<readonly ProbedVideoTrack[] | undefined> => {
    if (signal?.aborted) throw signal.reason;
    let pending = videoTracksByBlob.get(blob);
    if (!pending) {
        pending = probeMatroskaVideoTracksInternal(blob).catch((error) => {
            videoTracksByBlob.delete(blob);
            throw error;
        });
        videoTracksByBlob.set(blob, pending);
    }
    if (!signal) return pending;

    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
};

let videoProbeElement: HTMLVideoElement | undefined;

const browserCanPlayMatroska = () => {
    if (typeof document === 'undefined') return false;
    videoProbeElement = videoProbeElement ?? document.createElement('video');
    const result = videoProbeElement.canPlayType(matroskaMimeType);
    asbTrace('media/probe', 'Browser Matroska capability check', { mimeType: matroskaMimeType, result });
    return result !== '';
};

/**
 * Decides whether a Matroska file should be remuxed on demand to video-only fMP4.
 *
 * Returns the selected video track and its MSE/ManagedMediaSource MIME type when the browser cannot
 * play Matroska natively, MSE/ManagedMediaSource is available, and the video codec is supported in fMP4.
 */
export const videoRequiresRemux = async (blob: Blob, signal?: AbortSignal): Promise<RemuxVideoTarget | undefined> => {
    if (browserCanPlayMatroska()) return;
    const mediaSource = preferredMediaSource();
    if (!mediaSource) return;

    let tracks: readonly ProbedVideoTrack[] | undefined;
    try {
        tracks = await probeMatroskaVideoTracks(blob, signal);
    } catch (error) {
        if (signal?.aborted) throw error;
        asbWarn('media/probe', 'Failed to probe Matroska video tracks:', error);
        return;
    }

    if (!tracks?.length) return;
    const selected = tracks.find((track) => track.isDefault) ?? tracks[0];
    if (!selected.fmp4MimeType) {
        asbTrace('media/probe', 'Skipping MKV video remux: codec cannot be copy-remuxed to fMP4', {
            codecId: selected.codecId,
        });
        return;
    }

    const supported = mediaSource.ctor.isTypeSupported(selected.fmp4MimeType);
    asbTrace('media/probe', 'MKV video remux capability check', {
        codec: selected.codec,
        mimeType: selected.fmp4MimeType,
        isManaged: mediaSource.isManaged,
        supported,
    });
    if (!supported) return;

    return {
        trackIndex: selected.trackIndex,
        codec: selected.codec,
        mimeType: selected.fmp4MimeType,
    };
};
