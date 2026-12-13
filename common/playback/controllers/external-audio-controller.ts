import type {
    AudioPlaybackEvent,
    AudioPlaybackSettings,
    AudioPlaybackState,
    VideoPlaybackEvent,
    VideoPlaybackState,
} from '@project/common/playback/media/media';
import { asbError, asbTrace, asbWarn } from '@project/common/util/log';

const seekSyncThresholdMs = 60;
const playSyncThresholdMs = 250;
const softSyncThresholdMs = 200;
const softSyncClearMs = 50;
const softSyncSettleMs = 500;
const videoSyncRateCooldownMs = 1_500;
const hardSeekThresholdMs = 750;
const hardSeekCooldownMs = 1_500;
const videoStallToleranceMs = 5;
const videoSyncRateAdjustment = 0.1;
const driftCheckIntervalMs = 250;
// An iOS installed web app paused in the background for about 5 s cannot start audio from Now Playing until it is
// opened again (https://bugs.webkit.org/show_bug.cgi?id=243258). Converted audio's play() stays pending or its clock
// stands still, and audio the video plays itself does not start either. Setting navigator.audioSession.type to
// 'playback' and sending Now Playing actions straight to the player instead of through the parent relay did not
// help. Keeping audio playing while paused might, at the cost of battery and other apps' audio. So rather than let
// the muted video run ahead silently, it is held until the audio clock moves.
const audioStartTimeoutMs = 1_000;

export interface ExternalAudioTrack {
    readonly active: boolean;
}

interface ExternalAudioControllerCallbacks {
    readonly videoState: () => VideoPlaybackState;
    readonly videoIsVisible: () => boolean;
    readonly audioState: () => AudioPlaybackState;
    readonly play: () => Promise<void>;
    readonly pause: () => void;
    readonly playAudio: () => Promise<boolean>;
    readonly pauseAudio: () => void;
    readonly seekAudio: (timestampMs: number) => void;
    readonly audioSettingsChanged: (settings: AudioPlaybackSettings) => void;
    readonly videoSyncRateChanged: (factor: number) => void;
    readonly onError: (error: unknown) => void;
}

/** Coordinates on-demand external audio using media state and engine callbacks, without browser elements or events. */
export default class ExternalAudioController {
    private track: ExternalAudioTrack = { active: false };
    private bound = false;
    private resumeAfterBuffering = false;
    private internallyPausing = false;
    private videoWaiting = false;
    private playbackFailureLogged = false;
    private audioStartPending = false;
    private audioClock?: { readonly timeMs: number; readonly stillSinceMs: number };
    private generation = 0;
    private lastAudioSeekAtMs = 0;
    private lastAudioStartAtMs = 0;
    private lastVideoSyncRateChangeAtMs = 0;
    private lastObservedVideoTimeMs?: number;
    private videoSyncRateFactor = 1;
    private interval?: ReturnType<typeof setInterval>;

    constructor(private readonly callbacks: ExternalAudioControllerCallbacks) {}

    private trace(message: string, details?: unknown): void {
        asbTrace('audio/controller', message, {
            track: { active: this.track.active },
            bound: this.bound,
            generation: this.generation,
            video: this.callbacks.videoState(),
            audio: this.callbacks.audioState(),
            resumeAfterBuffering: this.resumeAfterBuffering,
            internallyPausing: this.internallyPausing,
            videoWaiting: this.videoWaiting,
            audioStartPending: this.audioStartPending,
            videoSyncRateFactor: this.videoSyncRateFactor,
            details,
        });
    }

    bind(): void {
        if (this.bound) return;
        this.bound = true;
        this.attach();
    }

    unbind(): void {
        this.bound = false;
        ++this.generation;
        clearInterval(this.interval);
        this.interval = undefined;
        this.callbacks.pauseAudio();
        this.resumeAfterBuffering = false;
        this.internallyPausing = false;
        this.audioStartPending = false;
        this.lastObservedVideoTimeMs = undefined;
        this.setVideoSyncRateFactor(1);
        this.lastVideoSyncRateChangeAtMs = 0;
    }

