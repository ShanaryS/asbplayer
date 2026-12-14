import { describe, expect, it } from 'vitest';
import type { IndexedSubtitleModel } from '@project/common';
import { referenceLines, subtitleContext } from '@project/common/ai/features/subtitle-context';

const subtitle = (index: number, track: number, text: string, start = index * 1000, end = start + 900) =>
    ({ index, track, text, start, end, originalStart: start, originalEnd: end }) satisfies IndexedSubtitleModel;

describe('subtitleContext', () => {
    it('takes neighbors from the same track only', () => {
        const subtitles = [
            subtitle(0, 0, 'a'),
            subtitle(1, 1, 'translation'),
            subtitle(2, 0, 'b'),
            subtitle(3, 0, 'c'),
            subtitle(4, 0, 'd'),
        ];

        expect(subtitleContext(subtitles, 2, 1)).toMatchObject({ text: 'b', previousLines: ['a'], nextLines: ['c'] });
        expect(subtitleContext(subtitles, 0, 2)).toMatchObject({ text: 'a', previousLines: [], nextLines: ['b', 'c'] });
    });

    it('reads the source text rather than annotated text', () => {
        const annotated = { ...subtitle(0, 0, '<ruby>a</ruby>'), originalText: 'a' };

        expect(subtitleContext([annotated], 0, 1).text).toBe('a');
    });
});

describe('referenceLines', () => {
    it('takes the lines of other tracks shown at the same time as the line', () => {
        const subtitles = [
            subtitle(0, 1, 'long cue that started earlier', 1_000, 12_000),
            subtitle(1, 1, 'before', 9_000, 9_900),
            subtitle(2, 0, 'line', 10_000, 11_000),
            subtitle(3, 1, 'overlapping', 10_500, 11_500),
            subtitle(4, 1, '  ', 10_500, 11_500),
            subtitle(5, 0, 'same track', 10_600, 11_200),
            subtitle(6, 1, 'after', 11_000, 12_000),
        ];

        expect(referenceLines(subtitles, 2)).toEqual(['long cue that started earlier', 'overlapping']);
    });

    it('leaves out excluded tracks, such as machine translations', () => {
        const subtitles = [subtitle(0, 0, 'line', 0, 1000), subtitle(1, 1, 'human', 0), subtitle(2, 2, 'machine', 0)];

        expect(referenceLines(subtitles, 0, new Set([2]))).toEqual(['human']);
        expect(subtitleContext(subtitles, 0, 1, new Set([2])).referenceLines).toEqual(['human']);
    });
});
