import { describe, expect, it, vi } from 'vitest';
import type { Token } from '@project/common';
import type { AiAvailability, AiTextProvider } from '@project/common/ai/ai';
import type { TermSense } from '@project/common/integrations/yomitan';
import { AiOperationPreemptedError } from '@project/common/ai/operation-queue';
import { ContextualGlosses } from '@project/common/ai/features/contextual-glosses';
import type { GlossLine } from '@project/common/ai/features/contextual-glosses';

const token = (start: number, end: number, gloss?: string): Token => ({
    pos: [start, end],
    states: [],
    readings: [],
    ...(gloss === undefined ? {} : { gloss }),
});

// 生物を食べた: only 生物 has a gloss, so only it is refined.
const line = (overrides: Partial<GlossLine> = {}): GlossLine => ({
    track: 0,
    text: '生物を食べた',
    tokenization: { tokens: [token(0, 2, 'living organism'), token(2, 3), token(3, 6)] },
    startMs: 0,
    previousLines: ['魚屋に行った'],
    nextLines: ['おいしかった'],
    referenceLines: ['I ate raw fish'],
    ...overrides,
});

const twoSenses: TermSense[] = [
    { headword: '生物【せいぶつ】', dictionary: 'JMdict', text: 'living organism' },
    { headword: '生物【なまもの】', dictionary: 'JMdict', text: 'raw food; perishables' },
];

const fakeProvider = (response: object, availability: AiAvailability = { state: 'available' }) => {
    return {
        availability: vi.fn<AiTextProvider['availability']>(async () => availability),
        prepare: vi.fn<AiTextProvider['prepare']>(),
        generate: vi.fn<AiTextProvider['generate']>(async () => JSON.stringify(response)),
        stream: vi.fn<AiTextProvider['stream']>(),
    };
};

const contextualGlosses = (provider: AiTextProvider, senses: readonly TermSense[], mediaTimeMs = 0) => {
    const onLineRefined = vi.fn();
    const glosses = new ContextualGlosses(provider, {
        senses: async () => senses,
        mediaTimeMs: () => mediaTimeMs,
        onLineRefined,
    });
    return { glosses, onLineRefined };
};

describe('ContextualGlosses', () => {
    it('refines a line in the background and then applies the chosen gloss to its token', async () => {
        const provider = fakeProvider({ glosses: [{ word: 1, sense: 2, gloss: 'raw food' }] });
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);

        expect(glosses.refine(line())).toBeUndefined();
        await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalledWith(0, '生物を食べた'));

        expect(glosses.refine(line())?.tokens.map((t) => t.gloss)).toEqual(['raw food', undefined, undefined]);
        const prompt = provider.generate.mock.calls[0][0].messages[0].content;
        expect(prompt).toContain('魚屋に行った');
        expect(prompt).toContain('often a loose translation:\nI ate raw fish');
        expect(prompt).toContain('2) 生物【なまもの】 (JMdict) raw food; perishables');
    });

    it('leaves words with a single short sense to the dictionary', async () => {
        const provider = fakeProvider({ glosses: [] });
        const { glosses, onLineRefined } = contextualGlosses(provider, [twoSenses[0]]);

        glosses.refine(line());
        await vi.waitFor(() => expect(provider.availability).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve));

        expect(provider.generate).not.toHaveBeenCalled();
        expect(onLineRefined).not.toHaveBeenCalled();
        expect(glosses.refine(line())).toBeUndefined();
    });

    it('does not prompt while the provider is unavailable', async () => {
        const provider = fakeProvider({ glosses: [] }, { state: 'unavailable', reason: 'device' });
        const { glosses } = contextualGlosses(provider, twoSenses);

        glosses.refine(line());
        await vi.waitFor(() => expect(provider.availability).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve));

        expect(provider.generate).not.toHaveBeenCalled();
    });

    it('refines the lines that waited for the model once it is downloaded', async () => {
        vi.useFakeTimers();
        try {
            const provider = fakeProvider(
                { glosses: [{ word: 1, sense: 2, gloss: 'raw food' }] },
                { state: 'downloading' }
            );
            const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);

            glosses.refine(line());
            await vi.waitFor(() => expect(provider.availability).toHaveBeenCalledTimes(1));
            provider.availability.mockResolvedValue({ state: 'available' });
            await vi.advanceTimersByTimeAsync(10_000);

            await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalledWith(0, '生物を食べた'));
            expect(glosses.refine(line())?.tokens[0].gloss).toBe('raw food');
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps the first of the alternatives a model lists, within the space under a word', async () => {
        const provider = fakeProvider({
            glosses: [
                { word: 1, sense: 2, gloss: 'raw food, perishables' },
                { word: 2, sense: 1, gloss: '「extraordinarily long gloss」' },
            ],
        });
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);
        const twoWords = line({
            tokenization: { tokens: [token(0, 2, 'living organism'), token(2, 3), token(3, 6, 'eat')] },
        });

        glosses.refine(twoWords);
        await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalled());

        expect(glosses.refine(twoWords)?.tokens.map((t) => t.gloss)).toEqual([
            'raw food',
            undefined,
            'extraordinarily…',
        ]);
    });

    it('keeps the dictionary gloss when the model repeats the word instead of glossing it', async () => {
        const provider = fakeProvider({ glosses: [{ word: 1, sense: 0, gloss: '生物を食べた' }] });
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);

        glosses.refine(line());
        await vi.waitFor(() => expect(provider.generate).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve)); // Lets the response be applied

        expect(glosses.refine(line())).toBeUndefined(); // Nothing replaces the dictionary's gloss
        expect(onLineRefined).not.toHaveBeenCalled();
        await new Promise((resolve) => setTimeout(resolve));
        expect(provider.generate).toHaveBeenCalledTimes(1); // The line is not asked about again
    });

    it('refines the line about to show before lines the playhead has passed', async () => {
        const provider = fakeProvider({ glosses: [{ word: 1, sense: 1, gloss: 'organism' }] });
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses, 10_000);

        glosses.refine(line({ text: '生物だ', startMs: 5_000 }));
        glosses.refine(line({ text: '生物か', startMs: 12_000 }));
        await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalledTimes(2));

        expect(onLineRefined.mock.calls.map(([, text]) => text)).toEqual(['生物か', '生物だ']);
    });

    it('stops the line being refined when the subtitles are replaced, and refines it again if it returns', async () => {
        const provider = fakeProvider({ glosses: [{ word: 1, sense: 2, gloss: 'raw food' }] });
        provider.generate.mockImplementationOnce(
            (_, signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
        );
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);

        glosses.refine(line());
        await vi.waitFor(() => expect(provider.generate).toHaveBeenCalledTimes(1));
        glosses.clearPending();
        expect(provider.generate.mock.calls[0][1]?.aborted).toBe(true);

        glosses.refine(line());
        await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalledTimes(1));
        expect(glosses.refine(line())?.tokens[0].gloss).toBe('raw food');
    });

    it('refines a line again after its request gave way to the learner', async () => {
        const provider = fakeProvider({ glosses: [{ word: 1, sense: 2, gloss: 'raw food' }] });
        provider.generate.mockRejectedValueOnce(new AiOperationPreemptedError());
        const { glosses, onLineRefined } = contextualGlosses(provider, twoSenses);

        glosses.refine(line());
        await vi.waitFor(() => expect(onLineRefined).toHaveBeenCalledTimes(1));

        expect(provider.generate).toHaveBeenCalledTimes(2);
        expect(glosses.refine(line())?.tokens[0].gloss).toBe('raw food');
    });
});
