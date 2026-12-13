/** @vitest-environment node */
import { expect, it, vi } from 'vitest';
import { clipAudioTrack, openAudioStreamTrack } from '@project/common/audio-transcode/ffmpeg-audio-transcoder';
import { TestHost, webmHeader } from '@project/common/audio-transcode/test-host';

const file = new File(['media'], 'video.mp4');
const fileId = 'video-file';

it('opens an on-demand audio stream without reading the whole File, reads chunks, seeks, and disposes cleanly', async () => {
    const host = new TestHost();
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer');
    const owner = new AbortController();
    const stream = await openAudioStreamTrack({
        file,
        fileId,
        trackIndex: 0,
        acquireRuntime: host.acquireRuntime,
        signal: owner.signal,
    });
    expect(stream.durationSec).toBe(5);
    expect(stream.mimeType).toBe('audio/webm; codecs="opus"');
    expect(new Uint8Array(stream.initSegment)).toEqual(webmHeader);
    expect(host.workers).toHaveLength(1);
    expect(host.workers[0].input).toBe(file);
    expect(arrayBuffer).not.toHaveBeenCalled();

    const chunk = await stream.readChunk();
    expect(chunk.start).toBe(0);
    expect(chunk.end).toBe(2);
    expect(chunk.eof).toBe(true);
    expect(new Uint8Array(chunk.data)).toEqual(new Uint8Array([1, 2, 3]));

    await expect(stream.seek(1.5)).resolves.toBeUndefined();
    stream.dispose();
    expect(host.workers[0].active).toBe(false);
    arrayBuffer.mockRestore();
});

it('extracts an on-demand WebM/Opus clip and releases its worker', async () => {
    const host = new TestHost();
    const blob = await clipAudioTrack({
        file,
        trackIndex: 0,
        startMs: 1_000,
        endMs: 3_000,
        createSession: host.createSession,
    });
    expect(blob.type).toBe('audio/webm; codecs="opus"');
    expect(new Uint8Array(await blob.arrayBuffer()).slice(webmHeader.length)).toEqual(new Uint8Array([1, 2, 3]));
    expect(host.workers).toHaveLength(1);
    expect(host.workers[0].active).toBe(false);
});

it('does not create a session for an already cancelled request', async () => {
    const host = new TestHost();
    const owner = new AbortController();
    owner.abort();
    await expect(
        openAudioStreamTrack({
            file,
            fileId,
            trackIndex: 0,
            acquireRuntime: host.acquireRuntime,
            signal: owner.signal,
        })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(host.workers).toHaveLength(0);
});

it('releases a failed stream open and allows retry with a fresh session', async () => {
    const host = new TestHost();
    host.error = 'Unable to decode media';
    await expect(
        openAudioStreamTrack({
            file,
            fileId,
            trackIndex: 0,
            acquireRuntime: host.acquireRuntime,
            signal: new AbortController().signal,
        })
    ).rejects.toThrow('Unable to decode media');
    expect(host.workers[0].active).toBe(false);

    host.error = undefined;
    const stream = await openAudioStreamTrack({
        file,
        fileId,
        trackIndex: 0,
        acquireRuntime: host.acquireRuntime,
        signal: new AbortController().signal,
    });
    expect(stream.mimeType).toBe('audio/webm; codecs="opus"');
    stream.dispose();
    expect(host.workers).toHaveLength(2);
    expect(host.workers[1].active).toBe(false);
});
