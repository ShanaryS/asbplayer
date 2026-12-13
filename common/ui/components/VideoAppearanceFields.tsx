import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Slider from '@mui/material/Slider';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { VideoAppearance, VideoAppearanceNumberKey, VideoFit } from '@project/common/video-appearance';
import {
    defaultVideoAppearance,
    isDefaultVideoAppearance,
    videoAppearanceRanges,
    videoFits,
} from '@project/common/video-appearance';
import SettingDifferenceDot from '@project/common/ui/components/SettingDifference';
import { SettingsSubSection } from '@project/common/ui/components/SettingsSection';
import SettingsTextField from '@project/common/ui/components/SettingsTextField';

const numberFieldLabelKeys: { [K in VideoAppearanceNumberKey]: string } = {
    brightness: 'settings.video.brightness',
    contrast: 'settings.video.contrast',
    saturation: 'settings.video.saturation',
    zoom: 'settings.video.zoom',
    positionX: 'settings.video.positionX',
    positionY: 'settings.video.positionY',
};

const fitLabelKeys: { [K in VideoFit]: string } = {
    contain: 'settings.video.fitContain',
    cover: 'settings.video.fitCover',
    fill: 'settings.video.fitFill',
};

interface SliderFieldProps {
    field: VideoAppearanceNumberKey;
    value: number;
    onCommit: (value: number) => void;
}

// Shows the value while dragging and saves it on release, so that each step is not written to storage and
// broadcast to every video
const SliderField = ({ field, value, onCommit }: SliderFieldProps) => {
    const { t } = useTranslation();
    const [draftValue, setDraftValue] = useState(value);
    useEffect(() => setDraftValue(value), [value]);
    const { min, max, step } = videoAppearanceRanges[field];

    return (
        <div>
            <Typography variant="subtitle2" color="textSecondary">
                {t(numberFieldLabelKeys[field])}
                <SettingDifferenceDot differs={value !== defaultVideoAppearance[field]} />
            </Typography>
            <Slider
                color="primary"
                value={draftValue}
                min={min}
                max={max}
                step={step}
                valueLabelDisplay="auto"
                valueLabelFormat={(v) => `${v}%`}
                onChange={(_, v) => setDraftValue(v as number)}
                onChangeCommitted={(_, v) => onCommit(v as number)}
            />
        </div>
    );
};

export interface VideoAppearanceFieldsProps {
    appearance: VideoAppearance;
    /** Says which videos the appearance applies to, where that is not evident. */
    helperText?: string;
    onChange: (appearance: VideoAppearance) => void;
}

/** A settings subsection that edits how a video is drawn. Fields that differ from their defaults are marked. */
const VideoAppearanceFields = ({ appearance, helperText, onChange }: VideoAppearanceFieldsProps) => {
    const { t } = useTranslation();
    const sliderField = (field: VideoAppearanceNumberKey) => (
        <SliderField
            field={field}
            value={appearance[field]}
            onCommit={(value) => onChange({ ...appearance, [field]: value })}
        />
    );

    return (
        <Stack spacing={1}>
            <SettingsSubSection>{t('settings.video.appearance')}</SettingsSubSection>
            {helperText && (
                <Typography variant="body2" color="textSecondary">
                    {helperText}
                </Typography>
            )}
            {sliderField('brightness')}
            {sliderField('contrast')}
            {sliderField('saturation')}
            <SettingsTextField
                select
                fullWidth
                label={
                    <>
                        {t('settings.video.fit')}
                        <SettingDifferenceDot differs={appearance.fit !== defaultVideoAppearance.fit} />
                    </>
                }
                value={appearance.fit}
                onChange={(event) => onChange({ ...appearance, fit: event.target.value as VideoFit })}
            >
                {videoFits.map((fit) => (
                    <MenuItem key={fit} value={fit}>
                        {t(fitLabelKeys[fit])}
                    </MenuItem>
                ))}
            </SettingsTextField>
            {sliderField('zoom')}
            {sliderField('positionX')}
            {sliderField('positionY')}
            <div>
                <Button
                    disabled={isDefaultVideoAppearance(appearance)}
                    onClick={() => onChange(defaultVideoAppearance)}
                >
                    {t('settings.reset')}
                </Button>
            </div>
        </Stack>
    );
};

export default VideoAppearanceFields;
