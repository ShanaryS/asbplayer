import { createFfmpegSession } from '@project/ffmpeg/session';
import type { FfmpegWorker } from '@project/ffmpeg/session';
import { ffmpegMetadata } from '@project/ffmpeg/metadata';
import type { WorkerReply, WorkerRequest } from '@project/ffmpeg/protocol';
import type { AudioClipOptions, AudioTranscodeHost, OnDemandAudioStreamOptions } from '@project/common/audio-transcode';
import { clipAudioTrack, openAudioStreamTrack } from '@project/common/audio-transcode/ffmpeg-audio-transcoder';

export const webmHeader = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff, 0x15, 0x49, 0xa9, 0x66, 0x92, 0x2a, 0xd7, 0xb1, 0x83,
    0x0f, 0x42, 0x40, 0x44, 0x89, 0x88, 0x40, 0x69, 0x00, 0, 0, 0, 0, 0,
]);

// A worker is the native execution boundary. Sessions and feature orchestration remain real.
export class TestWorker implements FfmpegWorker {
    readonly target = new EventTarget();
    active = true;
    input?: Blob;
    pending?: WorkerRequest;
    readonly started: Promise<void>;
    private start!: () => void;

    constructor(private readonly host: TestHost) {
        this.started = new Promise((resolve) => {
            this.start = resolve;
        });
    }

    postMessage(request: WorkerRequest) {
        this.pending = request;
        if (request.operation === 'openAudioStream' || request.operation === 'clipAudio') {
            this.input = request.input;
            this.start();
            if (!this.host.autoComplete) return;
        }
        if (request.operation === 'initialize' && !this.host.autoInitialize) {
            this.start();
            return;
        }
        queueMicrotask(() => this.complete());
    }

    complete() {
        const request = this.pending!;
        const diagnostics = { messages: [], omittedMessages: 0 };
        let reply: WorkerReply;
        if (request.operation === 'openAudioStream') {
            const error = this.host.error;
            if (!error) this.chunk(webmHeader.slice().buffer);
            reply = error
                ? { ...request, ok: false, error: { code: 'native', message: error }, diagnostics }
                : {
                      ...request,
                      ok: true,
                      result: {
                          handle: 1,
                          duration: 5,
                          mimeType: 'audio/webm; codecs="opus"',
                      },
                      diagnostics,
                  };
        } else if (request.operation === 'readAudioStream') {
            this.chunk(new Uint8Array([1, 2, 3]).buffer);
            reply = { ...request, ok: true, result: { start: 0, end: 2, eof: true }, diagnostics };
        } else if (request.operation === 'seekAudioStream' || request.operation === 'closeAudioStream') {
            reply = { ...request, ok: true, result: null, diagnostics };
        } else if (request.operation === 'clipAudio') {
            const error = this.host.error;
            if (!error) {
                this.chunk(webmHeader.slice().buffer);
                this.chunk(new Uint8Array([1, 2, 3]).buffer);
            }
            reply = error
                ? { ...request, ok: false, error: { code: 'native', message: error }, diagnostics }
                : { ...request, ok: true, result: 2, diagnostics };
        } else {
            reply = {
                ...request,
                ok: true,
                diagnostics,
                result: {
                    ...ffmpegMetadata,
                    ffmpegConfiguration: '',
                    ffmpegLicense: '',
                    libraries: [],
                    linkedLibraries: [],
                    operations: ['inspect', 'streamAudio', 'clipAudio'],
                },
            };
        }
        this.target.dispatchEvent(new MessageEvent('message', { data: reply }));
    }

    chunk(chunk: ArrayBuffer) {
        const request = this.pending!;
        this.target.dispatchEvent(
            new MessageEvent('message', {
                data: { sessionId: request.sessionId, requestId: request.requestId, type: 'chunk', chunk },
            })
        );
    }

    terminate() {
        this.active = false;
    }
    addEventListener(type: 'message' | 'error' | 'messageerror', listener: EventListener) {
        this.target.addEventListener(type, listener);
    }
    removeEventListener(type: 'message' | 'error' | 'messageerror', listener: EventListener) {
        this.target.removeEventListener(type, listener);
    }
}

export class TestHost implements AudioTranscodeHost {
    supportsAudioPlayback = () => true;
    autoInitialize = true;
    autoComplete = true;
    error?: string;
    prepareError?: Error;
    readonly workers: TestWorker[] = [];
    acquireRuntime = async (signal: AbortSignal) => {
        const session = this.createSession({ signal });
        try {
            const runtime = await session.load({ signal });
            return { sessionId: session.id, runtime, release: () => session.dispose() };
        } catch (error) {
            session.dispose();
            throw error;
        }
    };
    openAudioStream = (options: OnDemandAudioStreamOptions) =>
        openAudioStreamTrack({ ...options, acquireRuntime: this.acquireRuntime });
    clipAudio = (options: AudioClipOptions) => clipAudioTrack({ ...options, createSession: this.createSession });
    createSession = ({ signal }: { signal: AbortSignal }) =>
        createFfmpegSession({
            signal,
            onDiagnostics: () => {},
            workerFactory: () => {
                const worker = new TestWorker(this);
                this.workers.push(worker);
                return worker;
            },
            prepareAssets: async () => {
                if (this.prepareError) throw this.prepareError;
                return {
                    workerURL: 'blob:worker',
                    coreURL: 'blob:core',
                    wasmURL: 'blob:wasm',
                    dispose() {},
                };
            },
        });
}
