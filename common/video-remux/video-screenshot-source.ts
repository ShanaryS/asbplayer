import type { VideoRemuxGopOptions, VideoRemuxGopResult } from '@project/common/video-remux/video-remuxer';

export interface FfmpegVideoScreenshotSource {
    readonly file: File;
    readonly trackIndex: number;
    readonly remuxGop: (options: VideoRemuxGopOptions) => Promise<VideoRemuxGopResult>;
    /** Optional live <video> element playing this remuxed file (fast path when timestamp matches currentTime). */
    readonly liveVideo?: () => HTMLVideoElement | undefined;
}

const videoScreenshotSourcesByKey = new Map<string, FfmpegVideoScreenshotSource>();

export const registerFfmpegVideoScreenshotSource = (key: string, source: FfmpegVideoScreenshotSource) => {
    videoScreenshotSourcesByKey.set(key, source);
};

export const unregisterFfmpegVideoScreenshotSource = (key: string) => {
    videoScreenshotSourcesByKey.delete(key);
};

export const getFfmpegVideoScreenshotSource = (key: string) => videoScreenshotSourcesByKey.get(key);

export const hasFfmpegVideoScreenshotSource = (key: string) => videoScreenshotSourcesByKey.has(key);
