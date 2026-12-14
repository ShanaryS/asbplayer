import type { AiClient, AiRouting, AiTextProvider, AiTextProviderConfig, AiTextTask } from '@project/common/ai/ai';
import { defaultAiRouting } from '@project/common/ai/ai';
import { AiOperationQueue } from '@project/common/ai/operation-queue';
import type { AiOperationPriority } from '@project/common/ai/operation-queue';
import { BrowserPromptProvider } from '@project/common/ai/providers/browser-prompt-provider';

const textTaskPriority: Readonly<Record<AiTextTask, AiOperationPriority>> = {
    gloss: 'gloss',
    chat: 'conversation',
};

/**
 * Runs providers in the current context. Tasks routed to the same configuration share one provider instance, so
 * a provider can cache sessions and models across tasks. Providers that run on this device wait for each other
 * and serve one operation at a time.
 */
export class LocalAiClient implements AiClient {
    private readonly textProviders = new Map<string, AiTextProvider>();
    private readonly queuedTextProviders = new Map<string, AiTextProvider>();
    private readonly queue = new AiOperationQueue();

    constructor(private readonly routing: AiRouting = defaultAiRouting) {}

    text(task: AiTextTask): AiTextProvider {
        return this.queuedTextProvider(this.routing.text[task], textTaskPriority[task]);
    }

    private queuedTextProvider(config: AiTextProviderConfig, priority: AiOperationPriority): AiTextProvider {
        return cached(this.queuedTextProviders, { config, priority }, () => {
            const provider = cached(this.textProviders, config, () => createTextProvider(config));
            return textRunsOnDevice(config) ? queuedText(provider, this.queue, priority) : provider;
        });
    }
}

function createTextProvider(config: AiTextProviderConfig): AiTextProvider {
    switch (config.kind) {
        case 'browser-prompt':
            return new BrowserPromptProvider();
    }
}

/** Whether a text provider runs on this device. Providers behind an account or API key will not. */
function textRunsOnDevice(config: AiTextProviderConfig): boolean {
    switch (config.kind) {
        case 'browser-prompt':
            return true;
    }
}

/** Queues generation. Availability checks and downloads run at once: downloads need the click that started them. */
const queuedText = (
    provider: AiTextProvider,
    queue: AiOperationQueue,
    priority: AiOperationPriority
): AiTextProvider => ({
    availability: (options) => provider.availability(options),
    prepare: (options, onProgress) => provider.prepare(options, onProgress),
    generate: (request, signal) =>
        queue.run(priority, signal, (operationSignal) => provider.generate(request, operationSignal)),
    stream: (request, signal, onContextUsage) =>
        queue.stream(priority, signal, (operationSignal) => provider.stream(request, operationSignal, onContextUsage)),
});

function cached<C, P>(providers: Map<string, P>, config: C, create: () => P): P {
    const key = JSON.stringify(config);
    let provider = providers.get(key);
    if (!provider) {
        provider = create();
        providers.set(key, provider);
    }
    return provider;
}
