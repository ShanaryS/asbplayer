import { expect, it, vi } from 'vitest';
import AudioClip from '@project/common/audio-clip/audio-clip';
import type { CardModel, FileModel } from '@project/common';
import { AudioErrorCode } from '@project/common/model';
import {
    registerFfmpegAudioClipSource,
    unregisterFfmpegAudioClipSource,
} from '@project/common/audio-clip/audio-clip-source';

it('extracts on-demand FFmpeg audio clips directly without captureStream and supports slicing', async () => {
    const clipAudio = vi.fn(async ({ startMs, endMs }: { startMs: number; endMs: number }) => {
        return new Blob([`clip:${startMs}-${endMs}`], { type: 'audio/webm; codecs="opus"' });
    });
    const key = 'ffmpeg-audio:test:1';
    registerFfmpegAudioClipSource(key, {
        file: new File(['mkv'], 'episode.mkv'),
        trackIndex: 0,
        clipAudio,
    });
    try {
        const transcodedAudio = AudioClip.createTranscodedAudioSource({ required: true, clipKey: key });
        expect(transcodedAudio).toEqual({ clipKey: key });

        const file: FileModel = { name: 'episode.mkv', blobUrl: 'blob:episode', transcodedAudio };
        const clip = AudioClip.fromFile(file, 10_000, 14_000, 1, false);
        expect(clip.extension).toBe('webm');
        expect(clip.error).toBeUndefined();

        const blob = await clip.blob();
        expect(await blob.text()).toBe('clip:10000-14000');
        expect(clipAudio).toHaveBeenCalledTimes(1);

        const sliced = clip.slice(12_000, 15_500);
        expect(await (await sliced.blob()).text()).toBe('clip:12000-15500');
        expect(clipAudio).toHaveBeenCalledTimes(2);
    } finally {
        unregisterFfmpegAudioClipSource(key);
    }

    const lostClip = AudioClip.fromFile(
        { name: 'episode.mkv', blobUrl: 'blob:episode', transcodedAudio: { clipKey: key } },
        0,
        1_000,
        1,
        false
    );
    expect(lostClip.error).toBe(AudioErrorCode.fileLinkLost);
});

it('treats cards with missing or expired clip keys as unavailable without falling back to the raw file', () => {
    const legacyCard = {
        subtitle: { text: 'line', start: 1_000, end: 2_000, originalStart: 1_000, originalEnd: 2_000, track: 0 },
        surroundingSubtitles: [],
        subtitleFileName: 'episode.srt',
        mediaTimestamp: 1_000,
        file: { name: 'episode.mkv', blobUrl: 'blob:episode', transcodedAudio: {} },
    } as CardModel;

    expect(AudioClip.fromCard(legacyCard, 0, 0, false)).toBeUndefined();

    const clip = AudioClip.fromFile(legacyCard.file!, 1_000, 2_000, 1, false);
    expect(clip.error).toBe(AudioErrorCode.fileLinkLost);
});
