import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAiClient } from '@project/common/ai/local-ai-client';
import { BrowserPromptProvider } from '@project/common/ai/providers/browser-prompt-provider';
import { defaultAiRouting } from '@project/common/ai/ai';
import { AiOperationPreemptedError } from '@project/common/ai/operation-queue';

afterEach(() => vi.restoreAllMocks());

describe('LocalAiClient', () => {
    it('shares one provider between tasks routed to the same configuration', async () => {
        const providers = new Set<BrowserPromptProvider>();
        vi.spyOn(BrowserPromptProvider.prototype, 'generate').mockImplementation(async function (
            this: BrowserPromptProvider
        ) {
            providers.add(this);
            return '';
        });
        const client = new LocalAiClient(defaultAiRouting);

        await client.text('chat').generate({ messages: [{ role: 'user', content: 'question' }] });
        await client.text('gloss').generate({ messages: [{ role: 'user', content: 'gloss' }] });

        expect(providers.size).toBe(1);
    });

    it('serves one operation at a time on this device, interrupting a gloss to answer the learner', async () => {
        const order: string[] = [];
        vi.spyOn(BrowserPromptProvider.prototype, 'generate').mockImplementation(async (request, signal) => {
            const name = request.messages[0].content;
            order.push(name);
            if (name === 'first gloss') {
                await new Promise((_, reject) => {
                    if (signal?.aborted) reject(signal.reason);
                    signal?.addEventListener('abort', () => reject(signal.reason));
                });
            }
            return name;
        });
        const client = new LocalAiClient(defaultAiRouting);
        const ask = (task: 'gloss' | 'chat', content: string) =>
            client.text(task).generate({ messages: [{ role: 'user', content }] });

        const firstGloss = ask('gloss', 'first gloss');
        const done = [ask('gloss', 'second gloss'), ask('chat', 'question')];

        await expect(firstGloss).rejects.toBeInstanceOf(AiOperationPreemptedError);
        await Promise.all(done);
        expect(order).toEqual(['first gloss', 'question', 'second gloss']);
    });
});
