import { JpegFileMediaFragmentData } from '@project/common/media-fragment/jpeg-file-media-fragment-data';
import {
    CancelledMediaFragmentDataRenderingError,
    createVideoElement,
} from '@project/common/media-fragment/media-fragment-base';
import { MediaFragmentErrorCode } from '@project/common/model';
import type { FileModel } from '@project/common/model';
import {
    registerFfmpegVideoScreenshotSource,
    unregisterFfmpegVideoScreenshotSource,
} from '@project/common/video-remux';
import { afterEach, expect, it, vi } from 'vitest';
import type { MockedFunction } from 'vitest';

vi.mock('@project/common/media-fragment/media-fragment-base', async () => {
    const actual: object = await vi.importActual('@project/common/media-fragment/media-fragment-base');
    return {
        ...actual,
        createVideoElement: vi.fn(),
        disposeVideoElement: vi.fn(),
    };
});

type Listener = (event: Event) => void;

class MockVideoElement {
    duration = 30;
    videoWidth = 320;
    videoHeight = 180;
    error?: { message?: string };
    seekedListenersWhenCurrentTimeSet = 0;
    errorListenersWhenCurrentTimeSet = 0;

    private _currentTime = 0;
    private _listeners = new Map<string, Set<Listener>>();

    get currentTime() {
        return this._currentTime;
    }

    set currentTime(value: number) {
        this.seekedListenersWhenCurrentTimeSet = this.listenerCount('seeked');
        this.errorListenersWhenCurrentTimeSet = this.listenerCount('error');
        this._currentTime = value;
    }

    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (!this._listeners.has(type)) {
            this._listeners.set(type, new Set());
        }

        this._listeners.get(type)!.add(toListener(listener));
    }

    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        this._listeners.get(type)?.delete(toListener(listener));
    }

    dispatch(type: string) {
        const event = new Event(type);
        for (const listener of [...(this._listeners.get(type) ?? [])]) {
            listener(event);
        }
    }

    listenerCount(type: string) {
        return this._listeners.get(type)?.size ?? 0;
    }
}

const toListener = (listener: EventListenerOrEventListenerObject): Listener => {
    if (typeof listener === 'function') {
        return listener;
    }

    return (event) => listener.handleEvent(event);
};

const flushAsync = async () =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });

const file: FileModel = {
    name: 'sample.mp4',
    blobUrl: 'blob:sample',
};

const mediaFragmentDataUrl = 'data:image/jpeg;base64,dGVzdA==';

const mockCanvasCreation = () => {
    const ctx = {
        drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    const canvas = {
        width: 0,
        height: 0,
        getContext: vi.fn(() => ctx),
        toDataURL: vi.fn(() => mediaFragmentDataUrl),
        toBlob: vi.fn(),
        remove: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        if (tagName.toLowerCase() === 'canvas') {
            return canvas;
        }

        return originalCreateElement(tagName);
    });
};

afterEach(() => {
    vi.restoreAllMocks();
});

it('retries rendering after createVideoElement failure', async () => {
    const createVideoElementMock = createVideoElement as MockedFunction<typeof createVideoElement>;
    const video = new MockVideoElement();

    createVideoElementMock.mockRejectedValueOnce(new Error('create video failed'));
    createVideoElementMock.mockResolvedValue(video as unknown as HTMLVideoElement);
    mockCanvasCreation();

    const data = new JpegFileMediaFragmentData(file, 2_000, 0, 0, false);

    await expect(data.dataUrl()).rejects.toThrow('create video failed');

    const retryPromise = data.dataUrl();
    await flushAsync();
    video.dispatch('seeked');

    await expect(retryPromise).resolves.toEqual(mediaFragmentDataUrl);
    expect(createVideoElementMock).toHaveBeenCalledTimes(2);
});

