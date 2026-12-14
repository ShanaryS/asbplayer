import type {
    AiAvailability,
    AiClient,
    AiContextUsage,
    AiTextOptions,
    AiTextProvider,
    AiTextRequest,
    AiTextTask,
    AiUnavailableReason,
} from '@project/common/ai/ai';
import { AiContextFullError, AiUnavailableError } from '@project/common/ai/ai';
import { AiOperationPreemptedError } from '@project/common/ai/operation-queue';
import { asbTrace } from '@project/common/util/log';

/** A provider call serialized so that a context without the providers can ask one that has them. */
export type AiOperation =
    | { readonly kind: 'text-availability'; readonly task: AiTextTask; readonly options?: AiTextOptions }
    | { readonly kind: 'text-generate'; readonly task: AiTextTask; readonly request: AiTextRequest }
    | { readonly kind: 'text-stream'; readonly task: AiTextTask; readonly request: AiTextRequest };

/**
 * What the host sends back: pieces of a streamed response and how full it left the context, then the result or the
 * error.
 */
export type AiHostMessage =
    | { readonly type: 'chunk'; readonly text: string }
    | { readonly type: 'usage'; readonly usage: AiContextUsage }
    | { readonly type: 'result'; readonly value: unknown }
    | {
          readonly type: 'error';
          readonly name: string;
          readonly message: string;
          readonly reason?: AiUnavailableReason;
          readonly usage?: AiContextUsage;
      };

/**
 * One end of a connection that carries a single operation: the client sends it, the host answers, and either
 * side disconnecting ends it. A client disconnecting cancels the operation. Extension ports have this shape.
 */
export interface AiPort<Incoming, Outgoing> {
    postMessage(message: Outgoing): void;
    readonly onMessage: { addListener(listener: (message: Incoming) => void): void };
    readonly onDisconnect: { addListener(listener: () => void): void };
    disconnect(): void;
}

export type AiClientPort = AiPort<AiHostMessage, AiOperation>;
export type AiHostPort = AiPort<AiOperation, AiHostMessage>;

/** Performs an operation that does not stream. */
function runAiOperation(client: AiClient, operation: AiOperation, signal: AbortSignal): Promise<unknown> {
    switch (operation.kind) {
        case 'text-availability':
            return client.text(operation.task).availability(operation.options);
        case 'text-generate':
            return client.text(operation.task).generate(operation.request, signal);
        case 'text-stream':
            throw new Error('Streamed operations have no single result');
    }
}

/** Answers the operation a RemoteAiClient sends over the port, and stops it when the client disconnects. */
export function serveAiPort(client: AiClient, port: AiHostPort): void {
    const controller = new AbortController();
    const post = (message: AiHostMessage) => {
        if (controller.signal.aborted) return;
        try {
            port.postMessage(message);
        } catch {
            controller.abort(); // The client disconnected before the disconnect event arrived
        }
    };
    port.onDisconnect.addListener(() => controller.abort());
    port.onMessage.addListener((operation) => {
        asbTrace('ai/host', 'Serving an operation', { kind: operation.kind, task: operation.task });
        void (async () => {
            try {
                if (operation.kind === 'text-stream') {
                    const chunks = client
                        .text(operation.task)
                        .stream(operation.request, controller.signal, (usage) => post({ type: 'usage', usage }));
                    for await (const text of chunks) post({ type: 'chunk', text });
                    post({ type: 'result', value: undefined });
                } else {
                    post({ type: 'result', value: await runAiOperation(client, operation, controller.signal) });
                }
            } catch (error) {
                post({
                    type: 'error',
                    name: error instanceof Error ? error.name : 'Error',
                    message: error instanceof Error ? error.message : String(error),
                    reason: error instanceof AiUnavailableError ? error.reason : undefined,
                    usage: error instanceof AiContextFullError ? error.usage : undefined,
                });
            }
        })();
    });
}

const hostError = ({ name, message, reason, usage }: Extract<AiHostMessage, { type: 'error' }>) => {
    if (reason !== undefined) return new AiUnavailableError(reason, message);
    if (name === 'AiContextFullError') return new AiContextFullError(usage, message);
    if (name === 'AiOperationPreemptedError') return new AiOperationPreemptedError();
    const error = new Error(message);
    error.name = name;
    return error;
};

