import type { SubtitleModel } from '@project/common';

/** A subtitle with the lines around it, which most prompts need to read it correctly. */
export interface SubtitleContext {
    readonly text: string;
    /** Lines before and after it on the same track. */
    readonly previousLines: readonly string[];
    readonly nextLines: readonly string[];
    /** Lines shown at the same time on other tracks, which are often a translation. */
    readonly referenceLines: readonly string[];
}

/** Cues on other tracks are scanned this far around a line, so long cues that start earlier still count. */
const referenceWindowMs = 10_000;

const noTracks: ReadonlySet<number> = new Set();

export const subtitleText = (subtitle: SubtitleModel) => subtitle.originalText ?? subtitle.text;

/**
 * The text of lines on other tracks that overlap the subtitle at the position in time. Expects subtitles sorted by
 * start time, as the player keeps them. Excluded tracks, such as machine translations, add nothing a model can use.
 */
export function referenceLines(
    subtitles: readonly SubtitleModel[],
    position: number,
    excludedTracks: ReadonlySet<number> = noTracks
): string[] {
    const subtitle = subtitles[position];
    const overlaps = (other: SubtitleModel) =>
        other.track !== subtitle.track &&
        !excludedTracks.has(other.track) &&
        other.start < subtitle.end &&
        other.end > subtitle.start &&
        subtitleText(other).trim() !== '';
    const lines: string[] = [];
    for (let i = position - 1; i >= 0 && subtitles[i].originalStart > subtitle.originalStart - referenceWindowMs; i--) {
        if (overlaps(subtitles[i])) lines.unshift(subtitleText(subtitles[i]));
    }
    for (
        let i = position + 1;
        i < subtitles.length && subtitles[i].originalStart < subtitle.originalEnd + referenceWindowMs;
        i++
    ) {
        if (overlaps(subtitles[i])) lines.push(subtitleText(subtitles[i]));
    }
    return lines;
}

/** The context of the subtitle at the position. Expects subtitles sorted by start time, as the player keeps them. */
export function subtitleContext(
    subtitles: readonly SubtitleModel[],
    position: number,
    lineCount: number,
    excludedTracks?: ReadonlySet<number>
): SubtitleContext {
    const { track } = subtitles[position];
    const sameTrack = (from: number, step: number) => {
        const lines: string[] = [];
        for (let i = from; i >= 0 && i < subtitles.length && lines.length < lineCount; i += step) {
            if (subtitles[i].track === track) lines.push(subtitleText(subtitles[i]));
        }
        return step < 0 ? lines.reverse() : lines;
    };
    return {
        text: subtitleText(subtitles[position]),
        previousLines: sameTrack(position - 1, -1),
        nextLines: sameTrack(position + 1, 1),
        referenceLines: referenceLines(subtitles, position, excludedTracks),
    };
}
