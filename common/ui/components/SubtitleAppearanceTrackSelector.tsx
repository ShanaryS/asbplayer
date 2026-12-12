import MenuItem from '@mui/material/MenuItem';
import { useTranslation } from 'react-i18next';
import SettingsTextField from '@project/common/ui/components/SettingsTextField';
import BaselineDifferenceDot from '@project/common/ui/components/BaselineDifference';

const maxTracks = 3;

interface Props {
    track: Track;
    /** 0-based tracks with a setting that differs from track 0. */
    differingTracks: readonly number[];
    onTrackSelected: (track: Track) => void;
}

type Track = number | 'all';

export default function SubtitleAppearanceTrackSelector({ track, differingTracks, onTrackSelected }: Props) {
    const { t } = useTranslation();

    return (
        <>
            <SettingsTextField
                select
                fullWidth
                color="primary"
                variant="outlined"
                size="small"
                label={
                    <>
                        {t('settings.subtitleTrack')}
                        <BaselineDifferenceDot differs={differingTracks.length > 0} />
                    </>
                }
                helperText={track === 'all' ? t('settings.subtitleTrackSelectorHelper') : undefined}
                value={track}
                onChange={(e) =>
                    e.target.value === 'all' ? onTrackSelected('all') : onTrackSelected(Number(e.target.value))
                }
            >
                <MenuItem value={'all'}>{t('settings.allSubtitleTracks')}</MenuItem>
                {[...Array(maxTracks).keys()].map((i) => {
                    return (
                        <MenuItem key={i} value={i}>
                            {t('settings.subtitleTrackChoice', { trackNumber: i + 1 })}
                            <BaselineDifferenceDot differs={differingTracks.includes(i)} />
                        </MenuItem>
                    );
                })}
            </SettingsTextField>
        </>
    );
}
