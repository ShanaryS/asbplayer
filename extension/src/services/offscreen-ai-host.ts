import { LocalAiClient, serveAiPort } from '@project/common/ai';
import { aiPortName } from '@/services/extension-ai-client';

/** Serves the AI operations pages send over ports, with providers running in this offscreen document. */
export function hostAiOperations() {
    const client = new LocalAiClient();
    const listener = (port: Browser.runtime.Port) => {
        if (port.name === aiPortName) serveAiPort(client, port);
    };
    browser.runtime.onConnect.addListener(listener);
    return () => browser.runtime.onConnect.removeListener(listener);
}
