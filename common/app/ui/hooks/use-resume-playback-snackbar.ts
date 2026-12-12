import useSnackbar from '@project/common/ui/hooks/use-snackbar';
import type { TranscodedAudioPayload } from '@project/common';

/** Retain a timed-out resume offer until audio selection and subtitles are ready. */
export const useResumePlaybackSnackbar = ({
    position,
    conversion,
    subtitlesReady,
    blocked,
    onDismiss,
}: {
    position: number | undefined;
    source?: string;
    conversion: TranscodedAudioPayload;
    subtitlesReady: boolean;
    blocked: boolean;
    onDismiss: () => void;
}) => {
    const ready = conversion.state !== 'pending' && subtitlesReady;
    const snackbar = useSnackbar({
        open: position !== undefined && !blocked,
        refreshKey: ready,
        onClose: onDismiss,
        onTimeout: () => {
            if (ready && !blocked) onDismiss();
        },
    });

    return blocked ? { ...snackbar, open: false } : snackbar;
};
