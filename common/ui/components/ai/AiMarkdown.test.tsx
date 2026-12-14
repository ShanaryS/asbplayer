import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import AiMarkdown, { markdownBlocks, markdownSpans } from '@project/common/ui/components/ai/AiMarkdown';

describe('markdownSpans', () => {
    it('splits bold, italic and code runs from plain text', () => {
        expect(markdownSpans('**壊滅** means *destruction*, see `免れる`')).toEqual([
            { text: '壊滅', style: 'bold' },
            { text: ' means ' },
            { text: 'destruction', style: 'italic' },
            { text: ', see ' },
            { text: '免れる', style: 'code' },
        ]);
    });

    it('keeps unclosed markers as text while a response streams in', () => {
        expect(markdownSpans('**壊滅')).toEqual([{ text: '**壊滅' }]);
    });
});

describe('markdownBlocks', () => {
    it('groups lines into paragraphs and lists, with wrapped items and headings as bold lines', () => {
        const text = [
            '## Translation',
            'The town could not escape',
            'destruction.',
            '',
            '- **壊滅** (かいめつ): destruction',
            '  of a whole town',
            '* 免れない: cannot escape',
            '1. first',
        ].join('\n');

        expect(markdownBlocks(text)).toEqual([
            { kind: 'paragraph', lines: [[{ text: 'Translation', style: 'bold' }]] },
            { kind: 'paragraph', lines: [[{ text: 'The town could not escape' }], [{ text: 'destruction.' }]] },
            {
                kind: 'list',
                ordered: false,
                items: [
                    [
                        { text: '壊滅', style: 'bold' },
                        { text: ' (かいめつ): destruction' },
                        { text: ' ' },
                        { text: 'of a whole town' },
                    ],
                    [{ text: '免れない: cannot escape' }],
                ],
            },
            { kind: 'list', ordered: true, items: [[{ text: 'first' }]] },
        ]);
    });
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('AiMarkdown', () => {
    it('shows HTML in a response as text', () => {
        const container = document.createElement('div');
        const root = createRoot(container);

        act(() => root.render(<AiMarkdown text={'<img src=x onerror=alert(1)> **ok**'} />));

        expect(container.textContent).toBe('<img src=x onerror=alert(1)> ok');
        expect(container.querySelector('img')).toBeNull();
        expect(container.querySelector('strong')?.textContent).toBe('ok');
        act(() => root.unmount());
    });
});