it('cancels in-flight rendering on timestamp change and allows old instance retry', async () => {
    const createVideoElementMock = createVideoElement as MockedFunction<typeof createVideoElement>;
    const video = new MockVideoElement();

    createVideoElementMock.mockResolvedValue(video as unknown as HTMLVideoElement);
    mockCanvasCreation();

    const data = new JpegFileMediaFragmentData(file, 1_000, 0, 0, false);

    const inFlightPromise = data.dataUrl();
    await flushAsync();
    const updated = data.atTimestamp(2_000);

    expect(updated.timestamp).toEqual(2_000);
    await expect(inFlightPromise).rejects.toBeInstanceOf(CancelledMediaFragmentDataRenderingError);
    expect(video.listenerCount('seeked')).toEqual(0);
    expect(video.listenerCount('error')).toEqual(0);

    const retryPromise = data.dataUrl();
    await flushAsync();
    video.dispatch('seeked');

    await expect(retryPromise).resolves.toEqual(mediaFragmentDataUrl);
});

it('registers seek listeners before seeking and clears listeners after render settles', async () => {
    const createVideoElementMock = createVideoElement as MockedFunction<typeof createVideoElement>;
    const video = new MockVideoElement();

    createVideoElementMock.mockResolvedValue(video as unknown as HTMLVideoElement);
    mockCanvasCreation();

    const data = new JpegFileMediaFragmentData(file, 1_500, 0, 0, false);

    const renderPromise = data.dataUrl();
    await flushAsync();

    expect(video.seekedListenersWhenCurrentTimeSet).toBeGreaterThan(0);
    expect(video.errorListenersWhenCurrentTimeSet).toBeGreaterThan(0);

    video.dispatch('seeked');
    await expect(renderPromise).resolves.toEqual(mediaFragmentDataUrl);

    expect(video.listenerCount('seeked')).toEqual(0);
    expect(video.listenerCount('error')).toEqual(0);
    expect(video.listenerCount('loadedmetadata')).toEqual(0);
});

it('captures remuxed video screenshots from live <video> when timestamps match, or via 1-GOP MP4 remux otherwise', async () => {
    const createVideoElementMock = createVideoElement as MockedFunction<typeof createVideoElement>;
    const tempVideo = new MockVideoElement();
    tempVideo.duration = 4;
    createVideoElementMock.mockResolvedValue(tempVideo as unknown as HTMLVideoElement);
    mockCanvasCreation();

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remux-gop');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const remuxGop = vi.fn(async () => ({
        blob: new Blob(['mp4'], { type: 'video/mp4' }),
        startSeconds: 60,
        endSeconds: 64,
    }));
    const liveVideo = {
        readyState: HTMLMediaElement.HAVE_CURRENT_DATA,
        videoWidth: 1920,
        videoHeight: 1080,
        currentTime: 12.05,
    } as unknown as HTMLVideoElement;

    const remuxKey = 'ffmpeg-video:test:0:1';
    const remuxedFile: FileModel = { name: 'episode.mkv', blobUrl: 'blob:episode', remuxKey };
    registerFfmpegVideoScreenshotSource(remuxKey, {
        file: new File(['mkv'], 'episode.mkv'),
        trackIndex: 0,
        remuxGop,
        liveVideo: () => liveVideo,
    });
    try {
        // Fast path: live <video> is already at ~12.05s
        const liveShot = new JpegFileMediaFragmentData(remuxedFile, 12_000, 0, 0, false);
        expect(liveShot.error).toBeUndefined();
        await expect(liveShot.dataUrl()).resolves.toEqual(mediaFragmentDataUrl);
        expect(remuxGop).not.toHaveBeenCalled();

        // Arbitrary timestamp path: 62.5s -> GOP starts at 60s -> seek tempVideo to 2.5s
        const retimeShot = liveShot.atTimestamp(62_500);
        const renderPromise = retimeShot.dataUrl();
        await flushAsync();
        await flushAsync();
        expect(remuxGop).toHaveBeenCalledWith(expect.objectContaining({ trackIndex: 0, targetSeconds: 62.5 }));
        expect(tempVideo.currentTime).toBeCloseTo(2.5, 4);
        tempVideo.dispatch('seeked');
        await expect(renderPromise).resolves.toEqual(mediaFragmentDataUrl);
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:remux-gop');
    } finally {
        unregisterFfmpegVideoScreenshotSource(remuxKey);
    }

    const lostShot = new JpegFileMediaFragmentData(remuxedFile, 12_000, 0, 0, false);
    expect(lostShot.error).toBe(MediaFragmentErrorCode.fileLinkLost);
});
