import { useTranslation } from 'react-i18next';
import Box from '@mui/material/Box';
import Tooltip from '@project/common/ui/components/Tooltip';

interface DotProps {
    differs: boolean;
}

/** Placed after a setting's label when its value differs from the value it overrides or falls back to. */
export default function BaselineDifferenceDot({ differs }: DotProps) {
    const { t } = useTranslation();

    if (!differs) {
        return null;
    }

    return (
        <Tooltip title={t('settings.differsFromBaseline')}>
            <Box
                component="span"
                role="img"
                sx={{
                    display: 'inline-block',
                    flexShrink: 0,
                    alignSelf: 'center',
                    verticalAlign: 'middle',
                    width: 8,
                    height: 8,
                    ml: 0.75,
                    borderRadius: '50%',
                    bgcolor: 'primary.main',
                }}
            />
        </Tooltip>
    );
}

interface TrackNumbersProps {
    /** 1-based numbers of the subtitle tracks whose value differs from this baseline value. */
    trackNumbers: readonly number[];
}

/** Placed after a baseline setting's label to list the subtitle tracks whose values differ from it. */
export function BaselineDifferenceTrackNumbers({ trackNumbers }: TrackNumbersProps) {
    const { t } = useTranslation();

    if (!trackNumbers.length) {
        return null;
    }

    return (
        <Tooltip title={t('settings.differsFromBaseline')} describeChild>
            <Box
                component="sup"
                role="img"
                aria-label={trackNumbers
                    .map((trackNumber) => t('settings.subtitleTrackChoice', { trackNumber }))
                    .join(', ')}
                sx={{ ml: 0.5, color: 'primary.main', fontWeight: 'bold', lineHeight: 0 }}
            >
                {trackNumbers.join(' ')}
            </Box>
        </Tooltip>
    );
}
