import type { Tokenization } from '@project/common';
import type { AiAvailability, AiTextProvider } from '@project/common/ai/ai';
import { AiOperationPreemptedError } from '@project/common/ai/operation-queue';
import type { SubtitleContext } from '@project/common/ai/features/subtitle-context';
import type { TermSense } from '@project/common/integrations/yomitan';
import { asbError, asbTrace } from '@project/common/util/log';

const maxGlossLength = 16; // Characters. Glosses sit under words, so longer ones wrap or get cut off.
const maxSensesPerWord = 8; // Bounds the prompt for words with many entries
const availabilityRecheckMs = 60_000;
/** A model that is being or can be downloaded is checked this often, so that glosses start soon after it is ready. */
const downloadRecheckMs = 10_000;
const maxRememberedLines = 2000;
const pastLinePenalty = 4; // Lines behind the playhead matter less than lines about to show

const glossesSchema = {
    type: 'object',
    properties: {
        glosses: {
            type: 'array',
            items: {
                type: 'object',
                properties: { word: { type: 'integer' }, sense: { type: 'integer' }, gloss: { type: 'string' } },
                required: ['word', 'sense', 'gloss'],
            },
        },
    },
    required: ['glosses'],
};

const system =
    "You write glosses shown under words in a language learner's subtitles. For each numbered word, pick the " +
    'dictionary sense that fits how the word is used in the sentence, and gloss it with the one word that best ' +
    'translates it in this sentence. Use a short phrase only when no single word fits, and never list ' +
    `alternatives. A gloss has at most ${maxGlossLength} characters, in the language of the dictionary text, ` +
    'without brackets or grammar labels. If no listed sense fits the sentence, set sense to 0 and write a gloss ' +
    'that does.';

/** Small models list alternatives despite the instructions, and only the first fits under a word. */
const alternativesSeparator = /[,;/、；，]/u;

export interface GlossLine extends Omit<SubtitleContext, 'text'> {
    readonly track: number;
    /** The line's text, which token positions refer to. */
    readonly text: string;
    readonly tokenization: Tokenization;
    /** Lines near the playhead are refined first. */
    readonly startMs: number;
}

export interface ContextualGlossesOptions {
    senses: (track: number, token: string) => Promise<readonly TermSense[]>;
    mediaTimeMs: () => number | undefined;
    /** Called when glosses for a line become available, so that its owner can apply and publish them. */
    onLineRefined: (track: number, text: string) => void;
}

interface GlossCandidate {
    /** The token's start position, which identifies it within the line. */
    readonly start: number;
    readonly text: string;
}

const glossCandidates = ({ text, tokenization }: GlossLine): GlossCandidate[] =>
    tokenization.tokens
        .filter((token) => typeof token.gloss === 'string') // Tokens the user wants glossed and Yomitan knows
        .map((token) => ({ start: token.pos[0], text: text.slice(token.pos[0], token.pos[1]).trim() }));

const lineKey = (line: GlossLine, candidates: readonly GlossCandidate[]) =>
    `${line.track}\u0000${line.text}\u0000${candidates.map(({ start }) => start).join(',')}`;

