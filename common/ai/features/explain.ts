import type { SubtitleModel } from '@project/common';
import { subtitleContext, subtitleText } from '@project/common/ai/features/subtitle-context';
import type { SubtitleContext } from '@project/common/ai/features/subtitle-context';
import { Yomitan } from '@project/common/integrations/yomitan';
import type { TermSense } from '@project/common/integrations/yomitan';
import type { DictionaryTrack } from '@project/common/settings';
import { isTokenStatusKnown, TokenState } from '@project/common/settings';
import { getContiguousReading, HAS_LETTER_REGEX } from '@project/common/util';

/** Lines before and after the explained line that an explain request includes. */
export const explainContextLineCount = 3;

const maxExplainedWords = 8;
const maxSensesPerWord = 3;
const maxSenseLength = 120; // Characters. Definitions are for the model to condense, not to quote at length.

/**
 * How the chat answers explain requests. The chat's instructions include them. Small models fill every topic a
 * prompt lists, so these ask for a translation and the unknown words only, and forbid the rest explicitly.
 */
export const explainInstructions =
    'When the learner asks you to explain a subtitle line, first give a natural translation of the line. Then give ' +
    'one short bullet for each word the learner does not know, with what it means in this line, based on the ' +
    'dictionary definitions given. Explain whole words as the line writes them, never single characters or words ' +
    'the line does not have. Give a reading only where the request gives one, never one of your own. Add a bullet ' +
    'for a grammar pattern only if the line cannot be understood without it. Only if the line clearly has wordplay, ' +
    'an unusual tone or a cultural reference, add one sentence about it. Write nothing else: keep the answer under ' +
    '80 words, never mention something the line does not have, and do not greet, summarize, offer further help, ' +
    'use headings or write romanization. Do not guess who is speaking or what happens beyond the given lines. A ' +
    'line can be part of a sentence that continues in the next line: explain only the line, using the other lines ' +
    'to understand it.';

/** A word of the explained line that the learner does not know. */
export interface ExplainWord {
    readonly text: string;
    /** The word's reading when it differs from its text, such as kana for kanji. */
    readonly reading?: string;
}

/**
 * The words of the line that the learner does not know, by the statuses annotations gave them. Undefined when the
 * line has no word statuses, so that the request does not claim the learner knows every word.
 */
export function unknownWords(subtitle: SubtitleModel): ExplainWord[] | undefined {
    const tokens = subtitle.tokenization?.tokens.filter((token) => typeof token.status === 'number');
    if (!tokens?.length) return undefined;
    const words = new Map<string, ExplainWord>();
    for (const token of tokens) {
        if (isTokenStatusKnown(token.status!) || token.states.includes(TokenState.IGNORED)) continue;
        const text = subtitle.text.substring(token.pos[0], token.pos[1]).trim();
        if (!HAS_LETTER_REGEX.test(text) || words.has(text)) continue;
        const reading = token.readings.length ? getContiguousReading(text, token) : undefined;
        words.set(text, { text, reading: reading && reading !== text ? reading : undefined });
    }
    return [...words.values()].slice(0, maxExplainedWords);
}

const condensedSense = ({ text }: TermSense) =>
    text.length > maxSenseLength ? `${text.slice(0, maxSenseLength - 1)}…` : text;

function wordsSection(words: readonly ExplainWord[] | undefined, senses: ReadonlyMap<string, readonly TermSense[]>) {
    if (words === undefined) {
        return 'There is no list of the words the learner does not know, so explain only the hardest few.';
    }
    if (!words.length) return 'The learner knows every word in this line.';
    const lines = words.map(({ text, reading }) => {
        const definitions = (senses.get(text) ?? []).slice(0, maxSensesPerWord).map(condensedSense);
        const word = reading ? `${text} (${reading})` : text;
        return definitions.length ? `- ${word}: ${definitions.join(' | ')}` : `- ${word}`;
    });
    return `Words the learner does not know, with dictionary definitions:\n${lines.join('\n')}`;
}

