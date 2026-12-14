import type { Command, Message } from '@project/common';
import { RemoteAiClient, UnavailableAiClient } from '@project/common/ai';
import { isFirefoxBuild } from '@/services/build-flags';
import { request } from '@project/extension/src/services/messaging';

export const aiHostSender = 'asbplayer-ai';

/** Names the ports that carry AI operations to the offscreen document. */
export const aiPortName = 'asbplayer-ai';

export interface StartAiHostMessage extends Message {
    readonly command: 'start-ai-host';
}

/** Opens a port to the offscreen document that hosts the AI providers, starting the document first. */
export async function connectAiHost(): Promise<Browser.runtime.Port> {
    const command: Command<StartAiHostMessage> = {
        sender: aiHostSender,
        message: { command: 'start-ai-host' },
    };
    await request(command);
    return browser.runtime.connect({ name: aiPortName });
}

/**
 * Runs AI operations in the offscreen document, which serves every page of the extension and the app, so that one
 * queue orders all of their work. Each operation gets its own port, so responses stream and cancelling one stops it
 * there. Content scripts cannot run providers themselves, because their page may not allow them.
 */
export const createExtensionAiClient = () =>
    isFirefoxBuild ? new UnavailableAiClient('browser') : new RemoteAiClient(connectAiHost);