const shortened = (gloss: string) => {
    const first = gloss.split(alternativesSeparator)[0];
    const characters = Array.from(first.trim().replace(/^["'「『]+|["'」』]+$/gu, ''));
    return characters.length > maxGlossLength
        ? `${characters.slice(0, maxGlossLength - 1).join('')}…`
        : characters.join('');
};

/**
 * Replaces each token's first dictionary gloss with a short gloss of the sense that fits the line, chosen by a
 * text provider from all of the token's dictionary senses. Lines are refined one at a time in the background.
 */
export class ContextualGlosses {
    /** Glosses by token start for each refined line, or null when refinement failed. */
    private readonly glossesByLineKey = new Map<string, ReadonlyMap<number, string> | null>();
    private readonly pendingLinesByKey = new Map<string, GlossLine>();
    private running = false;
    /** Aborts the request in flight when the subtitles it refines are replaced. */
    private abort = new AbortController();
    private availabilityKnownUntil = 0;
    private availability: AiAvailability['state'] | undefined;

    constructor(
        private readonly provider: AiTextProvider,
        private readonly options: ContextualGlossesOptions
    ) {}

    /**
     * Returns the line's tokenization with refined glosses, or undefined when there is nothing to change yet.
     * A line that has not been refined is queued, and onLineRefined reports when it is.
     */
    refine(line: GlossLine): Tokenization | undefined {
        const candidates = glossCandidates(line);
        if (!candidates.length) return;
        const key = lineKey(line, candidates);
        const glossesByStart = this.glossesByLineKey.get(key);
        if (glossesByStart === undefined) {
            this.pendingLinesByKey.set(key, line);
            if (!this.running) void this.run();
            return;
        }
        if (!glossesByStart?.size) return;
        let changed = false;
        const tokens = line.tokenization.tokens.map((token) => {
            const gloss = glossesByStart.get(token.pos[0]);
            if (gloss === undefined || gloss === token.gloss) return token;
            changed = true;
            return { ...token, gloss };
        });
        return changed ? { ...line.tokenization, tokens } : undefined;
    }

    /** Drops queued lines and stops the line being refined, such as when the subtitles are replaced. */
    clearPending(): void {
        this.pendingLinesByKey.clear();
        this.abort.abort();
        this.abort = new AbortController();
    }

    private async run(): Promise<void> {
        this.running = true;
        try {
            while (this.pendingLinesByKey.size) {
                const availability = await this.checkAvailability();
                if (availability === 'downloadable' || availability === 'downloading') {
                    // Lines wait for the model, so that the glosses appear once it is downloaded.
                    await delay(this.availabilityKnownUntil - Date.now(), this.abort.signal);
                    continue;
                }
                if (availability !== 'available') {
                    this.pendingLinesByKey.clear();
                    return;
                }
                const [key, line] = this.nextPendingLine();
                this.pendingLinesByKey.delete(key);
                const { signal } = this.abort;
                const glossesByStart = await this.request(line, signal).catch((error) => {
                    if (signal.aborted) return undefined;
                    if (error instanceof AiOperationPreemptedError) {
                        asbTrace('ai/gloss', 'Gave way to a more urgent request', { line: line.text });
                        this.pendingLinesByKey.set(key, line); // Waits for its turn again
                        return undefined;
                    }
                    asbError('ai/gloss', 'Failed to refine glosses:', error);
                    return null;
                });
                if (glossesByStart === undefined) continue; // Stopped, so the line can be refined again later
                this.remember(key, glossesByStart);
                if (glossesByStart?.size) this.options.onLineRefined(line.track, line.text);
            }
        } finally {
            this.running = false;
        }
    }

    private async checkAvailability(): Promise<AiAvailability['state'] | undefined> {
        if (Date.now() < this.availabilityKnownUntil) return this.availability;
        const availability = await this.provider.availability().catch((error) => {
            asbError('ai/gloss', 'Failed to check availability:', error);
            return undefined;
        });
        this.availability = availability?.state;
        const downloadable = this.availability === 'downloadable' || this.availability === 'downloading';
        this.availabilityKnownUntil = Date.now() + (downloadable ? downloadRecheckMs : availabilityRecheckMs);
        if (this.availability !== 'available') {
            asbTrace('ai/gloss', 'Contextual glosses are unavailable', { availability });
        }
        return this.availability;
    }

    private nextPendingLine(): [string, GlossLine] {
        const playheadMs = this.options.mediaTimeMs() ?? 0;
        const distance = ({ startMs }: GlossLine) =>
            startMs >= playheadMs ? startMs - playheadMs : (playheadMs - startMs) * pastLinePenalty;
        let next: [string, GlossLine] | undefined;
        for (const entry of this.pendingLinesByKey) {
            if (!next || distance(entry[1]) < distance(next[1])) next = entry;
        }
        return next!;
    }

    private async request(line: GlossLine, signal: AbortSignal): Promise<ReadonlyMap<number, string>> {
        const words: (GlossCandidate & { senses: readonly TermSense[] })[] = [];
        for (const candidate of glossCandidates(line)) {
            const senses = await this.options.senses(line.track, candidate.text);
            // One short sense leaves nothing to choose or condense.
            if (senses.length > 1 || (senses.length === 1 && senses[0].text.length > maxGlossLength)) {
                words.push({ ...candidate, senses: senses.slice(0, maxSensesPerWord) });
            }
        }
        if (!words.length) return new Map();

        const response = await this.provider.generate(
            {
                system,
                messages: [{ role: 'user', content: glossPrompt(line, words) }],
                responseSchema: glossesSchema,
                temperature: 0,
            },
            signal
        );
        const { glosses } = JSON.parse(response) as { glosses: { word: number; sense: number; gloss: string }[] };
        const glossesByStart = new Map<number, string>();
        for (const { word, sense, gloss } of glosses) {
            const candidate = words[word - 1];
            const text = shortened(gloss);
            // Small models sometimes repeat the word or its sentence, which translates nothing.
            if (!candidate || !text || text.includes(candidate.text)) continue;
            glossesByStart.set(candidate.start, text);
            asbTrace('ai/gloss', 'Refined gloss', { word: candidate.text, sense, gloss: text });
        }
        return glossesByStart;
    }

    private remember(key: string, glossesByStart: ReadonlyMap<number, string> | null) {
        this.glossesByLineKey.set(key, glossesByStart);
        if (this.glossesByLineKey.size > maxRememberedLines) {
            this.glossesByLineKey.delete(this.glossesByLineKey.keys().next().value!); // Oldest first
        }
    }
}

/** Waits until the time passes or the signal aborts. */
const delay = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, ms);
        signal.addEventListener(
            'abort',
            () => {
                clearTimeout(timeout);
                resolve();
            },
            { once: true }
        );
    });

const glossPrompt = (line: GlossLine, words: readonly (GlossCandidate & { senses: readonly TermSense[] })[]) => {
    const sections = [];
    if (line.previousLines.length) sections.push(`Previous lines:\n${line.previousLines.join('\n')}`);
    sections.push(`Sentence:\n${line.text}`);
    if (line.nextLines.length) sections.push(`Next lines:\n${line.nextLines.join('\n')}`);
    if (line.referenceLines.length) {
        sections.push(
            `Shown at the same time on other subtitle tracks, often a loose translation:\n${line.referenceLines.join('\n')}`
        );
    }
    const wordList = words.map(({ text, senses }, wordIndex) => {
        const senseList = senses.map(
            ({ headword, dictionary, text }, senseIndex) => `   ${senseIndex + 1}) ${headword} (${dictionary}) ${text}`
        );
        return `${wordIndex + 1}. ${text}\n${senseList.join('\n')}`;
    });
    sections.push(`Words:\n${wordList.join('\n')}`);
    return sections.join('\n\n');
};
