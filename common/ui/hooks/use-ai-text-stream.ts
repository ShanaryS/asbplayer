import { useCallback, useEffect, useRef, useState } from 'react';
import type { AiContextUsage, AiTextProvider, AiTextRequest } from '@project/common/ai';
import { asbError } from '@project/common/util/log';

/** How a response ended: complete, failed, or undefined when it was stopped. */
export type AiTextStreamResult = { readonly response: string } | { readonly error: unknown } | undefined;

/** Streams one response at a time into state. Starting another response or unmounting stops the current one. */
export function useAiTextStream() {
    const [text, setText] = useState('');
    const [running, setRunning] = useState(false);
    const controllerRef = useRef<AbortController>(undefined);

    const stop = useCallback(() => controllerRef.current?.abort(), []);

    const start = useCallback(
        async (
            provider: AiTextProvider,
            request: AiTextRequest,
            onContextUsage?: (usage: AiContextUsage) => void
        ): Promise<AiTextStreamResult> => {
            controllerRef.current?.abort();
            const controller = new AbortController();
            controllerRef.current = controller;
            setText('');
            setRunning(true);
            let response = '';
            try {
                for await (const chunk of provider.stream(request, controller.signal, onContextUsage)) {
                    response += chunk;
                    setText(response);
                }
                return { response };
            } catch (error) {
                if (controller.signal.aborted) return;
                asbError('ai', 'Failed to generate a response:', error);
                return { error };
            } finally {
                if (controllerRef.current === controller) setRunning(false);
            }
        },
        []
    );

    useEffect(() => () => controllerRef.current?.abort(), []);

    return { text, running, start, stop };
}
