import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AiClient, AiTextProvider, AiTextRequest } from '@project/common/ai';
import type { ExplainTarget } from '@project/common/ai/features/explain';
import AiChatPanel from '@project/common/ui/components/ai/AiChatPanel';
import type { AiModels } from '@project/common/ui/hooks/use-ai-models';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    Element.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

const models: AiModels = { outputLanguage: 'en', text: { state: 'available' }, refresh: () => {} };

/** A client whose chat model answers every request at once, and the requests it was asked. */
function chatClient() {
    const requests: AiTextRequest[] = [];
    const chat = {
        async *stream(request: AiTextRequest) {
            requests.push(request);
            yield 'An answer';
        },
    } as unknown as AiTextProvider;
    const ai = { text: () => chat } as unknown as AiClient;
    return { ai, requests };
}

const explainTarget = (line: string): ExplainTarget => ({
    request: { line, content: `Explain ${line}`, brief: `Explain ${line}` },
    requestedAt: Date.now(),
});

async function renderPanel(ai: AiClient, target: ExplainTarget | undefined) {
    await act(async () =>
        root.render(<AiChatPanel ai={ai} models={models} uiLanguage="en" title={undefined} explainTarget={target} />)
    );
}

describe('AiChatPanel', () => {
    it('explains a request once, also when a panel is shown again with it', async () => {
        const { ai, requests } = chatClient();
        const target = explainTarget('町の壊滅は');

        await renderPanel(ai, target);
        await act(async () => root.render(<></>));
        await renderPanel(ai, target);
        expect(requests).toHaveLength(1);

        await renderPanel(ai, explainTarget('免れないか'));
        expect(requests).toHaveLength(2);
    });
});
