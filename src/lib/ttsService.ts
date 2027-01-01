// src/lib/ttsService.ts
import {
  getGenerativeModel,
  ResponseModality,
  type GenerativeModel,
  type TextPart,
} from "firebase/ai";
import { getCachedAudio, putCachedAudio } from "./db";
import { ai, assertAppCheckReady } from "./firebase";
import type { PageAnalysisResult } from "./schemas";

export type StorySegment = PageAnalysisResult["segments"][number];
export type SegmentMood = StorySegment["mood"];

export const TTS_MODEL: string =
  import.meta.env.VITE_GEMINI_TTS_MODEL || "gemini-3.8-flash-tts";

const NARRATOR_VOICE = "Kore";
const CHARACTER_VOICES = ["Puck", "Aoede", "Fenrir", "Leda", "Zephyr"] as const;

const PLAYABLE_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/webm",
]);

const MOOD_STYLE_MAP: Record<StorySegment["mood"], string> = {
  calm: "calm, soothing children's bedtime storybook tone",
  warm: "warm, engaging children's audiobook storyteller",
  playful: "playful, cheerful, and lively for young children",
  excited: "bright, joyful, and enthusiastic",
  suspenseful: "gentle, curious, softly hushed storybook suspense",
  gentle: "soft, tender, and reassuring",
};

const modelCache = new Map<string, GenerativeModel>();

export type TtsErrorCode =
  | "ABORTED"
  | "EMPTY_AUDIO"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "OFFLINE"
  | "NETWORK"
  | "UNKNOWN";

export class TtsSynthesisError extends Error {
  readonly code: TtsErrorCode;
  readonly retryable: boolean;

  constructor(code: TtsErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "TtsSynthesisError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface SynthesizeSegmentParams {
  bookId: string;
  pageId: string;
  segmentIndex: number;
  segment: StorySegment;
  signal?: AbortSignal;
  /** When true, returns cached audio if present but skips calling Gemini. */
  cacheOnly?: boolean;
}

export interface SynthesizeSegmentResult {
  blob: Blob;
  source: "gemini" | "cache";
  voiceName: string;
}

function fnv1aHashHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function fnv1aHashUint(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveVoiceName(
  segment: Pick<StorySegment, "speakerRole" | "speakerName">
): string {
  if (segment.speakerRole === "narrator") return NARRATOR_VOICE;
  const normalized = segment.speakerName.trim().toLowerCase() || "character";
  const idx = fnv1aHashUint(normalized) % CHARACTER_VOICES.length;
  return CHARACTER_VOICES[idx];
}

export function buildAudioCacheKey(params: {
  bookId: string;
  pageId: string;
  segmentIndex: number;
  voiceName: string;
  mood: StorySegment["mood"];
  text: string;
  modelName?: string;
}): string {
  const modelName = params.modelName ?? TTS_MODEL;
  const contentHash = fnv1aHashHex(
    `${modelName}|${params.voiceName}|${params.mood}|${params.text.trim()}`
  );
  return `${params.bookId}:${params.pageId}:${params.segmentIndex}:${params.voiceName}:${contentHash}`;
}

function getTtsModel(voiceName: string): GenerativeModel {
  const cacheKey = `${TTS_MODEL}:${voiceName}`;
  const existing = modelCache.get(cacheKey);
  if (existing) return existing;

  const model = getGenerativeModel(ai, {
    model: TTS_MODEL,
    generationConfig: {
      responseModalities: [ResponseModality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      },
    },
  });

  modelCache.set(cacheKey, model);
  return model;
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hasRiffHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

function parseSampleRate(mimeType: string, fallback = 24000): number {
  const match = /rate\s*=\s*(\d+)/i.exec(mimeType);
  if (!match) return fallback;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed < 8000 || parsed > 96000) {
    return fallback;
  }
  return parsed;
}

/**
 * Prepends a standard 44-byte RIFF/WAVE header to raw 16-bit signed
 * little-endian mono PCM bytes so Web Audio and HTML audio can decode it.
 */
export function wrapPcm16AsWav(
  pcmBytes: Uint8Array,
  sampleRate = 24000
): Uint8Array<ArrayBuffer> {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmBytes.byteLength;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const output = new Uint8Array(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  output.set(pcmBytes, 44);
  return output;
}

function normalizeAudioBlob(
  base64Data: string,
  rawMimeType: string
): Blob {
  const rawBytes = decodeBase64ToBytes(base64Data);
  const baseMime = rawMimeType.split(";")[0]?.trim().toLowerCase() ?? "";

  if (PLAYABLE_AUDIO_MIMES.has(baseMime)) {
    const isWavMime = baseMime === "audio/wav" || baseMime === "audio/x-wav";
    if (!isWavMime || hasRiffHeader(rawBytes)) {
      return new Blob([rawBytes], { type: baseMime });
    }
  }

  const sampleRate = parseSampleRate(rawMimeType, 24000);
  const wavBytes = wrapPcm16AsWav(rawBytes, sampleRate);
  return new Blob([wavBytes], { type: "audio/wav" });
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof TtsSynthesisError && err.code === "ABORTED") return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function classifyError(err: unknown, signal?: AbortSignal): TtsSynthesisError {
  if (err instanceof TtsSynthesisError) return err;
  if (isAbortError(err, signal)) {
    return new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return new TtsSynthesisError("OFFLINE", "Device is offline.", false);
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
    return new TtsSynthesisError("RATE_LIMITED", msg, true);
  }
  if (msg.includes("503") || msg.includes("UNAVAILABLE")) {
    return new TtsSynthesisError("UNAVAILABLE", msg, true);
  }
  if (msg.toLowerCase().includes("failed to fetch") || msg.toLowerCase().includes("network")) {
    return new TtsSynthesisError("NETWORK", msg, false);
  }
  return new TtsSynthesisError("UNKNOWN", msg, false);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new TtsSynthesisError("ABORTED", "Narration request cancelled.", false)
    );
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(
        new TtsSynthesisError("ABORTED", "Narration request cancelled.", false)
      );
    };

    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function generateWithBackoff(
  model: GenerativeModel,
  part: TextPart,
  signal?: AbortSignal,
  maxRetries = 2
): Promise<Blob> {
  let lastError: TtsSynthesisError | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
    }

    try {
      const result = await model.generateContent(
        [part],
        signal ? { signal } : undefined
      );

      if (signal?.aborted) {
        throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
      }

      const inlineParts = result.response.inlineDataParts() ?? [];
      const audioPart = inlineParts.find((p) =>
        p.inlineData.mimeType.toLowerCase().startsWith("audio/")
      );

      if (!audioPart?.inlineData.data) {
        throw new TtsSynthesisError(
          "EMPTY_AUDIO",
          "Gemini TTS response did not contain audio data.",
          false
        );
      }

      return normalizeAudioBlob(
        audioPart.inlineData.data,
        audioPart.inlineData.mimeType
      );
    } catch (err) {
      const classified = classifyError(err, signal);
      lastError = classified;
      if (!classified.retryable || attempt === maxRetries) {
        throw classified;
      }

      const delayMs = 750 * Math.pow(2, attempt) + Math.random() * 350;
      await sleepWithAbort(delayMs, signal);
    }
  }

