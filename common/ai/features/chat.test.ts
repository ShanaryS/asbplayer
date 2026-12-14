import { describe, expect, it, vi } from 'vitest';
import type { AiTextProvider } from '@project/common/ai/ai';
import type { ChatHistory, ChatMessage } from '@project/common/ai/features/chat';
import { chatRequest, compactChat, compactionPoint, emptyChatHistory } from '@project/common/ai/features/chat';

const history = (messages: ChatMessage[]): ChatHistory => ({ ...emptyChatHistory, messages });

const turn = (question: string, answer: string): ChatMessage[] => [
    { role: 'user', content: question },
    { role: 'assistant', content: answer },
];

const explanation = (line: string, answer: string): ChatMessage[] => [
    {
        role: 'user',
        content: `Explain this subtitle line:\n${line}\n\nContext only, do not explain it:\n${'context '.repeat(20)}`,
        brief: `Explain this subtitle line:\n${line}`,
    },
    { role: 'assistant', content: answer },
];

/** A provider that streams the summary in pieces, or runs on with the same line until it is stopped. */
const summarizer = (summary: string | { readonly endlessLine: string }) => {
    let stopped = false;
    const stream = vi.fn(async function* () {
        try {
            if (typeof summary === 'string') {
                yield* summary.match(/.{1,4}/gs) ?? [];
                return;
            }
            while (true) yield `${summary.endlessLine}\n`;
        } finally {
            stopped = true;
        }
    });
    const provider: AiTextProvider = {
        availability: async () => ({ state: 'available' }),
        prepare: async () => {},
        generate: () => Promise.reject(new Error('Summaries are streamed')),
        stream,
    };
    return { provider, summarize: stream, stopped: () => stopped };
};

describe('chatRequest', () => {
    it('frames answers with the explain instructions, the answer language and the title', () => {
        const explain: ChatMessage = { role: 'user', content: 'Explain this subtitle line:\n生物を食べた' };

        const request = chatRequest(history([explain]), { language: 'fr', title: 'Episode 1' });

        expect(request.system).toContain('Answer in French');
        expect(request.system).toContain('explain a subtitle line');
        expect(request.system).toContain('The learner is watching: Episode 1. Do not guess');
        expect(request.messages).toEqual([explain]);
        expect(request.outputLanguage).toBe('fr');
    });

    it('sends the whole conversation, without what the panel adds to messages, as one that goes on', () => {
        const messages = [...turn('a', 'b'), { role: 'user', content: 'c', brief: 'short c' } as const];

        const request = chatRequest(history(messages), { language: 'en' });

        expect(request.messages).toEqual([
            { role: 'user', content: 'a' },
            { role: 'assistant', content: 'b' },
            { role: 'user', content: 'c' },
        ]);
        expect(request.continues).toBe(true);
    });

    it('sends the summary in place of the messages it summarizes, and older explain requests briefly', () => {
        const messages = [...turn('a', 'b'), ...explanation('町', 'town'), ...turn('c', 'd')];

        const request = chatRequest(
            { messages, summary: 'Talked about a.', summarized: 2, briefed: 4 },
            { language: 'en' }
        );

        expect(request.system).toContain('Summary of the conversation so far:\nTalked about a.');
        expect(request.messages.map(({ content }) => content)).toEqual([
            'Explain this subtitle line:\n町',
            'town',
            'c',
            'd',
        ]);
    });
});

describe('compactionPoint', () => {
    it('splits about halfway through at the start of a turn', () => {
        const messages = [...turn('a'.repeat(30), 'b'.repeat(30)), ...turn('c', 'd'), ...turn('e', 'f')];

        expect(compactionPoint(history(messages))).toBe(2);
    });

    it('always keeps the last exchange, so a single exchange cannot be compacted', () => {
        expect(compactionPoint(history([...turn('a', 'b'), ...turn('c'.repeat(100), 'd'.repeat(100))]))).toBe(2);
        expect(compactionPoint(history(turn('a'.repeat(100), 'b')))).toBeUndefined();
    });

    it('only splits what the summary does not already cover', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd')];

        expect(compactionPoint({ messages, summary: 'a and b', summarized: 2, briefed: 2 })).toBeUndefined();
    });
});

