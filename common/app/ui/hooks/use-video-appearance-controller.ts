import { useEffect, useMemo, useState } from 'react';
import type { VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance } from '@project/common/video-appearance';
import type { VideoAppearanceStore } from '@project/common/video-appearance/video-appearance-controller';
import { VideoAppearanceController } from '@project/common/video-appearance/video-appearance-controller';

interface Params {
    readonly video: HTMLVideoElement | undefined;
    /** The configured appearance as the app's settings hold it. */
    readonly storedAppearance: Partial<VideoAppearance> | undefined;
    readonly store: VideoAppearanceStore;
}

/**
 * Draws the player's video with the app's video appearance, which shortcuts and touch gestures change. Returns the
 * controller, once there is a video, and the appearance the video is drawn with.
 */
export const useVideoAppearanceController = ({ video, storedAppearance, store }: Params) => {
    const [appearance, setAppearance] = useState<VideoAppearance>(defaultVideoAppearance);
    const controller = useMemo(() => {
        if (!video) return;
        const controller: VideoAppearanceController = new VideoAppearanceController(video, {
            store,
            onAppearanceChange: () => setAppearance(controller.appearance),
        });
        return controller;
    }, [video, store]);

    useEffect(() => controller?.storedChanged(storedAppearance), [controller, storedAppearance]);

    useEffect(() => {
        if (!controller) return;
        controller.setEnabled(true);
        controller.bind();
        return () => controller.unbind();
    }, [controller]);

    return { controller, appearance };
};