const briefPrompt = (line: string) => `Explain this subtitle line:\n${line}`;

/** Renders an explain request from the line, its context and the learner's unknown words with their definitions. */
export function explainPrompt(
    context: SubtitleContext,
    words: readonly ExplainWord[] | undefined,
    senses: ReadonlyMap<string, readonly TermSense[]>
): string {
    const sections = [briefPrompt(context.text)];
    const contextLines = [];
    if (context.previousLines.length) contextLines.push(`Before:\n${context.previousLines.join('\n')}`);
    if (context.nextLines.length) contextLines.push(`After:\n${context.nextLines.join('\n')}`);
    if (context.referenceLines.length) {
        contextLines.push(
            `Shown at the same time on other subtitle tracks, often a loose translation:\n${context.referenceLines.join('\n')}`
        );
    }
    if (contextLines.length) sections.push(`Context only, do not explain it:\n${contextLines.join('\n')}`);
    sections.push(wordsSection(words, senses));
    return sections.join('\n\n');
}

/** A request to explain a subtitle line in the chat, ready to send. */
export interface ExplainRequest {
    /** The line's text, which the conversation shows in place of the request. */
    readonly line: string;
    /** The request with the line's context and the learner's unknown words with their definitions. */
    readonly content: string;
    /** The request with the line alone, which is all of it that a compacted conversation keeps. */
    readonly brief: string;
}

/** An explain request the learner made, which the time tells apart from an earlier one for the same line. */
export interface ExplainTarget {
    readonly request: ExplainRequest;
    readonly requestedAt: number;
}

export interface ExplainOptions {
    /** Dictionary definitions of a word of the line. Failures leave the word without definitions. */
    readonly senses: (word: string) => Promise<readonly TermSense[]>;
    /** Tracks whose lines add nothing, such as machine translations. */
    readonly excludedTracks?: ReadonlySet<number>;
}

/** Asks the chat to explain a subtitle line, so that later questions in the conversation can refer to it. */
export async function explainRequest(
    subtitles: readonly SubtitleModel[],
    subtitle: SubtitleModel & { readonly index: number },
    { senses, excludedTracks }: ExplainOptions
): Promise<ExplainRequest> {
    const position = subtitles.findIndex((s) => s.index === subtitle.index);
    // Subtitles replaced since the request leave the line without its context.
    const context =
        position < 0
            ? { text: subtitleText(subtitle), previousLines: [], nextLines: [], referenceLines: [] }
            : subtitleContext(subtitles, position, explainContextLineCount, excludedTracks);
    const words = unknownWords(subtitle);
    const definitions = new Map(
        await Promise.all((words ?? []).map(async ({ text }) => [text, await senses(text).catch(() => [])] as const))
    );
    return {
        line: context.text,
        content: explainPrompt(context, words, definitions),
        brief: briefPrompt(context.text),
    };
}

/** Explanations go ahead without the definitions of words a slow or stopped dictionary cannot look up in time. */
const sensesTimeoutMs = 3000;

const withTimeout = <T>(promise: Promise<T>, timeoutMs: number) =>
    Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out')), timeoutMs)),
    ]);

/** Asks to explain the subtitle with the definitions Yomitan finds in time for the subtitle's dictionary track. */
export function explainSubtitle(
    subtitles: readonly SubtitleModel[],
    subtitle: SubtitleModel & { readonly index: number },
    dictionaryTracks: readonly DictionaryTrack[]
): Promise<ExplainRequest> {
    const dictionaryTrack = dictionaryTracks[subtitle.track];
    const yomitan = dictionaryTrack && new Yomitan(dictionaryTrack);
    return explainRequest(subtitles, subtitle, {
        senses: async (word) => (yomitan ? withTimeout(yomitan.senses(word), sensesTimeoutMs) : []),
    });
}