    trackChanged(track: ExternalAudioTrack): void {
        ++this.generation;
        this.track = track;
        this.trace('Converted audio track changed');
        this.playbackFailureLogged = false;
        this.videoWaiting = false;
        this.lastObservedVideoTimeMs = undefined;
        this.setVideoSyncRateFactor(1);
        this.lastAudioSeekAtMs = 0;
        this.lastAudioStartAtMs = 0;
        this.lastVideoSyncRateChangeAtMs = 0;
        clearInterval(this.interval);
        this.interval = undefined;
        this.audioStartPending = false;
        if (!track.active) {
            this.resumeAfterBuffering = false;
            this.internallyPausing = false;
        }
        if (this.bound) this.attach();
    }

    pauseRequested(): void {
        this.resumeAfterBuffering = false;
        if (!this.audioStartPending) return;
        this.audioStartPending = false;
        this.callbacks.pauseAudio();
    }

    videoEvent(event: VideoPlaybackEvent): void {
        if (!this.bound || !this.track.active) return;
        switch (event) {
            case 'play':
            case 'playing':
                this.play();
                break;
            case 'pause':
            case 'ended':
                this.lastObservedVideoTimeMs = undefined;
                this.setVideoSyncRateFactor(1);
                this.applyAudioSettings();
                if (!this.audioStartPending) this.callbacks.pauseAudio(); // A hold keeps the pending audio play.
                if (this.internallyPausing) {
                    this.internallyPausing = false;
                } else {
                    this.resumeAfterBuffering = false;
                    // Pre-align paused audio in the background so resuming playback starts without a seek stall.
                    if (event === 'pause' && !this.callbacks.audioState().seeking) {
                        this.synchronizeTime('pause');
                    }
                }
                break;
            case 'seeking':
                this.lastObservedVideoTimeMs = undefined;
                this.synchronizeTime('seeking');
                break;
            case 'seeked': {
                this.lastObservedVideoTimeMs = undefined;
                const audio = this.callbacks.audioState();
                const driftMs = Math.abs(audio.currentTimeMs - this.callbacks.videoState().currentTimeMs);
                if (audio.paused || (!audio.seeking && driftMs > hardSeekThresholdMs)) {
                    this.synchronizeTime('seeked');
                }
                if (!this.callbacks.videoState().paused) this.play();
                break;
            }
            case 'waiting':
                this.videoWaiting = true;
                this.lastObservedVideoTimeMs = undefined;
                this.setVideoSyncRateFactor(1);
                this.callbacks.pauseAudio();
                break;
            case 'canplay':
                this.videoWaiting = false;
                this.canPlay();
                break;
            case 'ratechange':
            case 'volumechange':
                this.applyAudioSettings();
                break;
        }
    }

    audioEvent(event: AudioPlaybackEvent): void {
        if (!this.bound || !this.track.active) return;
        if (event === 'waiting') {
            if (!this.audioFinished()) this.pauseForAudio();
        } else {
            this.canPlay();
        }
    }

    audioError(error: unknown): void {
        if (!this.bound || !this.track.active) return;
        this.pauseForAudio();
        this.resumeAfterBuffering = false;
        asbError('audio/playback', 'Converted audio media error', { error });
        this.callbacks.onError(error);
    }

    private attach(): void {
        if (!this.track.active) return;
        this.applyAudioSettings();
        this.synchronizeTime('attach');
        if (!this.callbacks.videoState().paused) this.play();
        else if (this.resumeAfterBuffering) this.canPlay();
        this.interval = setInterval(() => this.correctDrift(), driftCheckIntervalMs);
    }

    private setVideoSyncRateFactor(factor: number, driftMs?: number): void {
        if (this.videoSyncRateFactor === factor) return;
        const previousVideoSyncRateFactor = this.videoSyncRateFactor;
        this.videoSyncRateFactor = factor;
        this.lastVideoSyncRateChangeAtMs = Date.now();
        this.callbacks.videoSyncRateChanged(factor);
        if (driftMs !== undefined) {
            this.trace('Adjusting muted video playback rate to sync with audio', {
                driftMs,
                previousVideoSyncRateFactor,
                videoSyncRateFactor: factor,
            });
        }
    }

    private applyAudioSettings(): void {
        this.callbacks.audioSettingsChanged(this.callbacks.videoState());
    }

    private audioFinished(): boolean {
        const audio = this.callbacks.audioState();
        const timestampMs = this.callbacks.videoState().currentTimeMs;
        return (
            audio.attached &&
            Number.isFinite(audio.durationMs) &&
            (timestampMs >= audio.durationMs || (audio.ended && timestampMs >= audio.durationMs - seekSyncThresholdMs))
        );
    }

