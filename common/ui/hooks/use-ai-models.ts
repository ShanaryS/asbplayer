import { useCallback, useEffect, useRef, useState } from 'react';
import type { AiAvailability, AiClient } from '@project/common/ai';
import { asbError } from '@project/common/util/log';

const recheckIntervalMs = 2000;
/**
 * How long a model that needs downloading is checked again. Chrome can report an installed model as downloadable for
 * several seconds after it starts, including right after a download that finished at once.
 */
const downloadableRecheckMs = 30000;

/** The models the AI features share, and the language text answers are written in. */
export interface AiModels {
    /** BCP 47 code of the learner's language, which answers are written in. */
    readonly outputLanguage: string;
    /** Whether the text model can answer in that language, once checked. */
    readonly text?: AiAvailability;
    readonly refresh: () => void;
}

interface CheckedModels {
    readonly outputLanguage: string;
    readonly text: AiAvailability;
}

async function checkModels(ai: AiClient, language: string): Promise<CheckedModels> {
    const text = await ai
        .text('chat')
        .availability({ outputLanguage: language })
        .catch((error: unknown): AiAvailability => {
            asbError('ai', 'Failed to check AI availability:', error);
            return { state: 'unavailable', reason: 'device' };
        });
    return { outputLanguage: language, text };
}

const sameAvailability = (a: AiAvailability, b: AiAvailability) =>
    a.state === b.state && (a.state !== 'unavailable' || (b.state === 'unavailable' && a.reason === b.reason));

/** Keeps the earlier result when a check finds nothing new, so that a repeated check does not re-render. */
const latest = (previous: CheckedModels | undefined, next: CheckedModels) =>
    previous && previous.outputLanguage === next.outputLanguage && sameAvailability(previous.text, next.text)
        ? previous
        : next;

/**
 * Checks the shared models for the learner's language, and again while a download is in progress. A model that
 * needs downloading is checked again for a short while after each check the learner starts.
 */
export function useAiModels(ai: AiClient, language: string): AiModels {
    const [checked, setChecked] = useState<CheckedModels>();
    const [revision, setRevision] = useState(0);
    const [recheck, setRecheck] = useState(0);
    const recheckDeadlineRef = useRef(0);
    const refresh = useCallback(() => setRevision((revision) => revision + 1), []);

    useEffect(() => {
        recheckDeadlineRef.current = Date.now() + downloadableRecheckMs;
    }, [ai, language, revision]);

    useEffect(() => {
        let active = true;
        void checkModels(ai, language).then((models) => active && setChecked((previous) => latest(previous, models)));
        return () => {
            active = false;
        };
    }, [ai, language, revision, recheck]);

    useEffect(() => {
        const state = checked?.text.state;
        const waiting =
            state === 'downloading' || (state === 'downloadable' && Date.now() < recheckDeadlineRef.current);
        if (!waiting) return;
        const timeout = setTimeout(() => setRecheck((recheck) => recheck + 1), recheckIntervalMs);
        return () => clearTimeout(timeout);
    }, [checked, revision, recheck]);

    return {
        outputLanguage: checked?.outputLanguage ?? language,
        text: checked?.text,
        refresh,
    };
}
