/**
 * Provider-agnostic AI contracts.
 *
 * Features name the task they perform and build their own prompts. Routing decides which provider serves each
 * task, so tasks can use different providers at the same time and a provider can serve several tasks. Providers
 * implement the capability interface below, whether they run in the browser (the Prompt API) or, later, behind an
 * account or an API key.
 */

/** Tasks served by a text-generation provider. */
export const aiTextTasks = ['gloss', 'chat'] as const;
export type AiTextTask = (typeof aiTextTasks)[number];

/**
 * Why a provider cannot serve a task: the browser lacks the API, the device cannot run the model, or the model
 * cannot handle the requested language.
 */
export type AiUnavailableReason = 'browser' | 'device' | 'language';

export type AiAvailability =
    | { readonly state: 'available' }
    /** The provider can serve the task once prepare() downloads what it needs. Browser providers need a user gesture. */
    | { readonly state: 'downloadable' }
    | { readonly state: 'downloading' }
    | { readonly state: 'unavailable'; readonly reason: AiUnavailableReason };

export interface AiMessage {
    readonly role: 'user' | 'assistant';
    readonly content: string;
}

/** Options that change whether a text provider can serve a request, so availability and prepare take them too. */
export interface AiTextOptions {
    /** BCP 47 code of the language the response should be written in, when the feature knows it. */
    readonly outputLanguage?: string;
}

export interface AiTextRequest extends AiTextOptions {
    /** Instructions that frame the whole exchange. */
    readonly system?: string;
    /** The conversation so far, ending with the user turn to answer. */
    readonly messages: readonly AiMessage[];
    /** JSON Schema the response must satisfy. The response is then JSON text. */
    readonly responseSchema?: object;
    /** Sampling temperature. Providers that cannot honor it ignore it. */
    readonly temperature?: number;
    /**
     * Whether the conversation goes on: the next request repeats these messages and the answer, then adds one. A
     * provider may keep what it has read of the conversation, so that the next request reads only its new message.
     */
    readonly continues?: boolean;
}

export type AiProgressCallback = (fraction: number) => void;

/** How much of a model's context a conversation fills, in the provider's unit such as tokens. */
export interface AiContextUsage {
    readonly used: number;
    readonly limit: number;
}

/** The share of a model's context a request leaves free for its response. Requests that leave less are refused. */
export const aiResponseReserve = 0.1;

export interface AiTextProvider {
    availability(options?: AiTextOptions): Promise<AiAvailability>;
    /** Downloads what the provider needs. Call it from a user gesture. */
    prepare(options?: AiTextOptions, onProgress?: AiProgressCallback): Promise<void>;
    generate(request: AiTextRequest, signal?: AbortSignal): Promise<string>;
    /**
     * Yields the response in pieces as the provider produces them. Once the response is complete, reports how full
     * the conversation leaves the model's context, if the provider can tell.
     */
    stream(
        request: AiTextRequest,
        signal?: AbortSignal,
        onContextUsage?: (usage: AiContextUsage) => void
    ): AsyncIterable<string>;
}

/** The entry point features use. Each context supplies an implementation that can reach the providers. */
export interface AiClient {
    text(task: AiTextTask): AiTextProvider;
}

/** Plain data so that routing can later be stored in settings and chosen per task. */
export type AiTextProviderConfig = { readonly kind: 'browser-prompt' };

export interface AiRouting {
    readonly text: Readonly<Record<AiTextTask, AiTextProviderConfig>>;
}

const browserPrompt: AiTextProviderConfig = { kind: 'browser-prompt' };

export const defaultAiRouting: AiRouting = {
    text: { gloss: browserPrompt, chat: browserPrompt },
};

/** Thrown when a provider is asked to work while it cannot. */
export class AiUnavailableError extends Error {
    constructor(
        readonly reason: AiUnavailableReason,
        message: string
    ) {
        super(message);
        this.name = 'AiUnavailableError';
    }
}

/** Thrown when a request does not leave room in the model's context for its response. */
export class AiContextFullError extends Error {
    constructor(
        /** The context the request would have filled, if the provider can tell. */
        readonly usage: AiContextUsage | undefined,
        message = "The request does not fit in the model's context."
    ) {
        super(message);
        this.name = 'AiContextFullError';
    }
}

/** The name of a language given as a BCP 47 code, written in the display language. */
export const languageName = (language: string, displayLanguage: string) =>
    new Intl.DisplayNames([displayLanguage], { type: 'language' }).of(language) ?? language;

/** Converts asbplayer's locale codes, such as pt_BR, to BCP 47. */
export const bcp47Language = (language: string) => language.replace('_', '-');
