import { v4 as uuidv4 } from 'uuid';
import type { AiClientPort, AiHostMessage } from '@project/common/ai';
import type {
    ConnectAiHostMessage,
    DisconnectAiHostMessage,
    SendAiOperationMessage,
} from '@project/common/protocol/message';
import type { AsbPlayerCommand } from '@project/common/protocol/command';

type AppToExtensionMessage = ConnectAiHostMessage | SendAiOperationMessage | DisconnectAiHostMessage;

/** Posts to the extension's script on this page, which shares the page's window. */
const post = (message: AppToExtensionMessage) =>
    window.postMessage(
        { sender: 'asbplayerv2', message } satisfies AsbPlayerCommand<AppToExtensionMessage>,
        window.origin
    );

/**
 * Connects to the extension's AI host through the extension's script on this page. Each connection carries one
 * operation, like the ports RemoteAiClient uses in the extension's own pages.
 */
export function connectExtensionAiHost(): Promise<AiClientPort> {
    const connectionId = uuidv4();
    const messageListeners: ((message: AiHostMessage) => void)[] = [];
    const disconnectListeners: (() => void)[] = [];
    let open = true;

    return new Promise((resolve, reject) => {
        const close = () => {
            open = false;
            window.removeEventListener('message', listener);
        };
        const port: AiClientPort = {
            postMessage: (operation) => post({ command: 'send-ai-operation', connectionId, operation }),
            onMessage: { addListener: (listener) => messageListeners.push(listener) },
            onDisconnect: { addListener: (listener) => disconnectListeners.push(listener) },
            disconnect: () => {
                if (!open) return;
                close();
                post({ command: 'disconnect-ai-host', connectionId });
            },
        };
        const listener = (event: MessageEvent) => {
            if (event.source !== window || event.data?.sender !== 'asbplayer-extension-to-player') return;
            const message = event.data.message;
            if (message?.connectionId !== connectionId) return;
            switch (message.command) {
                case 'ai-host-connected':
                    resolve(port);
                    break;
                case 'ai-host-reply':
                    for (const listener of messageListeners) listener(message.reply);
                    break;
                case 'disconnect-ai-host':
                    close();
                    reject(new Error('The extension could not connect to its AI host'));
                    for (const listener of disconnectListeners) listener();
                    break;
            }
        };
        window.addEventListener('message', listener);
        post({ command: 'connect-ai-host', connectionId });
    });
}
