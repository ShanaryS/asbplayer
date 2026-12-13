import { TextDecoder } from 'util';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    fmp4MimeTypeForMatroskaVideo,
    probeMatroskaVideoTracks,
    videoRequiresRemux,
} from '@project/common/media-probe/video-codec-probe';
import { element, mkv, mkvTrack } from '@project/common/media-probe/test-media';

beforeAll(() => {
    Object.assign(globalThis, { TextDecoder });
    if (Blob.prototype.arrayBuffer === undefined) {
        Blob.prototype.arrayBuffer = function () {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as ArrayBuffer);
                reader.onerror = () => reject(reader.error);
                reader.readAsArrayBuffer(this);
            });
        };
    }
});

afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>).MediaSource;
    delete (globalThis as Record<string, unknown>).ManagedMediaSource;
});

const avcCHigh8Bit = new Uint8Array([0x01, 0x64, 0x00, 0x28, 0xff, 0xe1]);
const avcCHigh10Bit = new Uint8Array([0x01, 0x6e, 0x00, 0x28, 0xff, 0xe1]);
// HEVC Main 10 (profile_idc=2, compat bit 2 = 0x20000000 -> reversed 0x4, L150, constraints 0x90)
const hvcCMain10L150 = new Uint8Array([0x01, 0x02, 0x20, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 150]);
// HEVC Main 10 High tier L5.1 (tier=1 -> 0x20 | 0x02 = 0x22, level=153)
const hvcCMain10H153 = new Uint8Array([0x01, 0x22, 0x20, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 153]);
// AV1 Main profile=0, level=8, tier=M, 10-bit
const av1C10Bit = new Uint8Array([0x81, 0x08, 0x40, 0x00]);
// VP9 TLV: profile=2, level=51, bitDepth=10
const vp9Tlv10Bit = new Uint8Array([0x01, 0x01, 0x02, 0x02, 0x01, 51, 0x03, 0x01, 10]);

describe('fmp4MimeTypeForMatroskaVideo', () => {
    it('builds RFC 6381 MIME strings for H.264, HEVC, AV1, and VP9', () => {
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEG4/ISO/AVC', avcCHigh8Bit)).toBe('video/mp4; codecs="avc1.640028"');
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEG4/ISO/AVC', avcCHigh10Bit)).toBe('video/mp4; codecs="avc1.6e0028"');
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEGH/ISO/HEVC', hvcCMain10L150)).toBe(
            'video/mp4; codecs="hvc1.2.4.L150.90"'
        );
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEGH/ISO/HEVC', hvcCMain10H153)).toBe(
            'video/mp4; codecs="hvc1.2.4.H153.90"'
        );
        expect(fmp4MimeTypeForMatroskaVideo('V_AV1', av1C10Bit)).toBe('video/mp4; codecs="av01.0.08M.10"');
        expect(fmp4MimeTypeForMatroskaVideo('V_VP9', vp9Tlv10Bit)).toBe('video/mp4; codecs="vp09.02.51.10"');
        expect(fmp4MimeTypeForMatroskaVideo('V_VP9')).toBe('video/mp4; codecs="vp09.00.41.08"');
    });

    it('returns undefined for uncopyable codecs or missing/invalid CodecPrivate', () => {
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEG2')).toBeUndefined();
        expect(fmp4MimeTypeForMatroskaVideo('V_THEORA')).toBeUndefined();
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEG4/ISO/AVC')).toBeUndefined();
        expect(
            fmp4MimeTypeForMatroskaVideo('V_MPEG4/ISO/AVC', new Uint8Array([0x02, 0x64, 0x00, 0x28]))
        ).toBeUndefined();
        expect(fmp4MimeTypeForMatroskaVideo('V_MPEGH/ISO/HEVC', new Uint8Array(5))).toBeUndefined();
    });
});

describe('probeMatroskaVideoTracks and videoRequiresRemux', () => {
    it('extracts video tracks with CodecPrivate while ignoring audio tracks', async () => {
        const bytes = mkv(
            mkvTrack(2, 'A_AAC'),
            mkvTrack(1, 'V_MPEGH/ISO/HEVC', element('88', new Uint8Array([0])), element('63a2', hvcCMain10L150)),
            mkvTrack(1, 'V_MPEG4/ISO/AVC', element('88', new Uint8Array([1])), element('63a2', avcCHigh8Bit))
        );
        const tracks = await probeMatroskaVideoTracks(new Blob([bytes]));
        expect(tracks).toEqual([
            {
                trackIndex: 0,
                codec: 'hevc',
                codecId: 'V_MPEGH/ISO/HEVC',
                isDefault: false,
                fmp4MimeType: 'video/mp4; codecs="hvc1.2.4.L150.90"',
            },
            {
                trackIndex: 1,
                codec: 'h264',
                codecId: 'V_MPEG4/ISO/AVC',
                isDefault: true,
                fmp4MimeType: 'video/mp4; codecs="avc1.640028"',
            },
        ]);
    });

    it('returns the default remux target when MKV is unsupported and ManagedMediaSource supports the codec', async () => {
        vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
        const isTypeSupported = vi.fn((mime: string) => mime === 'video/mp4; codecs="hvc1.2.4.L150.90"');
        (globalThis as Record<string, unknown>).ManagedMediaSource = { isTypeSupported };

        const bytes = mkv(mkvTrack(1, 'V_MPEGH/ISO/HEVC', element('63a2', hvcCMain10L150)));
        const target = await videoRequiresRemux(new Blob([bytes]));
        expect(target).toEqual({
            trackIndex: 0,
            codec: 'hevc',
            mimeType: 'video/mp4; codecs="hvc1.2.4.L150.90"',
        });
        expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="hvc1.2.4.L150.90"');
    });

    it('skips remuxing when the browser already plays MKV natively or rejects the codec (e.g. Hi10p)', async () => {
        const bytes = mkv(mkvTrack(1, 'V_MPEG4/ISO/AVC', element('63a2', avcCHigh10Bit)));
        const canPlayType = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
        (globalThis as Record<string, unknown>).ManagedMediaSource = { isTypeSupported: () => true };

        expect(await videoRequiresRemux(new Blob([bytes]))).toBeUndefined();

        canPlayType.mockReturnValue('');
        (globalThis as Record<string, unknown>).ManagedMediaSource = { isTypeSupported: () => false };
        expect(await videoRequiresRemux(new Blob([bytes]))).toBeUndefined();
    });
});