  throw lastError ?? new TtsSynthesisError("UNKNOWN", "TTS synthesis failed.", false);
}

/**
 * Checks IndexedDB cache first, then calls Gemini TTS with deterministic voice
 * assignment, speechMetadata.style delivery hints, and WAV normalization.
 */
export async function synthesizeSegmentAudio(
  params: SynthesizeSegmentParams
): Promise<SynthesizeSegmentResult> {
  const { bookId, pageId, segmentIndex, segment, signal, cacheOnly } = params;
  const cleanText = segment.text.trim();
  if (!cleanText) {
    throw new TtsSynthesisError("EMPTY_AUDIO", "Segment has no text to speak.", false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  const voiceName = resolveVoiceName(segment);
  const cacheKey = buildAudioCacheKey({
    bookId,
    pageId,
    segmentIndex,
    voiceName,
    mood: segment.mood,
    text: cleanText,
  });

  try {
    const cachedBlob = await getCachedAudio(cacheKey);
    if (cachedBlob && cachedBlob.size > 0) {
      return { blob: cachedBlob, source: "cache", voiceName };
    }
  } catch {
    // Proceed to network synthesis if IndexedDB read fails
  }

  if (cacheOnly) {
    throw new TtsSynthesisError("UNAVAILABLE", "Segment is not cached.", false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new TtsSynthesisError("OFFLINE", "Device is offline.", false);
  }

  await assertAppCheckReady();

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  const model = getTtsModel(voiceName);
  // Keep segment.text strictly verbatim; delivery cues live only in speechMetadata.style.
  const textPart: TextPart = {
    type: "text",
    text: cleanText,
    speechMetadata: {
      style: MOOD_STYLE_MAP[segment.mood],
    },
  };

  const audioBlob = await generateWithBackoff(model, textPart, signal);

  // Persist playable audio locally; swallow storage quota errors so playback succeeds.
  try {
    await putCachedAudio({
      cacheKey,
      bookId,
      pageId,
      audioBlob,
      mimeType: audioBlob.type || "audio/wav",
      createdAt: Date.now(),
    });
  } catch {
    // Non-fatal
  }

  return { blob: audioBlob, source: "gemini", voiceName };
}

export interface SynthesizeQuestReplyParams {
  text: string;
  speakerName: string;
  mood: SegmentMood;
  signal?: AbortSignal;
}

/**
 * Synthesizes an ephemeral Voice Quest reply using the same Gemini TTS model,
 * deterministic voice picker, mood style hints, WAV normalization, and
 * abortable backoff — without writing clips into persistent IndexedDB cache.
 */
export async function synthesizeQuestReplyAudio(
  params: SynthesizeQuestReplyParams
): Promise<{ blob: Blob; voiceName: string }> {
  const { text, speakerName, mood, signal } = params;
  const cleanText = text.trim();
  if (!cleanText) {
    throw new TtsSynthesisError("EMPTY_AUDIO", "Reply has no text to speak.", false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Voice Quest reply cancelled.", false);
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new TtsSynthesisError("OFFLINE", "Device is offline.", false);
  }

  await assertAppCheckReady();

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Voice Quest reply cancelled.", false);
  }

  const normalizedSpeaker = speakerName.trim().toLowerCase();
  const speakerRole: StorySegment["speakerRole"] =
    !normalizedSpeaker ||
    normalizedSpeaker === "narrator" ||
    normalizedSpeaker === "story guide"
      ? "narrator"
      : "character";

  const voiceName = resolveVoiceName({
    speakerRole,
    speakerName: speakerName.trim() || "Story Guide",
  });

  const model = getTtsModel(voiceName);
  const textPart: TextPart = {
    type: "text",
    text: cleanText,
    speechMetadata: {
      style: MOOD_STYLE_MAP[mood],
    },
  };

  const audioBlob = await generateWithBackoff(model, textPart, signal);
  return { blob: audioBlob, voiceName };
}
