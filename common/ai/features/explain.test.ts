import { describe, expect, it, vi } from 'vitest';
import type { IndexedSubtitleModel, Token } from '@project/common';
import { explainRequest, unknownWords } from '@project/common/ai/features/explain';
import type { TermSense } from '@project/common/integrations/yomitan';
import { TokenState, TokenStatus } from '@project/common/settings';

const { UNCOLLECTED, UNKNOWN, LEARNING, MATURE } = TokenStatus;

const token = (start: number, end: number, status: TokenStatus | null, extra: Partial<Token> = {}): Token => ({
    pos: [start, end],
    status,
    states: [],
    readings: [],
    ...extra,
});

const subtitle = (
    index: number,
    track: number,
    text: string,
    tokens?: Token[],
    times = { start: index * 1000, end: index * 1000 + 900 }
): IndexedSubtitleModel => ({
    index,
    track,
    text,
    start: times.start,
    end: times.end,
    originalStart: times.start,
    originalEnd: times.end,
    ...(tokens ? { tokenization: { tokens } } : {}),
});

// 町の壊滅は免れない: 町 is known, 壊滅 and 免れない are not, は is ignored.
const line = subtitle(1, 0, '町の壊滅は免れない', [
    token(0, 1, MATURE),
    token(1, 2, LEARNING),
    token(2, 4, UNKNOWN, { readings: [{ pos: [0, 2], reading: 'かいめつ' }] }),
    token(4, 5, UNCOLLECTED, { states: [TokenState.IGNORED] }),
    token(5, 9, UNCOLLECTED, { readings: [{ pos: [0, 1], reading: 'まぬが' }] }),
]);

const senses: TermSense[] = [
    { headword: '壊滅【かいめつ】', dictionary: 'JMdict', text: 'destruction; annihilation' },
    { headword: '壊滅【かいめつ】', dictionary: 'Other', text: 'x'.repeat(500) },
];

describe('unknownWords', () => {
    it('lists the words annotations do not mark known or ignored, with their readings', () => {
        expect(unknownWords(line)).toEqual([
            { text: '壊滅', reading: 'かいめつ' },
            { text: '免れない', reading: 'まぬがれない' },
        ]);
    });

    it('cannot tell which words are unknown without word statuses', () => {
        expect(unknownWords(subtitle(0, 0, '町', [token(0, 1, null)]))).toBeUndefined();
        expect(unknownWords(subtitle(0, 0, '町'))).toBeUndefined();
    });
});

describe('explainRequest', () => {
    it('asks about the line with its unknown words and their definitions, and marks the rest as context', async () => {
        const subtitles = [
            subtitle(0, 0, 'その時'),
            line,
            subtitle(2, 1, 'The town could not escape destruction', undefined, { start: 1100, end: 1800 }),
            subtitle(3, 2, 'Machine translation', undefined, { start: 1000, end: 1900 }),
            subtitle(4, 0, 'かと思いきや'),
        ];
        const lookup = vi.fn(async (word: string) => (word === '壊滅' ? senses : []));

        const {
            line: text,
            content,
            brief,
        } = await explainRequest(subtitles, line, {
            senses: lookup,
            excludedTracks: new Set([2]),
        });

        expect(text).toBe('町の壊滅は免れない');
        expect(brief).toBe('Explain this subtitle line:\n町の壊滅は免れない');
        expect(content).toBe(
            [
                'Explain this subtitle line:\n町の壊滅は免れない',
                'Context only, do not explain it:\nBefore:\nその時\nAfter:\nかと思いきや\n' +
                    'Shown at the same time on other subtitle tracks, often a loose translation:\n' +
                    'The town could not escape destruction',
                'Words the learner does not know, with dictionary definitions:\n' +
                    `- 壊滅 (かいめつ): destruction; annihilation | ${'x'.repeat(119)}…\n` +
                    '- 免れない (まぬがれない)',
            ].join('\n\n')
        );
        expect(lookup).toHaveBeenCalledWith('免れない');
    });

    it('says when the learner knows every word, and explains lines without definitions when lookups fail', async () => {
        const known = subtitle(0, 0, '町', [token(0, 1, MATURE)]);
        const failing = vi.fn(() => Promise.reject(new Error('Yomitan is not running')));

        const knownMessage = await explainRequest([known], known, { senses: failing });
        const unknownMessage = await explainRequest([line], line, { senses: failing });

        expect(knownMessage.content).toBe(
            'Explain this subtitle line:\n町\n\nThe learner knows every word in this line.'
        );
        expect(unknownMessage.content).toContain('- 壊滅 (かいめつ)\n- 免れない (まぬがれない)');
    });

    it('asks for the hardest words of a line without word statuses, rather than every word', async () => {
        const unannotated = subtitle(0, 0, '町の壊滅は免れない');

        const message = await explainRequest([unannotated], unannotated, { senses: async () => [] });

        expect(message.content).toBe(
            'Explain this subtitle line:\n町の壊滅は免れない\n\n' +
                'There is no list of the words the learner does not know, so explain only the hardest few.'
        );
    });

    it('explains a line the subtitles no longer contain without context', async () => {
        const message = await explainRequest([], line, { senses: async () => [] });

        expect(message.content).not.toContain('Context only');
    });
});
