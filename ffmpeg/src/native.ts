import { diagnosticMessageLimit, diagnosticTextLimit } from '@project/ffmpeg/protocol';
import type {
    AudioStreamChunkInfo,
    AudioStreamInfo,
    ExtractedSubtitle,
    FfmpegDiagnostic,
    FfmpegDiagnostics,
    FfmpegRuntimeInfo,
    VideoRemuxChunkInfo,
    VideoRemuxGopInfo,
    VideoRemuxInfo,
} from '@project/ffmpeg/protocol';
import type { InputReader } from '@project/ffmpeg/input-reader';

const uint32Max = 0xffffffff; // Track keys and indexes cross the WASM boundary as uint32_t

export type NativeModule = {
    _asb_runtime_info_json(): number;
    _asb_audio_stream_open(inputSize: number, trackIndex: number): number;
    _asb_audio_stream_read(handle: number): number;
    _asb_audio_stream_seek(handle: number, targetSeconds: number): number;
    _asb_audio_stream_close(handle: number): void;
    _asb_clip_audio(inputSize: number, trackIndex: number, startSeconds: number, endSeconds: number): number;
    _asb_video_remux_open(inputSize: number, trackIndex: number): number;
    _asb_video_remux_read(handle: number): number;
    _asb_video_remux_seek(handle: number, targetSeconds: number): number;
    _asb_video_remux_close(handle: number): void;
    _asb_video_remux_gop(inputSize: number, trackIndex: number, targetSeconds: number): number;
    _asb_last_error(): number;
    _asb_extract_subtitles(inputSize: number, trackKeysPointer: number, count: number): number;
    _malloc(size: number): number;
    _free(pointer: number): void;
    HEAPU8: Uint8Array;
    UTF8ToString(pointer: number): string;
    asbWriteOutput: ((trackKey: number, pointer: number, length: number) => number) | undefined;
    asbReadInput: ((offset: number, pointer: number, length: number) => number) | undefined;
    asbDiagnostic:
        | ((source: FfmpegDiagnostic['source'], level: FfmpegDiagnostic['level'], message: string) => void)
        | undefined;
};

export class NativeBridge {
    private constructor(private readonly module: NativeModule) {}

    static create(module: NativeModule) {
        for (const name of [
            '_asb_runtime_info_json',
            '_asb_audio_stream_open',
            '_asb_audio_stream_read',
            '_asb_audio_stream_seek',
            '_asb_audio_stream_close',
            '_asb_clip_audio',
            '_asb_video_remux_open',
            '_asb_video_remux_read',
            '_asb_video_remux_seek',
            '_asb_video_remux_close',
            '_asb_video_remux_gop',
            '_asb_last_error',
            '_asb_extract_subtitles',
            '_malloc',
            '_free',
            'UTF8ToString',
        ] as const) {
            if (typeof module[name] !== 'function') throw new Error(`Native export ${name} is missing`);
        }
        if (!(module.HEAPU8 instanceof Uint8Array)) throw new Error('Native heap view is missing');
        return new NativeBridge(module);
    }

    inspect(): FfmpegRuntimeInfo {
        return JSON.parse(this.module.UTF8ToString(this.module._asb_runtime_info_json())) as FfmpegRuntimeInfo;
    }

    private collectDiagnostics(onDiagnostics: (diagnostics: FfmpegDiagnostics) => void) {
        const diagnostics: FfmpegDiagnostics = { messages: [], omittedMessages: 0 };
        this.module.asbDiagnostic = (source, level, text) => {
            const message = text.trim().slice(0, diagnosticTextLimit);
            if (message.length === 0) return;
            const previous = diagnostics.messages.at(-1);
            if (previous?.source === source && previous.level === level && previous.message === message) {
                previous.occurrences++;
                return;
            }
            if (diagnostics.messages.length === diagnosticMessageLimit) {
                diagnostics.omittedMessages += diagnostics.messages.shift()!.occurrences;
            }
            diagnostics.messages.push({ source, level, message, occurrences: 1 });
        };
        return () => {
            this.module.asbDiagnostic = undefined;
            try {
                onDiagnostics(diagnostics);
            } catch {
                // Diagnostics must not replace an operation result or its original failure.
            }
        };
    }

    extractSubtitles(
        input: InputReader,
        trackKeys: readonly number[],
        onChunk: (trackKey: number, chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): ExtractedSubtitle[] {
        if (!trackKeys.length) return [];
        if (trackKeys.some((trackKey) => !Number.isInteger(trackKey) || trackKey < 0 || trackKey > uint32Max)) {
            throw new Error('Invalid subtitle track index');
        }
        const size = trackKeys.length * Uint32Array.BYTES_PER_ELEMENT;
        const trackKeysPointer = this.module._malloc(size);
        if (!trackKeysPointer) throw new Error('Could not allocate subtitle arguments');
        let readError: unknown;
        let outputError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.length;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (trackKey, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(trackKey, this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const heap = this.module.HEAPU8;
            const trackKeysView = new DataView(heap.buffer, heap.byteOffset + trackKeysPointer, size);
            trackKeys.forEach((trackKey, position) => {
                trackKeysView.setUint32(position * Uint32Array.BYTES_PER_ELEMENT, trackKey, true);
            });
            const result = this.module._asb_extract_subtitles(input.size, trackKeysPointer, trackKeys.length);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            return JSON.parse(this.module.UTF8ToString(result)) as ExtractedSubtitle[];
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
            this.module._free(trackKeysPointer);
        }
    }

    openAudioStream(
        input: InputReader,
        trackIndex: number,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): AudioStreamInfo {
        if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > uint32Max) {
            throw new Error('Invalid audio track index');
        }
        let readError: unknown;
        let outputError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_handle, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_audio_stream_open(input.size, trackIndex);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            return JSON.parse(this.module.UTF8ToString(result)) as AudioStreamInfo;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }

    readAudioStream(
        handle: number,
        input: InputReader,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): AudioStreamChunkInfo {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) {
            throw new Error('Invalid audio stream handle');
        }
        let readError: unknown;
        let outputError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_handle, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_audio_stream_read(handle);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            return JSON.parse(this.module.UTF8ToString(result)) as AudioStreamChunkInfo;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }

