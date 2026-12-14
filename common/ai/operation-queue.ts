import { asbTrace } from '@project/common/util/log';

/** How urgent an operation is: the learner waits for a conversation, while glosses are prepared in advance. */
export type AiOperationPriority = 'conversation' | 'gloss';

/** Ends a gloss operation that gave way to a more urgent one. Its owner can run it again. */
export class AiOperationPreemptedError extends Error {
    constructor() {
        super('A more urgent AI operation took its place');
        this.name = 'AiOperationPreemptedError';
    }
}

interface Waiting {
    readonly priority: AiOperationPriority;
    readonly start: () => void;
}

const operationSignal = (signal: AbortSignal | undefined, preemption: AbortController) =>
    signal ? AbortSignal.any([signal, preemption.signal]) : preemption.signal;

/** Whether an operation stopped to give way, rather than because its caller stopped it. */
const preempted = (signal: AbortSignal | undefined, preemption: AbortController) =>
    preemption.signal.aborted && !signal?.aborted;

interface Running {
    readonly priority: AiOperationPriority;
    /** Stops a gloss operation that gives way. */
    readonly preemption: AbortController;
    readonly startedAt: number;
}

/**
 * Runs one operation at a time, the most urgent first and operations of the same priority in the order they were
 * requested. Models running on the learner's device share its memory and processor, so running them one at a time
 * keeps each one fast. A gloss operation gives way to any other: it stops with AiOperationPreemptedError so that the
 * learner does not wait for it. Other operations are never interrupted.
 */
export class AiOperationQueue {
    private running?: Running;
    private readonly waiting: Waiting[] = [];

    /** Runs the operation once its turn comes. The operation stops when its signal aborts, including to give way. */
    async run<T>(
        priority: AiOperationPriority,
        signal: AbortSignal | undefined,
        operation: (signal: AbortSignal) => Promise<T>
    ): Promise<T> {
        const { preemption } = await this.acquire(priority, signal);
        try {
            return await operation(operationSignal(signal, preemption));
        } catch (error) {
            throw preempted(signal, preemption) ? new AiOperationPreemptedError() : error;
        } finally {
            this.release();
        }
    }

    /**
     * Holds the queue until the stream ends, fails or its consumer stops reading it. The stream stops when its signal
     * aborts, including to give way.
     */
    async *stream<T>(
        priority: AiOperationPriority,
        signal: AbortSignal | undefined,
        operation: (signal: AbortSignal) => AsyncIterable<T>
    ): AsyncGenerator<T> {
        const { preemption } = await this.acquire(priority, signal);
        try {
            yield* operation(operationSignal(signal, preemption));
        } catch (error) {
            throw preempted(signal, preemption) ? new AiOperationPreemptedError() : error;
        } finally {
            this.release();
        }
    }

    private acquire(priority: AiOperationPriority, signal: AbortSignal | undefined): Promise<Running> {
        signal?.throwIfAborted();
        const requestedAt = Date.now();
        if (!this.running) {
            this.running = this.start(priority, requestedAt);
            return Promise.resolve(this.running);
        }
        if (this.running.priority === 'gloss' && priority !== 'gloss') this.running.preemption.abort();
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                this.waiting.splice(this.waiting.indexOf(entry), 1);
                reject(signal?.reason);
            };
            const entry: Waiting = {
                priority,
                start: () => {
                    signal?.removeEventListener('abort', onAbort);
                    this.running = this.start(priority, requestedAt);
                    resolve(this.running);
                },
            };
            const firstGloss =
                priority === 'gloss' ? -1 : this.waiting.findIndex((waiting) => waiting.priority === 'gloss');
            this.waiting.splice(firstGloss < 0 ? this.waiting.length : firstGloss, 0, entry);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    private start(priority: AiOperationPriority, requestedAt: number): Running {
        asbTrace('ai/queue', 'Operation started', { priority, waitedMs: Date.now() - requestedAt });
        return { priority, preemption: new AbortController(), startedAt: Date.now() };
    }

    private release(): void {
        if (this.running) {
            asbTrace('ai/queue', 'Operation ended', {
                priority: this.running.priority,
                ranMs: Date.now() - this.running.startedAt,
            });
        }
        const next = this.waiting.shift();
        if (next) next.start();
        else this.running = undefined;
    }
}