describe('compactChat', () => {
    const context = { language: 'en' };

    it('sends older explain requests briefly without asking the model when that frees enough', async () => {
        const original = history([...explanation('町', 'town'), ...turn('Thanks', 'You are welcome')]);
        const { provider, summarize } = summarizer('unused');

        const compacted = await compactChat(original, { used: 1000, limit: 3000 }, context, provider);

        expect(summarize).not.toHaveBeenCalled();
        expect(compacted?.history).toEqual({ ...original, briefed: 2 });
        expect(compacted!.usage!.used).toBeLessThan(1000);
        expect(compacted!.usage!.limit).toBe(3000);
    });

    it('summarizes the older half, with any earlier summary, when briefing is not enough', async () => {
        const original: ChatHistory = {
            messages: [...turn('old', 'older'), ...turn('a'.repeat(400), 'b'.repeat(400)), ...turn('c', 'd')],
            summary: 'Earlier talk.',
            summarized: 2,
            briefed: 0,
        };
        const { provider, summarize } = summarizer(' The learner asked about a. ');

        const compacted = await compactChat(original, { used: 2900, limit: 3000 }, context, provider);

        expect(compacted?.history).toEqual({
            ...original,
            summary: 'The learner asked about a.',
            summarized: 4,
            briefed: 4,
        });
        expect(compacted!.usage!.used).toBeLessThan(2900);
        const request = (summarize.mock.calls[0] as unknown[])[0] as { messages: { content: string }[] };
        expect(request.messages[0].content).toBe(
            `Summary of the conversation before this part:\nEarlier talk.\n\n<conversation>\nLearner: ${'a'.repeat(400)}\n\nTutor: ${'b'.repeat(400)}\n</conversation>\n\nWrite the notes on the conversation above, under 150 words.`
        );
    });

    it('summarizes when the provider cannot tell how full the context is', async () => {
        const { provider, summarize } = summarizer('summary');

        const compacted = await compactChat(
            history([...explanation('町', 'town'), ...turn('c', 'd')]),
            undefined,
            context,
            provider
        );

        expect(summarize).toHaveBeenCalledTimes(1);
        expect(compacted?.history.summarized).toBe(2);
        expect(compacted?.usage).toBeUndefined();
    });

    it('leaves a conversation of one exchange alone', async () => {
        const { provider, summarize } = summarizer('summary');

        expect(await compactChat(history(turn('a', 'b')), { used: 2900, limit: 3000 }, context, provider)).toBe(
            undefined
        );
        expect(summarize).not.toHaveBeenCalled();
    });

    it('stops a summary that runs on at its last whole line', async () => {
        const line = 'The learner asked about 町, which means town.';
        const { provider, stopped } = summarizer({ endlessLine: line });

        const compacted = await compactChat(
            history([...turn('a'.repeat(4000), 'b'), ...turn('c', 'd')]),
            { used: 2900, limit: 3000 },
            context,
            provider
        );

        const lines = compacted!.history.summary!.split('\n');
        expect(lines.length).toBeGreaterThan(1);
        expect(lines.length).toBeLessThan(100);
        expect(lines.every((summaryLine) => summaryLine === line)).toBe(true);
        expect(stopped()).toBe(true);
        expect(compacted!.usage!.used).toBeLessThan(2900);
    });

    it('changes nothing when summarizing fails', async () => {
        const original = history([...turn('a'.repeat(400), 'b'), ...turn('c', 'd')]);
        const provider: AiTextProvider = {
            ...summarizer('').provider,
            stream: async function* () {
                yield* [];
                throw new Error('busy');
            },
        };

        await expect(compactChat(original, { used: 2900, limit: 3000 }, context, provider)).rejects.toThrow('busy');
    });
});