    seekAudioStream(
        handle: number,
        input: InputReader,
        targetSeconds: number,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): void {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) {
            throw new Error('Invalid audio stream handle');
        }
        if (!Number.isFinite(targetSeconds) || targetSeconds < 0) {
            throw new Error('Invalid audio seek target');
        }
        let readError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_audio_stream_seek(handle, targetSeconds);
            if (readError !== undefined) throw readError;
            if (result < 0) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
        } finally {
            this.module.asbReadInput = undefined;
            finishDiagnostics();
        }
    }

    closeAudioStream(handle: number): void {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) return;
        this.module._asb_audio_stream_close(handle);
    }

    clipAudio(
        input: InputReader,
        trackIndex: number,
        startSeconds: number,
        endSeconds: number,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): number {
        if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > uint32Max) {
            throw new Error('Invalid audio track index');
        }
        if (
            !Number.isFinite(startSeconds) ||
            !Number.isFinite(endSeconds) ||
            startSeconds < 0 ||
            endSeconds <= startSeconds
        ) {
            throw new Error('Invalid audio clip bounds');
        }
        let readError: unknown;
        let outputError: unknown;
        let outputBytes = 0;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_trackIndex, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                outputBytes += length;
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_clip_audio(input.size, trackIndex, startSeconds, endSeconds);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!Number.isFinite(result) || result <= 0) {
                throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            }
            if (outputBytes === 0) throw new Error('FFmpeg produced an empty audio clip');
            return result;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }

    openVideoRemux(
        input: InputReader,
        trackIndex: number,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): VideoRemuxInfo {
        if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > uint32Max) {
            throw new Error('Invalid video track index');
        }
        let readError: unknown;
        let outputError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_handle, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_video_remux_open(input.size, trackIndex);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            return JSON.parse(this.module.UTF8ToString(result)) as VideoRemuxInfo;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }

    readVideoRemux(
        handle: number,
        input: InputReader,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): VideoRemuxChunkInfo {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) {
            throw new Error('Invalid video remux handle');
        }
        let readError: unknown;
        let outputError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_handle, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_video_remux_read(handle);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            return JSON.parse(this.module.UTF8ToString(result)) as VideoRemuxChunkInfo;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }

    seekVideoRemux(
        handle: number,
        input: InputReader,
        targetSeconds: number,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): void {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) {
            throw new Error('Invalid video remux handle');
        }
        if (!Number.isFinite(targetSeconds) || targetSeconds < 0) {
            throw new Error('Invalid video seek target');
        }
        let readError: unknown;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_video_remux_seek(handle, targetSeconds);
            if (readError !== undefined) throw readError;
            if (result < 0) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
        } finally {
            this.module.asbReadInput = undefined;
            finishDiagnostics();
        }
    }

    closeVideoRemux(handle: number): void {
        if (!Number.isInteger(handle) || handle <= 0 || handle > uint32Max) return;
        this.module._asb_video_remux_close(handle);
    }

    remuxVideoGop(
        input: InputReader,
        trackIndex: number,
        targetSeconds: number,
        onChunk: (chunk: ArrayBuffer) => void,
        onDiagnostics: (diagnostics: FfmpegDiagnostics) => void
    ): VideoRemuxGopInfo {
        if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > uint32Max) {
            throw new Error('Invalid video track index');
        }
        if (!Number.isFinite(targetSeconds) || targetSeconds < 0) {
            throw new Error('Invalid video screenshot timestamp');
        }
        let readError: unknown;
        let outputError: unknown;
        let outputBytes = 0;
        const finishDiagnostics = this.collectDiagnostics(onDiagnostics);
        this.module.asbReadInput = (offset, pointer, length) => {
            try {
                const bytes = input.readAt(offset, length);
                this.module.HEAPU8.set(bytes, pointer);
                return bytes.byteLength;
            } catch (error) {
                readError = error;
                return -1;
            }
        };
        this.module.asbWriteOutput = (_handle, pointer, length) => {
            if (outputError !== undefined) return -1;
            try {
                onChunk(this.module.HEAPU8.slice(pointer, pointer + length).buffer);
                outputBytes += length;
                return length;
            } catch (error) {
                outputError = error;
                return -1;
            }
        };
        try {
            const result = this.module._asb_video_remux_gop(input.size, trackIndex, targetSeconds);
            if (readError !== undefined) throw readError;
            if (outputError !== undefined) throw outputError;
            if (!result) throw new Error(this.module.UTF8ToString(this.module._asb_last_error()));
            if (outputBytes === 0) throw new Error('FFmpeg produced an empty video screenshot fragment');
            return JSON.parse(this.module.UTF8ToString(result)) as VideoRemuxGopInfo;
        } finally {
            this.module.asbReadInput = undefined;
            this.module.asbWriteOutput = undefined;
            finishDiagnostics();
        }
    }
}
