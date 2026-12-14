import type {
    AiAvailability,
    AiContextUsage,
    AiMessage,
    AiProgressCallback,
    AiTextOptions,
    AiTextProvider,
    AiTextRequest,
    AiUnavailableReason,
} from '@project/common/ai/ai';
import { AiContextFullError, AiUnavailableError, aiResponseReserve } from '@project/common/ai/ai';
import { asbTrace } from '@project/common/util/log';

/** The subset of Chrome's Prompt API (https://developer.chrome.com/docs/ai/prompt-api) this provider uses. */
type BrowserAiAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

interface LanguageModelPrompt {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

interface LanguageModelExpected {
    type: 'text';
    languages?: string[];
}

interface DownloadMonitor {
    addEventListener(type: 'downloadprogress', listener: (event: { loaded: number }) => void): void;
}

interface LanguageModelCreateOptions {
    initialPrompts?: LanguageModelPrompt[];
    expectedInputs?: LanguageModelExpected[];
    expectedOutputs?: LanguageModelExpected[];
    temperature?: number;
    topK?: number;
    signal?: AbortSignal;
    monitor?: (monitor: DownloadMonitor) => void;
}

interface LanguageModelSession {
    prompt(input: string, options?: { signal?: AbortSignal; responseConstraint?: object }): Promise<string>;
    promptStreaming(
        input: string,
        options?: { signal?: AbortSignal; responseConstraint?: object }
    ): ReadableStream<string>;
    destroy(): void;
    /** Tokens the session holds and can hold. */
    readonly contextUsage?: number;
    readonly contextWindow?: number;
    /** Tokens an input would add. */
    measureContextUsage?(input: string, options?: { signal?: AbortSignal }): Promise<number>;
    /** The same as the above in older versions of Chrome. */
    readonly inputUsage?: number;
    readonly inputQuota?: number;
    measureInputUsage?(input: string, options?: { signal?: AbortSignal }): Promise<number>;
}

interface LanguageModelParams {
    defaultTopK: number;
    maxTemperature: number;
}

export interface LanguageModelStatic {
    availability(options?: LanguageModelCreateOptions): Promise<BrowserAiAvailability>;
    create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>;
    /** Only exposed to extensions, where it resolves to null while the model is unavailable. */
    params?: () => Promise<LanguageModelParams | null>;
}

const languageModel = (): LanguageModelStatic | undefined =>
    (globalThis as unknown as { LanguageModel?: LanguageModelStatic }).LanguageModel;

export const toAiAvailability = (
    availability: BrowserAiAvailability,
    unavailableReason: AiUnavailableReason
): AiAvailability =>
    availability === 'unavailable' ? { state: 'unavailable', reason: unavailableReason } : { state: availability };

export const downloadMonitor = (onProgress: AiProgressCallback | undefined) =>
    onProgress &&
    ((monitor: DownloadMonitor) => monitor.addEventListener('downloadprogress', (e) => onProgress(e.loaded)));

const languageOptions = ({ outputLanguage }: AiTextOptions = {}): LanguageModelCreateOptions => ({
    expectedInputs: [{ type: 'text' }],
    expectedOutputs: [{ type: 'text', ...(outputLanguage === undefined ? {} : { languages: [outputLanguage] }) }],
});

/** What a session is created with, which it cannot change. */
type SessionSetup = Pick<AiTextRequest, 'system' | 'outputLanguage' | 'temperature'>;

/** A session kept for the next request of a conversation. */
interface KeptSession {
    readonly session: LanguageModelSession;
    readonly setup: SessionSetup;
    /** The messages the session has read. */
    readonly messages: readonly AiMessage[];
    readonly expiry: ReturnType<typeof setTimeout>;
}

/** A kept session holds the model's memory, so it goes after a while unused. */
const keptSessionIdleMs = 10 * 60 * 1000;

const sameSetup = (a: SessionSetup, b: SessionSetup) =>
    a.system === b.system && a.outputLanguage === b.outputLanguage && a.temperature === b.temperature;

const sameMessages = (a: readonly AiMessage[], b: readonly AiMessage[]) =>
    a.length === b.length && a.every((message, i) => message.role === b[i].role && message.content === b[i].content);

/**
 * Serves text tasks with the model built into the browser. Each request gets its own session, except that the
 * session of a conversation that continues is kept for its next request. Reading a conversation takes the model about
 * as long as writing several answers, so a kept session answers much sooner.
 */
export class BrowserPromptProvider implements AiTextProvider {
    private kept?: KeptSession;

    async availability(options?: AiTextOptions): Promise<AiAvailability> {
        const api = languageModel();
        if (!api) return { state: 'unavailable', reason: 'browser' };
        const availability = await api.availability(languageOptions(options));
        if (availability !== 'unavailable' || options?.outputLanguage === undefined) {
            return toAiAvailability(availability, 'device');
        }
        // The model may run on this device but not write the requested language.
        return toAiAvailability(availability, (await api.availability()) === 'unavailable' ? 'device' : 'language');
    }

    async prepare(options?: AiTextOptions, onProgress?: AiProgressCallback): Promise<void> {
        // create() runs before any await so that a download still sees the user gesture that started it.
        const session = await this.api().create({ ...languageOptions(options), monitor: downloadMonitor(onProgress) });
        session.destroy();
    }

