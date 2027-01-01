// src/lib/pageAudioQueue.ts
// Keeps whole pages of narration decoded in memory, so that a page plays
// without stopping and the next one is ready by the time it is turned.
import {
  synthesizePageAudio,
  TtsSynthesisError,
  type StorySegment,
  type SynthesizePageParams,
  type SynthesizePageResult,
} from "./ttsService";

/** When a line starts within its page's audio. */
export interface LineCue {
  segmentIndex: number;
  start: number;
}

export interface PreparedPage {
  buffer: AudioBuffer;
  cues: LineCue[];
  source: SynthesizePageResult["source"];
  geminiError?: TtsSynthesisError;
}

interface Silence {
  start: number;
  end: number;
}

interface QueueEntry {
  controller: AbortController;
  promise: Promise<PreparedPage>;
  ready: boolean;
}

const SAMPLE_RATE = 44_100;
const FRAME_SECONDS = 0.02;
const MIN_SILENCE_SECONDS = 0.08;
/** Kept around speech when trimming, so soft consonants are not clipped. */
const EDGE_PADDING_SECONDS = 0.06;

/** Finds where speech starts and stops, and the quiet gaps in between. */
function findSpeech(samples: Float32Array): {
  start: number;
  end: number;
  silences: Silence[];
} {
  const frameSize = Math.round(SAMPLE_RATE * FRAME_SECONDS);
  const levels: number[] = [];
  for (let offset = 0; offset < samples.length; offset += frameSize) {
    const end = Math.min(samples.length, offset + frameSize);
    let sum = 0;
    for (let i = offset; i < end; i++) sum += samples[i] * samples[i];
    levels.push(Math.sqrt(sum / (end - offset)));
  }

  const duration = samples.length / SAMPLE_RATE;
  const threshold = levels.reduce((max, level) => Math.max(max, level), 0) * 0.04;
  const first = levels.findIndex((level) => level > threshold);
  if (first === -1) return { start: 0, end: duration, silences: [] };
  let last = levels.length - 1;
  while (levels[last] <= threshold) last--;

  const silences: Silence[] = [];
  let quietFrom = -1;
  for (let i = first; i <= last; i++) {
    if (levels[i] <= threshold) {
      if (quietFrom === -1) quietFrom = i;
    } else if (quietFrom !== -1) {
      const silence = { start: quietFrom * FRAME_SECONDS, end: i * FRAME_SECONDS };
      if (silence.end - silence.start >= MIN_SILENCE_SECONDS) silences.push(silence);
      quietFrom = -1;
    }
  }

  return {
    start: Math.max(0, first * FRAME_SECONDS - EDGE_PADDING_SECONDS),
    end: Math.min(duration, (last + 1) * FRAME_SECONDS + EDGE_PADDING_SECONDS),
    silences,
  };
}

/** Rough speaking time of a line, counting the pauses its punctuation adds. */
function speakingWeight(text: string): number {
  const pauses = text.match(/[,;:.!?—]/g)?.length ?? 0;
  return Math.max(1, text.trim().length + pauses * 4);
}

/**
 * The speech service does not say when each line starts, so this estimates it
 * from line length, then moves each estimate to a pause close by.
 */
function estimateLineStarts(
  texts: string[],
  speech: { start: number; end: number; silences: Silence[] }
): number[] {
  const weights = texts.map(speakingWeight);
  const starts = [speech.start];
  let remaining = weights.reduce((sum, weight) => sum + weight, 0);

  for (let i = 1; i < texts.length; i++) {
    const from = starts[i - 1];
    const secondsPerWeight = (speech.end - from) / remaining;
    const lineLength = weights[i - 1] * secondsPerWeight;
    const nextLength = weights[i] * secondsPerWeight;
    const expected = from + lineLength;
    const reach = Math.max(0.5, Math.min(lineLength, nextLength) * 0.5);

    let best = expected;
    let bestScore = Infinity;
    for (const silence of speech.silences) {
      if (silence.end <= from + 0.1) continue;
      const distance = Math.abs((silence.start + silence.end) / 2 - expected);
      // Speakers pause longer between lines than between words.
      const score = distance - (silence.end - silence.start);
      if (distance <= reach && score < bestScore) {
        bestScore = score;
        best = Math.max(silence.start, silence.end - 0.04);
      }
    }
    starts.push(best);
    remaining -= weights[i - 1];
  }
  return starts;
}

