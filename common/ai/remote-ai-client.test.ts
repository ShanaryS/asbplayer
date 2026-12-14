import { describe, expect, it, vi } from 'vitest';
import { AiContextFullError, AiUnavailableError } from '@project/common/ai/ai';
import type { AiClient, AiContextUsage } from '@project/common/ai/ai';
import { LocalAiClient } from '@project/common/ai/local-ai-client';
import { AiOperationPreemptedError } from '@project/common/ai/operation-queue';
import { HostedAiClient, RemoteAiClient, serveAiPort } from '@project/common/ai/remote-ai-client';

/** An in-memory stand-in for an extension port, which delivers messages asynchronously. */
class FakePort {
    peer?: FakePort;
    private connected = true;
    private readonly messageListeners: ((message: never) => void)[] = [];
    private readonly disconnectListeners: (() => void)[] = [];
    readonly onMessage = { addListener: (listener: (message: never) => void) => this.messageListeners.push(listener) };
    readonly onDisconnect = { addListener: (listener: () => void) => this.disconnectListeners.push(listener) };

    postMessage(message: unknown) {
        if (!this.connected) throw new Error('Attempting to use a disconnected port object');
        const peer = this.peer!;
        queueMicrotask(() => peer.receive(message));
    }

    disconnect() {
        if (!this.connected) return;
        this.connected = false;
        const peer = this.peer!;
        queueMicrotask(() => peer.disconnected());
    }

    private receive(message: unknown) {
        if (this.connected) this.messageListeners.forEach((listener) => listener(message as never));
    }

    private disconnected() {
        if (!this.connected) return;
        this.connected = false;
        this.disconnectListeners.forEach((listener) => listener());
    }
}

/** A client whose operations each connect to a host serving `host` in the same process. */
const remoteClient = (host: AiClient) =>
    new RemoteAiClient(async () => {
        const client = new FakePort();
        const server = new FakePort();
        client.peer = server;
        server.peer = client;
        serveAiPort(host, server);
        return client;
    });

const request = { messages: [{ role: 'user' as const, content: 'Q' }] };

describe('RemoteAiClient', () => {
    it('performs operations through the hosting client', async () => {
        const host = new LocalAiClient();
        vi.spyOn(host.text('gloss'), 'generate').mockResolvedValue('answer');

        await expect(remoteClient(host).text('gloss').generate(request)).resolves.toBe('answer');
    });

    it('streams the response as the host produces it', async () => {
        const host = new LocalAiClient();
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(host.text('chat'), 'stream').mockImplementation(async function* () {
            yield 'Hel';
            await released;
            yield 'lo';
        });
        const chunks = remoteClient(host).text('chat').stream(request)[Symbol.asyncIterator]();

        await expect(chunks.next()).resolves.toEqual({ done: false, value: 'Hel' });
        release();
        await expect(chunks.next()).resolves.toEqual({ done: false, value: 'lo' });
        await expect(chunks.next()).resolves.toMatchObject({ done: true });
    });

    it('stops the host when the caller aborts', async () => {
        const host = new LocalAiClient();
        let hostSignal: AbortSignal | undefined;
        vi.spyOn(host.text('gloss'), 'generate').mockImplementation((_, signal) => {
            hostSignal = signal;
            return new Promise(() => undefined);
        });
        const controller = new AbortController();
        const response = remoteClient(host).text('gloss').generate(request, controller.signal);
        await vi.waitFor(() => expect(hostSignal).toBeDefined());

        controller.abort();

        await expect(response).rejects.toThrow();
        await vi.waitFor(() => expect(hostSignal?.aborted).toBe(true));
    });

    it('keeps why the host cannot serve a task', async () => {
        const host = new LocalAiClient();
        vi.spyOn(host.text('chat'), 'generate').mockRejectedValue(new AiUnavailableError('device', 'No model'));

        const error = await remoteClient(host)
            .text('chat')
            .generate(request)
            .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(AiUnavailableError);
        expect((error as AiUnavailableError).reason).toBe('device');
    });

    it('tells a gloss that gave way on the host to a more urgent operation', async () => {
        const host = new LocalAiClient();
        vi.spyOn(host.text('gloss'), 'generate').mockRejectedValue(new AiOperationPreemptedError());

        const response = remoteClient(host).text('gloss').generate(request);

        await expect(response).rejects.toBeInstanceOf(AiOperationPreemptedError);
    });

    it('reports how full the host left the context, and how full a refused request would have made it', async () => {
        const host = new LocalAiClient();
        vi.spyOn(host.text('chat'), 'stream').mockImplementation(async function* (_request, _signal, onContextUsage) {
            yield 'Hi';
            onContextUsage?.({ used: 30, limit: 100 });
        });
        const usages: AiContextUsage[] = [];

        for await (const chunk of remoteClient(host)
            .text('chat')
            .stream(request, undefined, (usage) => usages.push(usage))) {
            expect(chunk).toBe('Hi');
        }
        expect(usages).toEqual([{ used: 30, limit: 100 }]);

        vi.spyOn(host.text('gloss'), 'generate').mockRejectedValue(new AiContextFullError({ used: 95, limit: 100 }));
        const error = await remoteClient(host)
            .text('gloss')
            .generate(request)
            .catch((e: unknown) => e);
        expect(error).toEqual(new AiContextFullError({ used: 95, limit: 100 }));
        expect(error).toMatchObject({ usage: { used: 95, limit: 100 } });
    });

    it('generates on the shared host and checks and downloads models in this context', async () => {
        const local = new LocalAiClient();
        const host = new LocalAiClient();
        const localAvailability = vi
            .spyOn(local.text('chat'), 'availability')
            .mockResolvedValue({ state: 'available' });
        const localPrepare = vi.spyOn(local.text('chat'), 'prepare').mockResolvedValue();
        vi.spyOn(local.text('chat'), 'generate').mockRejectedValue(new Error('Generated in this context'));
        vi.spyOn(host.text('chat'), 'generate').mockResolvedValue('From the host');
        const client = new HostedAiClient(local, remoteClient(host));

        await expect(client.text('chat').availability()).resolves.toEqual({ state: 'available' });
        await client.text('chat').prepare();
        await expect(client.text('chat').generate(request)).resolves.toBe('From the host');

        expect(localAvailability).toHaveBeenCalled();
        expect(localPrepare).toHaveBeenCalled();
    });
});
