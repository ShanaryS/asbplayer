import type { TranscodedAudioPayload } from '@project/common';

export interface OnDemandAudioStreamOptions {
    readonly file: File;
    readonly fileId: string;
    readonly trackIndex: number;
    readonly signal: AbortSignal;
}

export interface OnDemandAudioStreamChunk {
    readonly start: number;
    readonly end: number;
    readonly eof: boolean;
    readonly data: ArrayBuffer;
}

export interface OnDemandAudioStream {
    readonly durationSec: number;
    readonly mimeType: string;
    readonly initSegment: ArrayBuffer;
    readChunk(): Promise<OnDemandAudioStreamChunk>;
    seek(targetSec: number): Promise<void>;
    dispose(): void;
}

export interface AudioClipOptions {
    readonly file: File;
    readonly trackIndex: number;
    readonly startMs: number;
    readonly endMs: number;
    readonly signal?: AbortSignal;
}

/** Shared UI depends on this interface; the website supplies the FFmpeg implementation. */
export interface AudioTranscodeHost {
    supportsAudioPlayback(): boolean;
    openAudioStream(options: OnDemandAudioStreamOptions): Promise<OnDemandAudioStream>;
    clipAudio(options: AudioClipOptions): Promise<Blob>;
}

/** Conversion data is carried only by the state that can use it. */
export type AudioConversion =
    | { readonly state: 'idle'; readonly conversionId?: never; readonly error?: never }
    | {
          readonly state: 'pending';
          /** Probing or opening an explicit audio track choice before streaming begins. */
          readonly conversionId?: never;
          readonly error?: never;
      }
    | {
          readonly state: 'on-demand';
          readonly conversionId: number;
          readonly file: File;
          readonly fileId: string;
          readonly trackIndex: number;
          readonly clipKey: string;
          readonly error?: never;
      }
    | { readonly state: 'failed'; readonly conversionId?: never; readonly error: unknown };

export type AudioConversionState = AudioConversion['state'];

/** True while playback must use converted audio instead of the video element's own audio track. */
export const usesConvertedAudio = (state: AudioConversionState): boolean =>
    state === 'pending' || state === 'on-demand';

/** Mining can proceed immediately when no conversion is required or the on-demand clip source is ready. */
export const canMineWithAudio = (source: TranscodedAudioPayload): boolean =>
    !source.required || source.state === 'on-demand';