    private playable(): boolean {
        if (this.audioFinished()) return true;
        const audio = this.callbacks.audioState();
        if (!audio.attached || !audio.ready) return false;
        const timestampMs = this.callbacks.videoState().currentTimeMs;
        return audio.buffered.end > timestampMs + 50 && audio.buffered.start <= timestampMs + 20;
    }

    private seekAudio(timestampMs: number, reason: string): void {
        this.lastAudioSeekAtMs = Date.now();
        this.setVideoSyncRateFactor(1);
        this.applyAudioSettings();
        this.trace('Synchronizing converted audio timestamp', {
            reason,
            driftMs: this.callbacks.audioState().currentTimeMs - timestampMs,
            targetMs: timestampMs,
        });
        this.callbacks.seekAudio(timestampMs);
        // A seek is not the audio clock moving on its own, so it keeps the time the clock has stood still.
        if (this.audioClock) {
            this.audioClock = { ...this.audioClock, timeMs: this.callbacks.audioState().currentTimeMs };
        }
    }

    private synchronizeTime(reason: string, thresholdMs = seekSyncThresholdMs): void {
        const audio = this.callbacks.audioState();
        const timestampMs = this.callbacks.videoState().currentTimeMs;
        if (this.audioFinished()) {
            this.callbacks.pauseAudio();
            return;
        }
        if (audio.hasMetadata && Math.abs(audio.currentTimeMs - timestampMs) > thresholdMs) {
            this.seekAudio(timestampMs, reason);
        }
    }

    /** Returns how long the audio clock has stood still, measured across calls and restarted when it moves. */
    private audioClockStillMs(): number {
        const timeMs = this.callbacks.audioState().currentTimeMs;
        const nowMs = performance.now();
        if (this.audioClock?.timeMs !== timeMs) this.audioClock = { timeMs, stillSinceMs: nowMs };
        return nowMs - this.audioClock.stillSinceMs;
    }

    private holdForAudioStart(): void {
        this.trace('Holding video until converted audio starts');
        this.audioStartPending = true;
        this.resumeAfterBuffering = true;
        this.internallyPausing = true;
        this.callbacks.pause();
    }

    private pauseForAudio(): void {
        this.audioStartPending = false;
        this.lastObservedVideoTimeMs = undefined;
        if (!this.callbacks.videoState().paused) {
            this.trace('Holding video for converted audio');
            this.resumeAfterBuffering = true;
            this.internallyPausing = true;
            this.callbacks.pause();
        }
        this.callbacks.pauseAudio();
    }

    private playAudio(): void {
        if (this.audioFinished()) return;
        this.lastAudioStartAtMs = Date.now();
        const generation = this.generation;
        void this.callbacks.playAudio().then(
            (played) => {
                if (generation === this.generation && played) this.playbackFailureLogged = false;
            },
            (error: unknown) => {
                if (generation !== this.generation) return;
                this.pauseForAudio();
                this.resumeAfterBuffering = false;
                if (error instanceof Error && error.name === 'NotAllowedError') return;
                if (this.playbackFailureLogged) return;
                this.playbackFailureLogged = true;
                asbWarn('audio/playback', 'Could not play converted audio', { error });
                this.callbacks.onError(error);
            }
        );
    }

    private play(): void {
        this.videoWaiting = false;
        this.audioStartPending = false;
        this.audioClock = undefined;
        this.lastObservedVideoTimeMs = undefined;
        const audio = this.callbacks.audioState();
        if (audio.paused && !audio.seeking) this.synchronizeTime('play', playSyncThresholdMs);
        if (!this.playable()) {
            this.pauseForAudio();
            return;
        }
        this.resumeAfterBuffering = false;
        if (audio.paused) this.playAudio();
    }

    private canPlay(): void {
        if (this.callbacks.videoState().ready) this.videoWaiting = false;
        if (this.audioFinished()) {
            this.callbacks.pauseAudio();
        } else if (!this.callbacks.audioState().seeking && this.callbacks.audioState().paused) {
            this.synchronizeTime('canplay');
        }
        if (this.resumeAfterBuffering && !this.audioStartPending && this.playable() && !this.videoWaiting) {
            this.trace('Converted audio available; resuming video');
            this.resumeAfterBuffering = false;
            void this.callbacks
                .play()
                .catch((error: unknown) => asbWarn('audio/playback', 'Could not resume video', { error }));
        } else if (!this.callbacks.videoState().paused && this.playable() && !this.videoWaiting) {
            if (this.callbacks.audioState().paused) this.playAudio();
        }
    }

