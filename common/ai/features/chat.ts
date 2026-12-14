import type { AiContextUsage, AiMessage, AiTextProvider, AiTextRequest } from '@project/common/ai/ai';
import { aiResponseReserve, languageName } from '@project/common/ai/ai';
import { explainInstructions } from '@project/common/ai/features/explain';

/** A chat message, with a shorter version that a compacted conversation may send in its place. */
export interface ChatMessage extends AiMessage {
    /** The message without the context it carried, such as an explain request without its definitions. */
    readonly brief?: string;
}

/** A conversation, and how much of it compaction has condensed. Every message stays, so the learner can read it. */
export interface ChatHistory<M extends ChatMessage = ChatMessage> {
    readonly messages: readonly M[];
    /** A summary of the messages before `summarized`, which requests send in their place. */
    readonly summary?: string;
    readonly summarized: number;
    /** Messages before this one are sent as their brief, when they have one. */
    readonly briefed: number;
}

export const emptyChatHistory: ChatHistory<never> = { messages: [], summarized: 0, briefed: 0 };

export interface ChatContext {
    /** BCP 47 code of the learner's language, which answers are written in by default. */
    readonly language: string;
    readonly title?: string;
}

/** A conversation filling this much of the context leaves too little room for the next exchange. */
export const fullChatUsage = 1 - aiResponseReserve;

/** Compaction summarizes older messages until the conversation is estimated to fill at most this much. */
const compactedChatUsage = 0.5;

const summaryWordLimit = 150;

/** A summary stops here even if the model runs past its word limit, since a long one frees little and takes long. */
const summaryLengthLimit = 1500;

/** The messages a request sends: those after the summary, older ones as their brief. */
function sentMessages({ messages, summarized, briefed }: ChatHistory): AiMessage[] {
    return messages.slice(summarized).map(({ role, content, brief }, i) => ({
        role,
        content: brief !== undefined && summarized + i < briefed ? brief : content,
    }));
}

/** Continues a conversation that ends with the learner's latest message, which may ask to explain a line. */
export function chatRequest(history: ChatHistory, { language, title }: ChatContext): AiTextRequest {
    const sections = [
        'You are a language tutor in asbplayer, a video player for people who learn languages with subtitles. ' +
            `Answer in ${languageName(language, 'en')} unless the learner writes in or asks for another language. ` +
            'When the learner practices a language, reply in it, briefly correct their mistakes, and keep the ' +
            'conversation going. Answer only what was asked, briefly, without greetings or offers of further help. ' +
            'You may use bold text and bullet lists, but no headings or tables.',
        explainInstructions,
    ];
    if (title) sections.push(`The learner is watching: ${title}. Do not guess at its plot or characters.`);
    if (history.summary) sections.push(`Summary of the conversation so far:\n${history.summary}`);
    return {
        system: sections.join('\n\n'),
        messages: sentMessages(history),
        outputLanguage: language,
        continues: true,
    };
}

/** Characters a request sends, which compare how much context two requests fill. */
const requestLength = ({ system, messages }: AiTextRequest) =>
    (system?.length ?? 0) + messages.reduce((length, { content }) => length + content.length, 0);

/**
 * Where compaction splits the conversation: the first message it keeps as it is, which starts a turn about half of
 * the sent characters in. The last exchange is always kept, so a conversation of one exchange cannot be compacted.
 */
export function compactionPoint(history: ChatHistory): number | undefined {
    const messages = sentMessages(history);
    const total = messages.reduce((length, { content }) => length + content.length, 0);
    const lastTurn = messages.findLastIndex(({ role }) => role === 'user');
    let point: number | undefined;
    let before = 0;
    for (let i = 0; i <= lastTurn; i++) {
        if (i > 0 && messages[i].role === 'user') {
            point = history.summarized + i;
            if (before >= total / 2) break;
        }
        before += messages[i].content.length;
    }
    return point;
}

/** Asks to summarize the messages before the point, along with the summary of those before them. */
export function summaryRequest(history: ChatHistory, point: number, language: string): AiTextRequest {
    const transcript = sentMessages({ ...history, briefed: point })
        .slice(0, point - history.summarized)
        .map(({ role, content }) => `${role === 'user' ? 'Learner' : 'Tutor'}: ${content}`)
        .join('\n\n');
    const earlier = history.summary ? `Summary of the conversation before this part:\n${history.summary}\n\n` : '';
    return {
        system:
            'You summarize a conversation between a language learner and their tutor, so that the tutor can ' +
            'continue it without the full text. Keep the lines that were explained and what they mean, the words ' +
            "and grammar discussed, the learner's mistakes and their corrections, and what the learner said about " +
            `themselves. Quote lines and words in their original language. Write short notes in ` +
            `${languageName(language, 'en')}, under ${summaryWordLimit} words, and nothing else.`,
        // Fenced and followed by the task: given the bare transcript, Gemini Nano often carries it on instead.
        messages: [
            {
                role: 'user',
                content:
                    `${earlier}<conversation>\n${transcript}\n</conversation>\n\n` +
                    `Write the notes on the conversation above, under ${summaryWordLimit} words.`,
            },
        ],
        outputLanguage: language,
    };
}

/** Writes a summary, cut at its last line within the length limit if the model runs past it. */
async function summarize(provider: AiTextProvider, request: AiTextRequest, signal?: AbortSignal): Promise<string> {
    let summary = '';
    for await (const piece of provider.stream(request, signal)) {
        summary += piece;
        if (summary.length > summaryLengthLimit) {
            const lastLine = summary.lastIndexOf('\n', summaryLengthLimit);
            return summary.slice(0, lastLine > summaryLengthLimit / 2 ? lastLine : summaryLengthLimit).trim();
        }
    }
    return summary.trim();
}

export interface CompactedChat<M extends ChatMessage> {
    readonly history: ChatHistory<M>;
    /** How full the compacted conversation leaves the context, estimated from its length. */
    readonly usage?: AiContextUsage;
}

/**
 * Frees context so that the conversation can go on. Older explain requests are sent without their context and
 * definitions first, which costs nothing. If the conversation would still fill more than half the context, the model
 * summarizes its older half. Resolves to undefined when the conversation is too short to compact.
 */
export async function compactChat<M extends ChatMessage>(
    history: ChatHistory<M>,
    usage: AiContextUsage | undefined,
    context: ChatContext,
    provider: AiTextProvider,
    signal?: AbortSignal
): Promise<CompactedChat<M> | undefined> {
    const point = compactionPoint(history);
    if (point === undefined) return undefined;
    const length = requestLength(chatRequest(history, context));
    const estimate = (compacted: ChatHistory) =>
        usage && {
            used: Math.round((usage.used * requestLength(chatRequest(compacted, context))) / length),
            limit: usage.limit,
        };

    const briefed: ChatHistory<M> = { ...history, briefed: Math.max(history.briefed, point) };
    const briefedUsage = estimate(briefed);
    const freed = requestLength(chatRequest(briefed, context)) < length;
    if (freed && briefedUsage && briefedUsage.used <= briefedUsage.limit * compactedChatUsage) {
        return { history: briefed, usage: briefedUsage };
    }

    const summary = await summarize(provider, summaryRequest(history, point, context.language), signal);
    const summarized: ChatHistory<M> = { ...briefed, summary, summarized: point };
    return { history: summarized, usage: estimate(summarized) };
}
