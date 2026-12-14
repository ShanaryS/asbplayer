import type { TFunction } from 'i18next';
import type { AiUnavailableReason } from '@project/common/ai';
import { AiUnavailableError, languageName } from '@project/common/ai';

/** Explains in the UI language why the AI cannot answer in `language`, a BCP 47 code. */
export function aiUnavailableMessage(
    t: TFunction,
    uiLanguage: string,
    language: string,
    reason: AiUnavailableReason
): string {
    return reason === 'language'
        ? t('error.unsupportedLanguage', { language: languageName(language, uiLanguage) })
        : t('ai.unavailable');
}

/** Words a failed AI request for the UI, explaining unavailability where the error gives a reason. */
export function aiErrorMessage(t: TFunction, uiLanguage: string, language: string, error: unknown): string {
    if (error instanceof AiUnavailableError) return aiUnavailableMessage(t, uiLanguage, language, error.reason);
    return t('ai.failed', { message: error instanceof Error ? error.message : String(error) });
}
