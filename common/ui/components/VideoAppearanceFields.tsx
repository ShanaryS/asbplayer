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
    formatZoomFactor,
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

// Give 1x-3x nearly half the zoom slider track (5% steps) so low-zoom adjustments stay fine while still reaching 8x
const zoomSliderSplit = 300;
const zoomSliderLowStep = 5;
const zoomSliderHighStep = 10;
const zoomSliderSplitPosition = (zoomSliderSplit - videoAppearanceRanges.zoom.min) / zoomSliderLowStep;
const zoomSliderMaxPosition =
    zoomSliderSplitPosition + (videoAppearanceRanges.zoom.max - zoomSliderSplit) / zoomSliderHighStep;

const zoomToSliderPosition = (zoom: number): number =>
    zoom <= zoomSliderSplit
        ? (zoom - videoAppearanceRanges.zoom.min) / zoomSliderLowStep
        : zoomSliderSplitPosition + (zoom - zoomSliderSplit) / zoomSliderHighStep;

const sliderPositionToZoom = (position: number): number =>
    position <= zoomSliderSplitPosition
        ? videoAppearanceRanges.zoom.min + position * zoomSliderLowStep
        : zoomSliderSplit + (position - zoomSliderSplitPosition) * zoomSliderHighStep;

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
    const isZoom = field === 'zoom';
    const { min, max, step } = videoAppearanceRanges[field];
    const formatValue = isZoom ? formatZoomFactor : (v: number) => `${v}%`;

    return (
        <div>
            <Typography variant="subtitle2" color="textSecondary">
                {t(numberFieldLabelKeys[field])}
                <SettingDifferenceDot differs={value !== defaultVideoAppearance[field]} />
            </Typography>
            <Slider
                color="primary"
                value={isZoom ? zoomToSliderPosition(draftValue) : draftValue}
                min={isZoom ? 0 : min}
                max={isZoom ? zoomSliderMaxPosition : max}
                step={isZoom ? 1 : step}
                scale={isZoom ? sliderPositionToZoom : undefined}
                getAriaValueText={formatValue}
                valueLabelDisplay="auto"
                valueLabelFormat={formatValue}
                onChange={(_, v) => setDraftValue(isZoom ? sliderPositionToZoom(v as number) : (v as number))}
                onChangeCommitted={(_, v) => onCommit(isZoom ? sliderPositionToZoom(v as number) : (v as number))}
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
