import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AiAvailability, AiClient } from '@project/common/ai';
import { useAiModels } from '@project/common/ui/hooks/use-ai-models';
import type { AiModels } from '@project/common/ui/hooks/use-ai-models';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
});

/** A client whose text model reports the given states in turn, then the last one from then on. */
function client(textStates: AiAvailability['state'][]) {
    const textAvailability = vi.fn(async (): Promise<AiAvailability> => {
        const state = textStates.length > 1 ? textStates.shift()! : textStates[0];
        return state === 'unavailable' ? { state, reason: 'device' } : { state };
    });
    const ai = { text: () => ({ availability: textAvailability }) } as unknown as AiClient;
    return { ai, textAvailability };
}

async function renderModels(ai: AiClient) {
    const result: { current?: AiModels } = {};
    const Harness = () => {
        result.current = useAiModels(ai, 'en');
        return null;
    };
    await act(async () => root.render(<Harness />));
    return result;
}

/** Lets time pass in steps, so that React renders what each timer changes before the next one is due. */
async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
        await act(async () => vi.advanceTimersByTimeAsync(500));
    }
}

describe('useAiModels', () => {
    it('notices a model that Chrome reports as downloadable for a moment after it starts', async () => {
        const { ai } = client(['downloadable', 'downloadable', 'available']);

        const models = await renderModels(ai);
        expect(models.current?.text?.state).toBe('downloadable');

        await advance(4000);
        expect(models.current?.text?.state).toBe('available');
    });

    it('stops checking a model that stays downloadable, until the learner asks again', async () => {
        const { ai, textAvailability } = client(['downloadable']);

        const models = await renderModels(ai);
        await advance(60000);
        const checks = textAvailability.mock.calls.length;
        expect(checks).toBeGreaterThan(5);
        expect(checks).toBeLessThan(20);
        await advance(60000);
        expect(textAvailability).toHaveBeenCalledTimes(checks);

        await act(async () => models.current!.refresh());
        await advance(10000);
        expect(textAvailability.mock.calls.length).toBeGreaterThan(checks + 2);
    });

    it('does not check an available model again', async () => {
        const { ai, textAvailability } = client(['available']);

        await renderModels(ai);
        await advance(60000);

        expect(textAvailability).toHaveBeenCalledTimes(1);
    });
});
