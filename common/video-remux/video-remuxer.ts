export interface OnDemandVideoRemuxOptions {
    readonly file: File;
    readonly fileId: string;
    readonly trackIndex: number;
    readonly mimeType: string;
    readonly signal: AbortSignal;
}

export interface OnDemandVideoRemuxChunk {
    readonly start: number;
    readonly end: number;
    readonly eof: boolean;
    readonly data: ArrayBuffer;
}

export interface OnDemandVideoRemuxStream {
    readonly durationSec: number;
    readonly mimeType: string;
    readonly initSegment: ArrayBuffer;
    readChunk(): Promise<OnDemandVideoRemuxChunk>;
    seek(targetSec: number): Promise<void>;
    dispose(): void;
}

export interface VideoRemuxGopOptions {
    readonly file: File;
    readonly trackIndex: number;
    readonly targetSeconds: number;
    readonly signal?: AbortSignal;
}

export interface VideoRemuxGopResult {
    readonly blob: Blob;
    readonly startSeconds: number;
    readonly endSeconds: number;
}

/** Shared UI depends on this interface; the website supplies the FFmpeg implementation. */
export interface VideoRemuxHost {
    openVideoRemux(options: OnDemandVideoRemuxOptions): Promise<OnDemandVideoRemuxStream>;
    remuxVideoGop(options: VideoRemuxGopOptions): Promise<VideoRemuxGopResult>;
}

export type VideoRemuxState =
    | { readonly state: 'idle'; readonly remuxId?: never; readonly error?: never }
    | {
          readonly state: 'remuxing';
          readonly remuxId: number;
          readonly file: File;
          readonly fileId: string;
          readonly trackIndex: number;
          readonly mimeType: string;
          readonly codec: string;
          readonly remuxKey: string;
          readonly error?: never;
      }
    | { readonly state: 'failed'; readonly remuxId?: never; readonly error: unknown };
