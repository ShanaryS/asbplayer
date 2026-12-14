import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAiClient, RemoteAiClient, serveAiPort } from '@project/common/ai';
import type { AiHostMessage, AiHostPort, AiOperation } from '@project/common/ai';
import { connectExtensionAiHost } from '@project/common/app/services/extension-ai-host-port';

const toApp = (message: object) =>
    window.dispatchEvent(
        new MessageEvent('message', { source: window, data: { sender: 'asbplayer-extension-to-player', message } })
    );

/**
 * Stands in for the extension's script on the app's page: serves each connection with the host, or refuses them.
 * Returns the connection IDs the app disconnected.
 */
function relayTo(host: LocalAiClient | undefined) {
    const disconnected: string[] = [];
    const operationListenersById = new Map<string, (operation: AiOperation) => void>();
    const listener = (event: MessageEvent) => {
        if (event.data?.sender !== 'asbplayerv2') return;
        const { command, connectionId, operation } = event.data.message;
        if (command === 'connect-ai-host') {
            if (!host) {
                toApp({ command: 'disconnect-ai-host', connectionId });
                return;
            }
            const port: AiHostPort = {
                postMessage: (reply: AiHostMessage) => toApp({ command: 'ai-host-reply', connectionId, reply }),
                onMessage: { addListener: (listener) => operationListenersById.set(connectionId, listener) },
                onDisconnect: { addListener: () => undefined },
                disconnect: () => toApp({ command: 'disconnect-ai-host', connectionId }),
            };
            serveAiPort(host, port);
            toApp({ command: 'ai-host-connected', connectionId });
        } else if (command === 'send-ai-operation') {
            operationListenersById.get(connectionId)?.(operation);
        } else if (command === 'disconnect-ai-host') {
            disconnected.push(connectionId);
        }
    };
    window.addEventListener('message', listener);
    cleanups.push(() => window.removeEventListener('message', listener));
    return disconnected;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
});

const request = { messages: [{ role: 'user' as const, content: 'Q' }] };

describe('connectExtensionAiHost', () => {
    it("carries the app's operations to the extension's AI host and its answers back", async () => {
        const host = new LocalAiClient();
        vi.spyOn(host.text('chat'), 'stream').mockImplementation(async function* () {
            yield 'Hel';
            yield 'lo';
        });
        const disconnected = relayTo(host);
        const client = new RemoteAiClient(connectExtensionAiHost);

        const chunks: string[] = [];
        for await (const chunk of client.text('chat').stream(request)) chunks.push(chunk);

        expect(chunks).toEqual(['Hel', 'lo']);
        await vi.waitFor(() => expect(disconnected).toHaveLength(1)); // The finished operation frees its connection
    });

    it('fails the operation when the extension cannot reach its AI host', async () => {
        relayTo(undefined);
        const client = new RemoteAiClient(connectExtensionAiHost);

        await expect(client.text('chat').generate(request)).rejects.toThrow('could not connect');
    });
});