    async generate(request: AiTextRequest, signal?: AbortSignal): Promise<string> {
        const { session, input } = await this.session(request, signal);
        let response: string | undefined;
        try {
            response = await session.prompt(input, { signal, responseConstraint: request.responseSchema });
            return response;
        } finally {
            this.release(session, request, response);
        }
    }

    async *stream(
        request: AiTextRequest,
        signal?: AbortSignal,
        onContextUsage?: (usage: AiContextUsage) => void
    ): AsyncIterable<string> {
        const { session, input } = await this.session(request, signal);
        let response = '';
        let complete = false;
        try {
            const reader = session
                .promptStreaming(input, { signal, responseConstraint: request.responseSchema })
                .getReader();
            const promptedAt = Date.now();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!response) asbTrace('ai/prompt', 'First words', { ms: Date.now() - promptedAt });
                    response += value;
                    yield value;
                }
            } finally {
                void reader.cancel().catch(() => undefined); // Stops generation when the consumer stops early
            }
            const usage = contextUsage(session);
            if (usage) onContextUsage?.(usage);
            complete = true;
        } finally {
            this.release(session, request, complete ? response : undefined);
        }
    }

    private api(): LanguageModelStatic {
        const api = languageModel();
        if (!api) throw new AiUnavailableError('browser', 'This browser does not provide the Prompt API.');
        return api;
    }

    /** A session that has read the request up to its last message, which is the input to prompt with. */
    private async session(request: AiTextRequest, signal: AbortSignal | undefined) {
        const api = this.api();
        const last = request.messages[request.messages.length - 1];
        if (last?.role !== 'user') throw new Error('A text request must end with a user message');
        const history = request.messages.slice(0, -1);
        const requestedAt = Date.now();
        const kept = this.takeKept(request, history);
        const session =
            kept ??
            (await api
                .create({
                    ...languageOptions(request),
                    ...(await this.sampling(api, request.temperature)),
                    initialPrompts: [
                        ...(request.system === undefined ? [] : [{ role: 'system' as const, content: request.system }]),
                        ...history,
                    ],
                    signal,
                })
                .catch((error: unknown) => {
                    // Chrome refuses to create a session whose initial prompts do not fit in its context.
                    const tooLong = error instanceof Error && error.name === 'QuotaExceededError';
                    throw tooLong ? new AiContextFullError(undefined) : error;
                }));
        asbTrace('ai/prompt', 'Session ready', { reused: kept !== undefined, ms: Date.now() - requestedAt });
        try {
            await checkRoomForResponse(session, last.content, signal);
        } catch (error) {
            // A refused message leaves the session as it was, ready for a shorter one or a compacted conversation.
            if (request.continues && error instanceof AiContextFullError) this.keep(session, request, history);
            else session.destroy();
            throw error;
        }
        return { session, input: last.content };
    }

    /**
     * Takes the kept session if it has read exactly this history. A continuing conversation that differs, such as a
     * new or compacted one, replaces the kept session, which can then go.
     */
    private takeKept(request: AiTextRequest, history: readonly AiMessage[]) {
        const kept = this.kept;
        if (!kept) return;
        const matches = sameSetup(kept.setup, request) && sameMessages(kept.messages, history);
        if (!matches && !request.continues) return;
        this.kept = undefined;
        clearTimeout(kept.expiry);
        if (matches) return kept.session;
        kept.session.destroy();
    }

    private keep(session: LanguageModelSession, setup: SessionSetup, messages: readonly AiMessage[]) {
        if (this.kept) {
            clearTimeout(this.kept.expiry);
            this.kept.session.destroy();
        }
        const expiry = setTimeout(() => {
            if (this.kept?.session !== session) return;
            this.kept = undefined;
            session.destroy();
        }, keptSessionIdleMs);
        this.kept = { session, setup, messages, expiry };
    }

    /** Keeps the session of a continuing conversation once answered, and otherwise ends it. */
    private release(session: LanguageModelSession, request: AiTextRequest, response: string | undefined) {
        if (request.continues && response !== undefined) {
            this.keep(session, request, [...request.messages, { role: 'assistant', content: response }]);
        } else {
            session.destroy();
        }
    }

    private async sampling(api: LanguageModelStatic, temperature: number | undefined) {
        const params = temperature === undefined ? undefined : await api.params?.();
        if (temperature === undefined || !params) return {}; // Sampling options are rejected outside extensions
        return { temperature: Math.min(temperature, params.maxTemperature), topK: params.defaultTopK }; // Both or neither
    }
}

function contextUsage(session: LanguageModelSession): AiContextUsage | undefined {
    const limit = session.contextWindow ?? session.inputQuota;
    const used = session.contextUsage ?? session.inputUsage;
    return limit === undefined || used === undefined ? undefined : { used, limit };
}

/** Refuses an input that would leave too little of the context for the response, where Chrome can measure it. */
async function checkRoomForResponse(session: LanguageModelSession, input: string, signal: AbortSignal | undefined) {
    const usage = contextUsage(session);
    const measure = session.measureContextUsage ?? session.measureInputUsage;
    if (!usage || !measure) return;
    const used = usage.used + (await measure.call(session, input, { signal }));
    if (used > usage.limit * (1 - aiResponseReserve)) throw new AiContextFullError({ used, limit: usage.limit });
}
