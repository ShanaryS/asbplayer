import { useEffect, useMemo, useRef, useState } from 'react';
import type { VideoAppearance } from '@project/common/video-appearance';
import { BlurMaskController } from '@project/common/ui/blur-mask-controller';

const zIndex = 5; // Above the video and beneath the player's subtitles and controls

interface Params {
    readonly video: HTMLVideoElement | undefined;
    /** The player element the mask joins. */
    readonly parentRef: React.RefObject<HTMLElement | null>;
    /** How the video is drawn, which decides where its picture is. */
    readonly appearance: VideoAppearance;
}

/**
 * Keeps the player's blur mask over its video's visible picture. Returns the controller, once there is a video, and
 * whether the mask is shown.
 */
export const useBlurMaskController = ({ video, parentRef, appearance }: Params) => {
    const [visible, setVisible] = useState(false);
    const appearanceRef = useRef(appearance);
    appearanceRef.current = appearance;
    const controller = useMemo(() => {
        if (!video) return;
        const controller: BlurMaskController = new BlurMaskController(video, {
            appearance: () => appearanceRef.current,
            parent: () => parentRef.current ?? undefined,
            zIndex,
            onVisibleChange: () => setVisible(controller.visible),
        });
        return controller;
    }, [video, parentRef]);

    useEffect(() => () => controller?.hide(), [controller]);
    useEffect(() => controller?.layout(), [controller, appearance]);

    return { controller, visible };
};
