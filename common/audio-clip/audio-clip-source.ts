export interface FfmpegAudioClipSource {
    readonly file: File;
    readonly trackIndex: number;
    readonly clipAudio: (options: {
        file: File;
        trackIndex: number;
        startMs: number;
        endMs: number;
        signal?: AbortSignal;
    }) => Promise<Blob>;
}

const audioClipSourcesByKey = new Map<string, FfmpegAudioClipSource>();

export const registerFfmpegAudioClipSource = (key: string, source: FfmpegAudioClipSource) => {
    audioClipSourcesByKey.set(key, source);
};

export const unregisterFfmpegAudioClipSource = (key: string) => {
    audioClipSourcesByKey.delete(key);
};

export const getFfmpegAudioClipSource = (key: string) => audioClipSourcesByKey.get(key);

export const hasFfmpegAudioClipSource = (key: string) => audioClipSourcesByKey.has(key);