/** Yields the chunks of a remote operation and returns its result. Ending early or aborting cancels it. */
async function* remoteOperation(
    connect: () => Promise<AiClientPort>,
    operation: AiOperation,
    signal: AbortSignal | undefined,
    onContextUsage?: (usage: AiContextUsage) => void
): AsyncGenerator<string, unknown> {
    signal?.throwIfAborted();
    const port = await connect();
    const received: AiHostMessage[] = [];
    let disconnected = false;
    let wake: (() => void) | undefined;
    const notify = () => wake?.();
    port.onMessage.addListener((message) => {
        received.push(message);
        notify();
    });
    port.onDisconnect.addListener(() => {
        disconnected = true;
        notify();
    });
    signal?.addEventListener('abort', notify);
    try {
        port.postMessage(operation);
        while (true) {
            signal?.throwIfAborted();
            const message = received.shift();
            if (message === undefined) {
                if (disconnected) throw new Error('The AI host closed the connection before answering');
                await new Promise<void>((resolve) => (wake = resolve));
                continue;
            }
            if (message.type === 'chunk') yield message.text;
            else if (message.type === 'usage') onContextUsage?.(message.usage);
            else if (message.type === 'result') return message.value;
            else throw hostError(message);
        }
    } finally {
        signal?.removeEventListener('abort', notify);
        port.disconnect(); // Stops the host's work when this ends before the result
    }
}

const prepareUnsupported = () =>
    Promise.reject(
        new Error('AI models download from the asbplayer side panel or app, where a click can start the download.')
    );

/**
 * Forwards provider calls to a context that hosts the providers, one connection per call. Responses stream as the
 * host produces them, and aborting a call stops the host's work. Models cannot be downloaded from here, because
 * downloads need a user gesture in the hosting context.
 */
export class RemoteAiClient implements AiClient {
    constructor(private readonly connect: () => Promise<AiClientPort>) {}

    text(task: AiTextTask): AiTextProvider {
        const connect = this.connect;
        return {
            availability: (options) => this.call<AiAvailability>({ kind: 'text-availability', task, options }),
            prepare: prepareUnsupported,
            generate: (request, signal) => this.call<string>({ kind: 'text-generate', task, request }, signal),
            stream: (request, signal, onContextUsage) =>
                remoteOperation(connect, { kind: 'text-stream', task, request }, signal, onContextUsage),
        };
    }

    private async call<R>(operation: AiOperation, signal?: AbortSignal): Promise<R> {
        const operationResult = remoteOperation(this.connect, operation, signal);
        let next = await operationResult.next();
        while (!next.done) next = await operationResult.next();
        return next.value as R;
    }
}

/**
 * Generates on a host that other contexts share, so that one queue orders the work of all of them: a conversation in
 * one context then interrupts glosses another context is choosing. Availability checks and downloads run in this
 * context, because downloads need the click that started them.
 */
export class HostedAiClient implements AiClient {
    constructor(
        private readonly local: AiClient,
        private readonly host: AiClient
    ) {}

    text(task: AiTextTask): AiTextProvider {
        const local = this.local.text(task);
        const host = this.host.text(task);
        return {
            availability: (options) => local.availability(options),
            prepare: (options, onProgress) => local.prepare(options, onProgress),
            generate: (request, signal) => host.generate(request, signal),
            stream: (request, signal, onContextUsage) => host.stream(request, signal, onContextUsage),
        };
    }
}

/** Serves no task, for contexts without built-in AI such as Firefox. */
export class UnavailableAiClient implements AiClient {
    constructor(private readonly reason: AiUnavailableReason) {}

    text(): AiTextProvider {
        return {
            availability: () => this.availability(),
            prepare: () => this.fail(),
            generate: () => this.fail(),
            stream: () => this.failStream(),
        };
    }

    private availability(): Promise<AiAvailability> {
        return Promise.resolve({ state: 'unavailable', reason: this.reason });
    }

    private fail(): Promise<never> {
        return Promise.reject(new AiUnavailableError(this.reason, 'Built-in AI is unavailable here.'));
    }

    // eslint-disable-next-line require-yield
    private async *failStream(): AsyncGenerator<string> {
        await this.fail();
    }
}
