import { asbError } from '@project/common/util/log';
import type { Command, Message } from '@project/common';
import { ensureOffscreenAudioServiceDocument } from '@/services/offscreen-document';
import { aiHostSender } from '@/services/extension-ai-client';
import { errorReply } from '@project/extension/src/services/messaging';

/**
 * Starts the offscreen document, which hosts the AI providers for pages that connect to it. The browser stops the
 * background when it is idle, which would end the sessions the providers keep between requests.
 */
export default class AiHostHandler {
    get sender() {
        return aiHostSender;
    }

    get command() {
        return 'start-ai-host';
    }

    handle(command: Command<Message>, sender: Browser.runtime.MessageSender, sendResponse: (response?: any) => void) {
        ensureOffscreenAudioServiceDocument().then(
            () => sendResponse(true),
            (error) => {
                asbError('ai', 'Failed to start the AI host:', error);
                sendResponse(errorReply(error));
            }
        );
        return true;
    }
}