/** A breath between separate recordings, as long as the punctuation asks for. */
function gapAfter(text: string): number {
  return /[.!?]["'”’)]*$/.test(text.trim()) ? 0.32 : 0.12;
}

/** Joins a page's recordings into one piece that plays without a break. */
async function assemblePage(
  result: SynthesizePageResult,
  segments: StorySegment[]
): Promise<PreparedPage> {
  // Unlike an AudioContext, an offline one can decode before the first tap.
  const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const cues: LineCue[] = [];
  const pieces: { samples: Float32Array; at: number }[] = [];
  let length = 0;

  for (const [clipIndex, clip] of result.clips.entries()) {
    const decoded = await decoder.decodeAudioData(await clip.blob.arrayBuffer());
    const samples = decoded.getChannelData(0);
    const speech = findSpeech(samples);

    if (clipIndex > 0) {
      const previous = result.clips[clipIndex - 1].segmentIndexes.at(-1);
      const previousText = previous === undefined ? "" : segments[previous].text;
      length += Math.round(gapAfter(previousText) * SAMPLE_RATE);
    }

    const clipStart = length / SAMPLE_RATE;
    const lineStarts = estimateLineStarts(
      clip.segmentIndexes.map((index) => segments[index].text),
      speech
    );
    clip.segmentIndexes.forEach((segmentIndex, i) => {
      cues.push({ segmentIndex, start: clipStart + lineStarts[i] - speech.start });
    });

    const trimmed = samples.subarray(
      Math.floor(speech.start * SAMPLE_RATE),
      Math.ceil(speech.end * SAMPLE_RATE)
    );
    pieces.push({ samples: trimmed, at: length });
    length += trimmed.length;
  }

  const buffer = new AudioBuffer({
    length: Math.max(1, length),
    numberOfChannels: 1,
    sampleRate: SAMPLE_RATE,
  });
  const output = buffer.getChannelData(0);
  for (const piece of pieces) output.set(piece.samples, piece.at);

  return { buffer, cues, source: result.source, geminiError: result.geminiError };
}

export class PageAudioQueue {
  private readonly entries = new Map<string, QueueEntry>();

  /** Returns the page's audio, joining a load that is already under way. */
  load(key: string, params: Omit<SynthesizePageParams, "signal">): Promise<PreparedPage> {
    const existing = this.entries.get(key);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const promise = (async () => {
      const result = await synthesizePageAudio({ ...params, signal: controller.signal });
      const page = await assemblePage(result, params.segments);
      if (controller.signal.aborted) {
        throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
      }
      return page;
    })();
    const entry: QueueEntry = { controller, promise, ready: false };
    this.entries.set(key, entry);

    promise.then(
      () => {
        entry.ready = true;
      },
      () => {
        // Forget a failure, so that the page is tried again when it is needed.
        if (this.entries.get(key) === entry) this.entries.delete(key);
      }
    );
    return promise;
  }

  /** The load for a page, or undefined if none was started or it failed. */
  pending(key: string): Promise<PreparedPage> | undefined {
    return this.entries.get(key)?.promise;
  }

  isReady(key: string): boolean {
    return this.entries.get(key)?.ready ?? false;
  }

  /** Cancels and frees every page except these. */
  retain(keys: string[]): void {
    for (const key of [...this.entries.keys()]) {
      if (!keys.includes(key)) this.drop(key);
    }
  }

  /** Cancels loads still under way, keeping pages that are ready. */
  cancelUnfinished(): void {
    for (const [key, entry] of [...this.entries]) {
      if (!entry.ready) this.drop(key);
    }
  }

  drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.controller.abort();
  }
}
