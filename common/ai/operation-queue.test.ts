import { describe, expect, it } from 'vitest';
import { AiOperationPreemptedError, AiOperationQueue } from '@project/common/ai/operation-queue';

/** Settles only when the signal aborts, as models do when stopped. */
const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason));
    });

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
};

describe('AiOperationQueue', () => {
    it('runs one operation at a time, conversations first and each kind in order', async () => {
        const queue = new AiOperationQueue();
        const first = deferred();
        const order: string[] = [];
        const run = (name: string, priority: 'conversation' | 'gloss') =>
            queue.run(priority, undefined, async () => {
                order.push(name);
                if (name === 'first') await first.promise;
            });

        const done = [
            run('first', 'conversation'),
            run('gloss 1', 'gloss'),
            run('gloss 2', 'gloss'),
            run('chat 1', 'conversation'),
            run('chat 2', 'conversation'),
        ];
        await Promise.resolve();
        expect(order).toEqual(['first']);
        first.resolve();
        await Promise.all(done);

        expect(order).toEqual(['first', 'chat 1', 'chat 2', 'gloss 1', 'gloss 2']);
    });

    it('stops a running gloss for a conversation, but never a conversation for a gloss', async () => {
        const queue = new AiOperationQueue();
        const order: string[] = [];
        const chatDone = deferred();

        const gloss = queue.run('gloss', undefined, (signal) => {
            order.push('gloss');
            return untilAborted(signal);
        });
        const chat = queue.run('conversation', undefined, async () => {
            order.push('chat');
            await chatDone.promise;
        });
        const laterGloss = queue.run('gloss', undefined, async () => order.push('later gloss'));

        await expect(gloss).rejects.toBeInstanceOf(AiOperationPreemptedError);
        expect(order).toEqual(['gloss', 'chat']);
        chatDone.resolve();
        await Promise.all([chat, laterGloss]);
        expect(order).toEqual(['gloss', 'chat', 'later gloss']);
    });

    it('stops a streamed gloss for a conversation too', async () => {
        const queue = new AiOperationQueue();
        async function* glossChunks(signal: AbortSignal) {
            yield 'a';
            await untilAborted(signal);
        }
        const gloss = queue.stream('gloss', undefined, glossChunks);
        await gloss.next();

        const chat = queue.run('conversation', undefined, async () => 'answered');

        await expect(gloss.next()).rejects.toBeInstanceOf(AiOperationPreemptedError);
        await expect(chat).resolves.toBe('answered');
    });

    it("reports the caller's own cancellation of a running gloss as a cancellation", async () => {
        const queue = new AiOperationQueue();
        const controller = new AbortController();
        const gloss = queue.run('gloss', controller.signal, untilAborted);

        controller.abort();

        await expect(gloss).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('holds the queue while a stream is read and frees it when the reader stops early', async () => {
        const queue = new AiOperationQueue();
        const order: string[] = [];
        async function* chunks() {
            order.push('stream started');
            yield 'a';
            yield 'b';
        }

        const stream = queue.stream('conversation', undefined, chunks);
        const reading = (async () => {
            for await (const chunk of stream) {
                order.push(chunk);
                await new Promise((resolve) => setTimeout(resolve, 5));
                break;
            }
        })();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const next = queue.run('conversation', undefined, async () => order.push('next'));
        await Promise.all([reading, next]);

        expect(order).toEqual(['stream started', 'a', 'next']);
    });

    it('lets a waiting operation be cancelled and frees the queue after a failure', async () => {
        const queue = new AiOperationQueue();
        const first = deferred();
        const failing = queue.run('conversation', undefined, async () => {
            await first.promise;
            throw new Error('Model crashed');
        });
        const controller = new AbortController();
        const cancelled = queue.run('conversation', controller.signal, async () => 'never');
        const last = queue.run('gloss', undefined, async () => 'ran');

        controller.abort();
        first.resolve();

        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        await expect(failing).rejects.toThrow('Model crashed');
        await expect(last).resolves.toBe('ran');
    });
});
