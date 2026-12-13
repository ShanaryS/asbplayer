import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { FileWithId } from '@project/common/file-selector';
import { hasFfmpegAudioClipSource } from '@project/common/audio-clip/audio-clip-source';
import { TestHost } from '@project/common/audio-transcode/test-host';
import { useTranscodedAudio } from '@project/common/app/ui/hooks/use-transcoded-audio';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Harness = ({
    file,
    host,
    audioTrackIndex,
    previousConversionId,
}: {
    file?: FileWithId;
    host: TestHost;
    audioTrackIndex?: number;
    previousConversionId?: number;
}) => {
    const conversion = useTranscodedAudio(file, host, audioTrackIndex);
    const reportFailure = (conversionId: number | undefined) => {
        if (conversionId !== undefined) conversion.fail(conversionId, new Error('Playback failed'));
    };
    return (
        <>
            <output
                data-state={conversion.state}
                data-conversion-id={conversion.conversionId}
                data-clip-key={conversion.state === 'on-demand' ? conversion.clipKey : undefined}
                data-track-index={conversion.state === 'on-demand' ? conversion.trackIndex : undefined}
                data-required={conversion.required}
            >
                {conversion.codecName}
            </output>
            <button data-fail onClick={() => reportFailure(conversion.conversionId)}>
                Fail
            </button>
            <button data-fail-stale onClick={() => reportFailure(previousConversionId)}>
                Fail previous conversion
            </button>
        </>
    );
};

let container: HTMLDivElement;
let root: Root;

const box = (type: string, ...parts: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + parts.reduce((size, part) => size + part.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(
        [...type].map((character) => character.charCodeAt(0)),
        4
    );
    let offset = 8;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return bytes;
};

const mp4WithAudio = (...formats: string[]) =>
    box(
        'moov',
        ...formats.map((format) =>
            box(
                'trak',
                box(
                    'mdia',
                    box('hdlr', new Uint8Array(8), new Uint8Array([115, 111, 117, 110])),
                    box('minf', box('stbl', box('stsd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), box(format))))
                )
            )
        )
    );

const file = (id: string, formats = ['ac-3']): FileWithId => ({
    id,
    file: new File([mp4WithAudio(...formats)], `${id}.mp4`),
});

const output = () => container.querySelector('output')!;
const state = () => output().getAttribute('data-state');
const render = async (
    f: FileWithId | undefined,
    host: TestHost,
    audioTrackIndex?: number,
    previousConversionId?: number
) => {
    await act(async () =>
        root.render(
            <Harness
                file={f}
                host={host}
                audioTrackIndex={audioTrackIndex}
                previousConversionId={previousConversionId}
            />
        )
    );
};
const waitForState = async (expected: string) => {
    const deadline = Date.now() + 2000;
    while (state() !== expected && Date.now() < deadline) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
    }
    expect(state()).toBe(expected);
};

beforeAll(() => {
    if (Blob.prototype.arrayBuffer === undefined) {
        Blob.prototype.arrayBuffer = function () {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as ArrayBuffer);
                reader.onerror = () => reject(reader.error);
                reader.readAsArrayBuffer(this);
            });
        };
    }
});

beforeEach(() => {
    root = createRoot((container = document.createElement('div')));
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((mime) =>
        mime === 'video/mp4' ? 'probably' : ''
    );
});

afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
});

it('transitions to on-demand for unsupported source audio, registers a clip source, and unregisters on unmount', async () => {
    const host = new TestHost();
    await render(file('ac3'), host);
    await waitForState('on-demand');

    const clipKey = output().getAttribute('data-clip-key')!;
    expect(clipKey).toBeTruthy();
    expect(output().textContent).toBe('AC-3');
    expect(output().getAttribute('data-required')).toBe('true');
    expect(hasFfmpegAudioClipSource(clipKey)).toBe(true);

    await render(undefined, host);
    expect(state()).toBe('idle');
    expect(hasFfmpegAudioClipSource(clipKey)).toBe(false);
});

it('transitions through pending to on-demand for an explicit audio track choice', async () => {
    const host = new TestHost();
    const multi = file('multi', ['mp4a', 'Opus']);
    await render(multi, host, 1);
    await waitForState('on-demand');
    expect(output().getAttribute('data-track-index')).toBe('1');
    expect(output().textContent).toBe('OPUS');
});

it('ignores stale playback failures and marks the current conversion failed', async () => {
    const host = new TestHost();
    const first = file('first');
    await render(first, host);
    await waitForState('on-demand');
    const firstId = Number(output().getAttribute('data-conversion-id'));

    await render(file('second'), host, undefined, firstId);
    await waitForState('on-demand');

    await act(async () => container.querySelector<HTMLButtonElement>('[data-fail-stale]')!.click());
    expect(state()).toBe('on-demand');

    await act(async () => container.querySelector<HTMLButtonElement>('[data-fail]')!.click());
    expect(state()).toBe('failed');
});
