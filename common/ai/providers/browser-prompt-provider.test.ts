import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiContextFullError } from '@project/common/ai/ai';
import type { AiContextUsage, AiMessage, AiTextRequest } from '@project/common/ai/ai';
import { BrowserPromptProvider } from '@project/common/ai/providers/browser-prompt-provider';
import type { LanguageModelStatic } from '@project/common/ai/providers/browser-prompt-provider';

const installLanguageModel = (languageModel: Partial<LanguageModelStatic>) =>
    vi.stubGlobal('LanguageModel', languageModel);

/** A session that answers prompts with the response, and streams the chunks, or those for the input. */
const fakeSession = (response: string, chunks: string[] | ((input: string) => string[]) = []) => ({
    prompt: vi.fn(async () => response),
    promptStreaming: vi.fn((input: string) => {
        const remaining = typeof chunks === 'function' ? chunks(input) : [...chunks];
        return {
            getReader: () => ({
                read: async () =>
                    remaining.length ? { done: false, value: remaining.shift() } : { done: true, value: undefined },
                cancel: async () => undefined,
            }),
        } as unknown as ReadableStream<string>;
    }),
    destroy: vi.fn(),
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

async function streamed(stream: AsyncIterable<string>) {
    let response = '';
    for await (const chunk of stream) response += chunk;
    return response;
}

describe('BrowserPromptProvider', () => {
    it('reports the API missing as unavailable in this browser', async () => {
        vi.stubGlobal('LanguageModel', undefined);

        await expect(new BrowserPromptProvider().availability()).resolves.toEqual({
            state: 'unavailable',
            reason: 'browser',
        });
    });

    it('tells a language the model cannot write from a device that cannot run the model', async () => {
        const writesEnglishOnly = vi.fn(async (options?: { expectedOutputs?: { languages?: string[] }[] }) => {
            const language = options?.expectedOutputs?.[0].languages?.[0];
            return language === undefined || language === 'en' ? 'available' : 'unavailable';
        });
        installLanguageModel({ availability: writesEnglishOnly });
        const provider = new BrowserPromptProvider();

        await expect(provider.availability({ outputLanguage: 'en' })).resolves.toEqual({ state: 'available' });
        await expect(provider.availability({ outputLanguage: 'ko' })).resolves.toEqual({
            state: 'unavailable',
            reason: 'language',
        });

        installLanguageModel({ availability: async () => 'unavailable' });
        await expect(provider.availability({ outputLanguage: 'ko' })).resolves.toEqual({
            state: 'unavailable',
            reason: 'device',
        });
    });

    it('replays the conversation and prompts with the last user message', async () => {
        const session = fakeSession('{"ok":true}');
        const create = vi.fn(async () => session);
        installLanguageModel({ create });
        const schema = { type: 'object' };

        const response = await new BrowserPromptProvider().generate({
            system: 'Be brief.',
            messages: [
                { role: 'user', content: 'Hi' },
                { role: 'assistant', content: 'Hello' },
                { role: 'user', content: 'Explain this.' },
            ],
            responseSchema: schema,
            outputLanguage: 'ja',
        });

        expect(response).toBe('{"ok":true}');
        expect(create).toHaveBeenCalledWith(
            expect.objectContaining({
                initialPrompts: [
                    { role: 'system', content: 'Be brief.' },
                    { role: 'user', content: 'Hi' },
                    { role: 'assistant', content: 'Hello' },
                ],
                expectedOutputs: [{ type: 'text', languages: ['ja'] }],
            })
        );
        expect(session.prompt).toHaveBeenCalledWith('Explain this.', { signal: undefined, responseConstraint: schema });
        expect(session.destroy).toHaveBeenCalled();
    });

    it('sends sampling options only where the API accepts them', async () => {
        const create = vi.fn(async () => fakeSession(''));
        const request = { messages: [{ role: 'user' as const, content: 'Hi' }], temperature: 3 };

        installLanguageModel({ create });
        await new BrowserPromptProvider().generate(request);
        expect(create).toHaveBeenLastCalledWith(expect.not.objectContaining({ temperature: expect.anything() }));

        installLanguageModel({ create, params: async () => ({ defaultTopK: 3, maxTemperature: 2 }) });
        await new BrowserPromptProvider().generate(request);
        expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ temperature: 2, topK: 3 }));

        // Extensions get null parameters while the model is unavailable.
        installLanguageModel({ create, params: async () => null });
        await new BrowserPromptProvider().generate(request);
        expect(create).toHaveBeenLastCalledWith(expect.not.objectContaining({ temperature: expect.anything() }));
    });

    it('streams the response chunks', async () => {
        installLanguageModel({ create: async () => fakeSession('', ['Hel', 'lo']) });
        const chunks: string[] = [];

        for await (const chunk of new BrowserPromptProvider().stream({ messages: [{ role: 'user', content: 'Hi' }] })) {
            chunks.push(chunk);
        }

        expect(chunks).toEqual(['Hel', 'lo']);
    });

    it('reports how full the context is once a streamed response is complete', async () => {
        const session = { ...fakeSession('', ['Hi']), contextUsage: 40, contextWindow: 100 };
        session.promptStreaming.mockImplementation(() => {
            session.contextUsage = 50; // The response joins the session's history
            return fakeSession('', ['Hi']).promptStreaming('Hi');
        });
        installLanguageModel({ create: async () => session });
        const usages: AiContextUsage[] = [];

        const stream = new BrowserPromptProvider().stream(
            { messages: [{ role: 'user', content: 'Hi' }] },
            undefined,
            (usage) => usages.push(usage)
        );
        const chunks: string[] = [];
        for await (const chunk of stream) {
            chunks.push(chunk);
            expect(usages).toEqual([]);
        }

        expect(chunks).toEqual(['Hi']);
        expect(usages).toEqual([{ used: 50, limit: 100 }]);
    });

    it('refuses a message that leaves too little of the context for the response', async () => {
        const session = {
            ...fakeSession('Hello'),
            contextUsage: 80,
            contextWindow: 100,
            measureContextUsage: vi.fn(async (input: string) => input.length),
        };
        installLanguageModel({ create: async () => session });
        const provider = new BrowserPromptProvider();

        await expect(provider.generate({ messages: [{ role: 'user', content: '1234567890' }] })).resolves.toBe('Hello');
        const refused = provider.generate({ messages: [{ role: 'user', content: '12345678901' }] });

        await expect(refused).rejects.toEqual(new AiContextFullError({ used: 91, limit: 100 }));
        await expect(refused).rejects.toMatchObject({ usage: { used: 91, limit: 100 } });
        expect(session.destroy).toHaveBeenCalledTimes(2);
    });

    it('reports a conversation too long to start a session as filling the context', async () => {
        const quotaExceeded = Object.assign(new Error('Too long'), { name: 'QuotaExceededError' });
        installLanguageModel({ create: async () => Promise.reject(quotaExceeded) });

        await expect(
            new BrowserPromptProvider().generate({ messages: [{ role: 'user', content: 'Hi' }] })
        ).rejects.toBeInstanceOf(AiContextFullError);
    });

    describe('a conversation that goes on', () => {
        const system = 'Be a tutor.';
        const turn = (messages: AiMessage[]): AiTextRequest => ({ system, messages, continues: true });
        const ask = (content: string): AiMessage => ({ role: 'user', content });
        const answer = (content: string): AiMessage => ({ role: 'assistant', content });

        /** Sessions that stream a reply to each input, and the list of every session created. */
        function installSessions() {
            const sessions: ReturnType<typeof fakeSession>[] = [];
            const create = vi.fn(async () => {
                const session = fakeSession('Answer', (input) => [`Re: ${input}`]);
                sessions.push(session);
                return session;
            });
            installLanguageModel({ create });
            return { sessions, create };
        }

        it('reads only the new message once it has answered the conversation so far', async () => {
            const { sessions, create } = installSessions();
            const provider = new BrowserPromptProvider();

            const first = await streamed(provider.stream(turn([ask('Hi')])));
            const second = await streamed(provider.stream(turn([ask('Hi'), answer(first), ask('And?')])));

            expect(second).toBe('Re: And?');
            expect(create).toHaveBeenCalledTimes(1);
            expect(sessions[0].promptStreaming).toHaveBeenLastCalledWith('And?', expect.anything());
            expect(sessions[0].destroy).not.toHaveBeenCalled();
        });

        it('keeps the conversation through requests for other tasks', async () => {
            const { sessions, create } = installSessions();
            const provider = new BrowserPromptProvider();

            const first = await streamed(provider.stream(turn([ask('Hi')])));
            await provider.generate({ messages: [ask('Choose glosses.')] });
            await streamed(provider.stream(turn([ask('Hi'), answer(first), ask('And?')])));

            expect(create).toHaveBeenCalledTimes(2);
            expect(sessions[1].destroy).toHaveBeenCalled();
            expect(sessions[0].promptStreaming).toHaveBeenLastCalledWith('And?', expect.anything());
        });

        it('reads the whole conversation again once it changed, and ends the session that read the old one', async () => {
            const { sessions, create } = installSessions();
            const provider = new BrowserPromptProvider();

            const first = await streamed(provider.stream(turn([ask('Hi')])));
            // Compaction sends a summary in place of the older messages.
            const compacted = { ...turn([ask('Hi'), answer(first), ask('And?')]), system: `${system} Summary: hi.` };
            await streamed(provider.stream(compacted));

            expect(sessions[0].destroy).toHaveBeenCalled();
            expect(create).toHaveBeenCalledTimes(2);
            expect(create).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    initialPrompts: [
                        { role: 'system', content: compacted.system },
                        { role: 'user', content: 'Hi' },
                        { role: 'assistant', content: 'Re: Hi' },
                    ],
                })
            );
        });

        it('does not keep a session whose answer was stopped', async () => {
            const { sessions, create } = installSessions();
            const provider = new BrowserPromptProvider();

            for await (const chunk of provider.stream(turn([ask('Hi')]))) {
                expect(chunk).toBe('Re: Hi');
                break;
            }
            await streamed(provider.stream(turn([ask('Hi'), answer('Re: Hi'), ask('And?')])));

            expect(sessions[0].destroy).toHaveBeenCalled();
            expect(create).toHaveBeenCalledTimes(2);
        });

        it('keeps the conversation when a message does not fit, for a shorter one', async () => {
            const { sessions, create } = installSessions();
            create.mockImplementation(async () => {
                const session = {
                    ...fakeSession('Answer', ['Hello']),
                    contextUsage: 80,
                    contextWindow: 100,
                    measureContextUsage: async (input: string) => input.length,
                };
                sessions.push(session);
                return session;
            });
            const provider = new BrowserPromptProvider();

            const first = await streamed(provider.stream(turn([ask('Hi')])));
            const tooLong = turn([ask('Hi'), answer(first), ask('x'.repeat(11))]);
            await expect(streamed(provider.stream(tooLong))).rejects.toBeInstanceOf(AiContextFullError);
            await streamed(provider.stream(turn([ask('Hi'), answer(first), ask('Short')])));

            expect(create).toHaveBeenCalledTimes(1);
            expect(sessions[0].destroy).not.toHaveBeenCalled();
        });

        it('ends a kept session left unused for a while', async () => {
            vi.useFakeTimers();
            const { sessions } = installSessions();

            await streamed(new BrowserPromptProvider().stream(turn([ask('Hi')])));
            vi.advanceTimersByTime(9 * 60 * 1000);
            expect(sessions[0].destroy).not.toHaveBeenCalled();
            vi.advanceTimersByTime(60 * 1000);

            expect(sessions[0].destroy).toHaveBeenCalled();
        });
    });
});
