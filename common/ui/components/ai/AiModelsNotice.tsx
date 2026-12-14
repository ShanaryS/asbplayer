import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { AiClient } from '@project/common/ai';
import { aiErrorMessage, aiUnavailableMessage } from '@project/common/ui/components/ai/ai-messages';
import type { AiModels } from '@project/common/ui/hooks/use-ai-models';

interface Props {
    ai: AiClient;
    models: AiModels;
    /** BCP 47 code of asbplayer's UI language. */
    uiLanguage: string;
}

/** Download progress started by this notice. The fraction is unknown until the browser first reports it. */
interface Download {
    readonly fraction?: number;
}

/**
 * Says that the AI features run on a model the browser picks for this device, downloads it with one click, and says
 * why it cannot answer when it cannot. Renders nothing in browsers without built-in AI beyond saying so.
 */
export default function AiModelsNotice({ ai, models, uiLanguage }: Props) {
    const { t } = useTranslation();
    const [download, setDownload] = useState<Download>();
    const [error, setError] = useState<unknown>();
    const { outputLanguage, text, refresh } = models;
    if (!text) return null; // Still checking, which takes a moment

    const handleDownload = () => {
        // The download starts in this click, because browsers only download models during a user gesture.
        setDownload({});
        setError(undefined);
        void ai
            .text('chat')
            .prepare({ outputLanguage }, (fraction) => setDownload({ fraction }))
            .catch(setError)
            .finally(() => {
                setDownload(undefined);
                refresh();
            });
    };

    const downloading = download !== undefined || text.state === 'downloading';

    return (
        <Stack spacing={1} sx={{ mb: 2 }}>
            {!(text.state === 'unavailable' && text.reason === 'browser') && (
                <Typography variant="body2" color="text.secondary">
                    {t('ai.notice')}
                </Typography>
            )}
            {text.state === 'unavailable' && (
                <Alert severity="warning">{aiUnavailableMessage(t, uiLanguage, outputLanguage, text.reason)}</Alert>
            )}
            {downloading ? (
                <LinearProgress
                    variant={download?.fraction === undefined ? 'indeterminate' : 'determinate'}
                    value={download?.fraction === undefined ? undefined : download.fraction * 100}
                />
            ) : (
                text.state === 'downloadable' && (
                    <Button variant="contained" onClick={handleDownload}>
                        {t('ai.download')}
                    </Button>
                )
            )}
            {error !== undefined && (
                <Alert severity="error">{aiErrorMessage(t, uiLanguage, outputLanguage, error)}</Alert>
            )}
        </Stack>
    );
}