    private correctDrift(): void {
        if (this.resumeAfterBuffering) {
            this.lastObservedVideoTimeMs = undefined;
            this.applyAudioSettings();
            // Resume once the audio clock moves, or recover as from buffering if the audio stopped trying to play.
            const audio = this.callbacks.audioState();
            if (this.audioStartPending && (audio.paused || audio.currentTimeMs !== this.audioClock?.timeMs)) {
                this.audioStartPending = false;
            }
            this.canPlay();
            return;
        }
        const video = this.callbacks.videoState();
        if (video.paused || this.videoWaiting) {
            this.lastObservedVideoTimeMs = undefined;
            this.setVideoSyncRateFactor(1);
            this.applyAudioSettings();
            return;
        }
        if (!this.playable()) {
            this.setVideoSyncRateFactor(1);
            this.pauseForAudio();
            return;
        }
        if (this.audioFinished()) {
            this.lastObservedVideoTimeMs = undefined;
            this.setVideoSyncRateFactor(1);
            this.applyAudioSettings();
            this.callbacks.pauseAudio();
            return;
        }
        // With the video hidden its clock is unreliable and drift is not visible, but a corrective seek is audible.
        // Synchronization resumes when the video is visible again; seeks are still followed.
        const videoVisible = this.callbacks.videoIsVisible();
        const previousVideoTimeMs = videoVisible ? this.lastObservedVideoTimeMs : undefined;
        this.lastObservedVideoTimeMs = videoVisible ? video.currentTimeMs : undefined;
        // Native video elements (e.g. iOS AVPlayer on blob MP4s) can freeze silently without firing `waiting`.
        // Hold audio until the video clock moves again instead of nudging playbackRate or hard-seeking into a stall.
        if (
            previousVideoTimeMs !== undefined &&
            Math.abs(video.currentTimeMs - previousVideoTimeMs) < videoStallToleranceMs
        ) {
            this.setVideoSyncRateFactor(1);
            this.applyAudioSettings();
            if (!this.callbacks.audioState().paused) {
                this.trace('Pausing converted audio while video clock is stalled', {
                    videoCurrentTimeMs: video.currentTimeMs,
                });
                this.callbacks.pauseAudio();
            }
            return;
        }
        const audio = this.callbacks.audioState();
        const driftMs = audio.currentTimeMs - video.currentTimeMs; // negative means audio lags behind video
        const absDriftMs = Math.abs(driftMs);
        if (audio.paused) {
            this.audioClock = undefined; // The clock only counts as standing still while the audio is trying to play.
            if (absDriftMs > seekSyncThresholdMs) this.seekAudio(video.currentTimeMs, 'audio-paused');
            this.playAudio();
            return;
        }
        if (audio.seeking) return;
        if (this.audioClockStillMs() >= audioStartTimeoutMs) {
            this.holdForAudioStart();
            return;
        }
        if (!videoVisible) {
            this.setVideoSyncRateFactor(1);
            this.applyAudioSettings();
            return;
        }

        const now = Date.now();
        const elapsedSinceSeek = now - this.lastAudioSeekAtMs;
        const elapsedSinceStart = now - this.lastAudioStartAtMs;
        const hardSettled = elapsedSinceSeek >= hardSeekCooldownMs && elapsedSinceStart >= hardSeekCooldownMs;
        if (absDriftMs > hardSeekThresholdMs && hardSettled) {
            this.seekAudio(video.currentTimeMs, 'large-drift');
            return;
        }
        const softSettled = elapsedSinceSeek >= softSyncSettleMs && elapsedSinceStart >= softSyncSettleMs;
        const overshot = (this.videoSyncRateFactor < 1 && driftMs > 0) || (this.videoSyncRateFactor > 1 && driftMs < 0);
        if (absDriftMs < softSyncClearMs || overshot) {
            this.setVideoSyncRateFactor(1, driftMs);
        } else if (
            absDriftMs > softSyncThresholdMs &&
            softSettled &&
            now - this.lastVideoSyncRateChangeAtMs >= videoSyncRateCooldownMs
        ) {
            // Gently slow down or speed up muted video instead of touching audio playbackRate (which stalls iOS CoreAudio).
            this.setVideoSyncRateFactor(
                driftMs < 0 ? 1 - videoSyncRateAdjustment : 1 + videoSyncRateAdjustment,
                driftMs
            );
        }
        this.applyAudioSettings();
    }
}
