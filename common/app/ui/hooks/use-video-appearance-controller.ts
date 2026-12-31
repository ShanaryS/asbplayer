import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Rect, VideoAppearance } from '@project/common/video-appearance';
import { defaultVideoAppearance, visibleOverlayRect } from '@project/common/video-appearance';
import type { VideoAppearanceStore } from '@project/common/video-appearance/video-appearance-controller';
import { VideoAppearanceController } from '@project/common/video-appearance/video-appearance-controller';

const zoomIndicatorZIndex = 10; // Matches the player's transient indicators above the video and blur overlay

interface Params {
    readonly video: HTMLVideoElement | undefined;
    /** The player element overlays such as the zoom indicator join. */
    readonly parentRef: React.RefObject<HTMLElement | null>;
    /** Height in pixels of top-anchored overlays inside the player (such as the mobile toolbar). */
    readonly topOverlayClearance: number;
    /** The configured appearance as the app's settings hold it. */
    readonly storedAppearance: VideoAppearance;
    readonly store: VideoAppearanceStore;
}

const appTopOverlays = (topOverlayClearance: number): Rect[] => {
    const rects: Rect[] = [];
    // Same-origin parent frame overlays (such as the statistics overlay) sit over the player iframe
    const frame = window.frameElement;
    if (frame?.parentElement) {
        const frameRect = frame.getBoundingClientRect();
        for (const sibling of frame.parentElement.children) {
            if (sibling === frame) continue;
            const rect = visibleOverlayRect(sibling);
            if (!rect) continue;
            rects.push({
                left: rect.left - frameRect.left,
                top: rect.top - frameRect.top,
                width: rect.width,
                height: rect.height,
            });
        }
    }

    if (topOverlayClearance > 0) rects.push({ left: 0, top: 0, width: window.innerWidth, height: topOverlayClearance });

    return rects;
};

/**
 * Draws the player's video with the app's video appearance, which shortcuts and touch gestures change. Returns the
 * controller, once there is a video, and the appearance the video is drawn with.
 */
export const useVideoAppearanceController = ({
    video,
    parentRef,
    topOverlayClearance,
    storedAppearance,
    store,
}: Params) => {
    const [appearance, setAppearance] = useState<VideoAppearance>(defaultVideoAppearance);
    const topOverlayClearanceRef = useRef(topOverlayClearance);
    topOverlayClearanceRef.current = topOverlayClearance;
    const controller = useMemo(() => {
        if (!video) return;
        const controller: VideoAppearanceController = new VideoAppearanceController(video, {
            store,
            parent: () => parentRef.current ?? undefined,
            zIndex: zoomIndicatorZIndex,
            topOverlays: () => appTopOverlays(topOverlayClearanceRef.current),
            onAppearanceChange: () => setAppearance(controller.appearance),
        });
        return controller;
    }, [video, parentRef, store]);

    useEffect(() => controller?.storedChanged(storedAppearance), [controller, storedAppearance]);

    useEffect(() => {
        if (!controller) return;
        controller.setEnabled(true);
        controller.bind();
        return () => controller.unbind();
    }, [controller]);

    return { controller, appearance };
};
