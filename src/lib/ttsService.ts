// src/lib/ttsService.ts
import {
  getGenerativeModel,
  ResponseModality,
  type GenerativeModel,
  type TextPart,
} from "firebase/ai";
import { getCachedAudio, putCachedAudio } from "./db";
import { ai, AppCheckTokenError, assertAppCheckReady } from "./firebase";
import {
  isKokoroLoaded,
  KOKORO_MODEL_ID,
  preloadKokoro,
  resolveKokoroVoice,
  synthesizeKokoroAudio,
  type KokoroProgressListener,
} from "./kokoroTts";
import type { PageAnalysisResult } from "./schemas";

export type StorySegment = PageAnalysisResult["segments"][number];
export type SegmentMood = StorySegment["mood"];
export type VoiceEngine = "gemini" | "kokoro";

export const TTS_MODEL: string =
  import.meta.env.VITE_GEMINI_TTS_MODEL || "gemini-3.8-flash-tts";

const VOICE_ENGINE_STORAGE_KEY = "storystage-voice-engine";
const NARRATOR_VOICE = "Aoede";
const CHARACTER_VOICES = ["Puck", "Leda", "Fenrir", "Kore", "Zephyr"] as const;
const TTS_CACHE_VERSION = "v2-soft-narrator";

export function getVoiceEnginePreference(): VoiceEngine {
  if (typeof window === "undefined") return "gemini";
  try {
    const raw = window.localStorage.getItem(VOICE_ENGINE_STORAGE_KEY);
    return raw === "kokoro" ? "kokoro" : "gemini";
  } catch {
    return "gemini";
  }
}

export function setVoiceEnginePreference(engine: VoiceEngine): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VOICE_ENGINE_STORAGE_KEY, engine);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

const PLAYABLE_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/webm",
]);

const MOOD_STYLE_MAP: Record<StorySegment["mood"], string> = {
  calm: "very soft, warm, unhurried bedtime-storyteller voice; gentle, soothing, and calm at a relaxed pace",
  warm: "warm, tender, softly spoken children's bedtime storyteller; caring and unhurried, never bright or announcer-like",
  playful: "gentle, smiling, lightly playful storybook delivery; warm and soft-spoken at a cozy pace, never loud or shouty",
  excited: "softly delighted, twinkling storybook wonder; warm and expressive for young children, never shrill or rushed",
  suspenseful: "softly hushed, curious, cozy storybook suspense; gentle and quiet without being scary",
  gentle: "very soft, tender, reassuring lullaby-like storyteller voice; slow, calm, and comforting",
};

function buildSpeechStyle(
  speakerRole: StorySegment["speakerRole"],
  mood: StorySegment["mood"]
): string {
  const moodCue = MOOD_STYLE_MAP[mood];
  if (speakerRole === "narrator") {
    return `Gentle bedtime narrator for young children, slow and soothing: ${moodCue}`;
  }
  return `Expressive, soft-spoken storybook character voice for young children: ${moodCue}`;
}

const modelCache = new Map<string, GenerativeModel>();

// Requests still running, keyed by audio cache key, so that playback can join a
// prefetch of the same sentence instead of paying for it twice.
const inFlightGemini = new Map<string, Promise<Blob>>();
// Each local job remembers who asked, so a queued one nobody wants is skipped.
const inFlightKokoro = new Map<
  string,
  { promise: Promise<Blob>; signals: (AbortSignal | undefined)[] }
>();

// Appended to the cache model name so clips made by the old WebGPU q8 path
// are not replayed.
const KOKORO_CACHE_MODEL = `${KOKORO_MODEL_ID}@wasm-q8`;

export type TtsErrorCode =
  | "ABORTED"
  | "EMPTY_AUDIO"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "OFFLINE"
  | "APP_CHECK"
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
  /** When true, skips calling Gemini (still reads cache / loaded Kokoro fallback). */
  cacheOnly?: boolean;
  /** Active preferred engine; defaults to persisted localStorage preference ("gemini"). */
  engine?: VoiceEngine;
  /** Optional download progress callback (0-100) when initializing Kokoro. */
  onLocalProgress?: KokoroProgressListener;
}

export interface SynthesizeSegmentResult {
  blob: Blob;
  source: "gemini" | "kokoro" | "cache";
  voiceName: string;
  cachedEngine?: VoiceEngine;
  /** Set when Gemini failed and Soft Local covered for it. */
  geminiError?: TtsSynthesisError;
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
  engine?: VoiceEngine;
  modelName?: string;
}): string {
  const engine = params.engine ?? "gemini";
  const modelName =
    params.modelName ?? (engine === "kokoro" ? KOKORO_MODEL_ID : TTS_MODEL);
  const contentHash = fnv1aHashHex(
    `${TTS_CACHE_VERSION}|${engine}|${modelName}|${params.voiceName}|${params.mood}|${params.text.trim()}`
  );
  return `${params.bookId}:${params.pageId}:${params.segmentIndex}:${engine}:${params.voiceName}:${contentHash}`;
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
  if (err instanceof AppCheckTokenError) {
    return new TtsSynthesisError("APP_CHECK", err.message, false);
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

async function generateShared(
  cacheKey: string,
  signal: AbortSignal | undefined,
  start: () => Promise<Blob>
): Promise<Blob> {
  const existing = inFlightGemini.get(cacheKey);
  if (existing) {
    try {
      return await existing;
    } catch (err) {
      // Retry only when the other caller cancelled and this one did not.
      const cancelledElsewhere =
        !signal?.aborted && err instanceof TtsSynthesisError && err.code === "ABORTED";
      if (!cancelledElsewhere) throw err;
    }
  }

  const request = start().finally(() => {
    if (inFlightGemini.get(cacheKey) === request) inFlightGemini.delete(cacheKey);
  });
  inFlightGemini.set(cacheKey, request);
  return request;
}

async function synthesizeWithKokoroAndCache(params: {
  bookId: string;
  pageId: string;
  segmentIndex: number;
  segment: StorySegment;
  cleanText: string;
  signal?: AbortSignal;
  onLocalProgress?: KokoroProgressListener;
}): Promise<SynthesizeSegmentResult> {
  const { bookId, pageId, segmentIndex, segment, cleanText, signal, onLocalProgress } = params;
  const voiceName = resolveKokoroVoice(segment);
  const cacheKey = buildAudioCacheKey({
    bookId,
    pageId,
    segmentIndex,
    voiceName,
    mood: segment.mood,
    text: cleanText,
    engine: "kokoro",
    modelName: KOKORO_CACHE_MODEL,
  });

  try {
    const cachedBlob = await getCachedAudio(cacheKey);
    if (cachedBlob && cachedBlob.size > 0) {
      return { blob: cachedBlob, source: "cache", voiceName, cachedEngine: "kokoro" };
    }
  } catch {
    // Proceed to local synthesis if IndexedDB read fails
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  let audioBlob: Blob;
  try {
    let job = inFlightKokoro.get(cacheKey);
    if (!job) {
      const signals = [signal];
      const promise = synthesizeKokoroAudio(
        cleanText,
        voiceName,
        onLocalProgress,
        () => signals.some((s) => !s?.aborted)
      ).finally(() => inFlightKokoro.delete(cacheKey));
      job = { promise, signals };
      inFlightKokoro.set(cacheKey, job);
    } else {
      job.signals.push(signal);
      // Keep reporting download progress to the caller that joined late.
      if (onLocalProgress) void preloadKokoro(onLocalProgress).catch(() => {});
    }
    audioBlob = await job.promise;
  } catch (err) {
    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new TtsSynthesisError("UNAVAILABLE", `Local Kokoro TTS failed: ${msg}`, false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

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
    // Non-fatal storage quota error
  }

  return { blob: audioBlob, source: "kokoro", voiceName, cachedEngine: "kokoro" };
}

/**
 * Checks IndexedDB cache first, then synthesizes with the preferred engine:
 * - "gemini" (default): Gemini TTS, falling back to already-loaded Kokoro if offline/cooling down.
 * - "kokoro": Local Kokoro-82M (`af_heart` narrator), cached locally in IndexedDB.
 */
export async function synthesizeSegmentAudio(
  params: SynthesizeSegmentParams
): Promise<SynthesizeSegmentResult> {
  const {
    bookId,
    pageId,
    segmentIndex,
    segment,
    signal,
    cacheOnly,
    engine = getVoiceEnginePreference(),
    onLocalProgress,
  } = params;
  const cleanText = segment.text.trim();
  if (!cleanText) {
    throw new TtsSynthesisError("EMPTY_AUDIO", "Segment has no text to speak.", false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  if (engine === "kokoro") {
    return synthesizeWithKokoroAndCache({
      bookId,
      pageId,
      segmentIndex,
      segment,
      cleanText,
      signal,
      onLocalProgress,
    });
  }

  const voiceName = resolveVoiceName(segment);
  const cacheKey = buildAudioCacheKey({
    bookId,
    pageId,
    segmentIndex,
    voiceName,
    mood: segment.mood,
    text: cleanText,
    engine: "gemini",
  });

  try {
    const cachedBlob = await getCachedAudio(cacheKey);
    if (cachedBlob && cachedBlob.size > 0) {
      return { blob: cachedBlob, source: "cache", voiceName, cachedEngine: "gemini" };
    }
  } catch {
    // Proceed to network synthesis if IndexedDB read fails
  }

  if (cacheOnly) {
    if (isKokoroLoaded()) {
      return synthesizeWithKokoroAndCache({
        bookId,
        pageId,
        segmentIndex,
        segment,
        cleanText,
        signal,
      });
    }
    throw new TtsSynthesisError("UNAVAILABLE", "Segment is not cached.", false);
  }

  if (signal?.aborted) {
    throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    if (isKokoroLoaded()) {
      return synthesizeWithKokoroAndCache({
        bookId,
        pageId,
        segmentIndex,
        segment,
        cleanText,
        signal,
      });
    }
    throw new TtsSynthesisError("OFFLINE", "Device is offline.", false);
  }

  try {
    await assertAppCheckReady(signal);

    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
    }

    const model = getTtsModel(voiceName);
    // Keep segment.text strictly verbatim; delivery cues live only in speechMetadata.style.
    const textPart: TextPart = {
      type: "text",
      text: cleanText,
      speechMetadata: {
        style: buildSpeechStyle(segment.speakerRole, segment.mood),
      },
    };

    const audioBlob = await generateShared(cacheKey, signal, () =>
      generateWithBackoff(model, textPart, signal)
    );
    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
    }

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

    return { blob: audioBlob, source: "gemini", voiceName, cachedEngine: "gemini" };
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof TtsSynthesisError && err.code === "ABORTED")
    ) {
      throw err;
    }

    // If Kokoro is already loaded in memory, use it seamlessly before browser speechSynthesis.
    if (isKokoroLoaded()) {
      try {
        const local = await synthesizeWithKokoroAndCache({
          bookId,
          pageId,
          segmentIndex,
          segment,
          cleanText,
          signal,
        });
        return { ...local, geminiError: classifyError(err, signal) };
      } catch {
        // Fall through to original Gemini error so browser speech fallback can engage
      }
    }

    // Typed, so the player can say why it fell back (App Check, quota, offline).
    throw classifyError(err, signal);
  }
}

const GEMINI_COOLDOWN_MS = 60_000;
let geminiFailures = 0;
let geminiCooldownUntil = 0;

/** Shared by Read Aloud and Voice Quest, so neither hammers a failing service. */
export function isGeminiTtsCoolingDown(): boolean {
  return Date.now() < geminiCooldownUntil;
}

export function recordGeminiTtsFailure(): void {
  geminiFailures += 1;
  if (geminiFailures >= 2) {
    geminiCooldownUntil = Date.now() + GEMINI_COOLDOWN_MS;
  }
}

export function recordGeminiTtsSuccess(): void {
  geminiFailures = 0;
  geminiCooldownUntil = 0;
}

export interface SynthesizeQuestReplyParams {
  text: string;
  speakerName: string;
  mood: SegmentMood;
  signal?: AbortSignal;
}

/**
 * Synthesizes an ephemeral Voice Quest reply with the preferred narration
 * engine, without writing clips into the persistent IndexedDB cache. Soft Local
 * that has not downloaded yet throws, so the browser voice can answer at once.
 */
export async function synthesizeQuestReplyAudio(
  params: SynthesizeQuestReplyParams
): Promise<{ blob: Blob; voiceName: string; source: VoiceEngine }> {
  const { text, speakerName, mood, signal } = params;
  const cleanText = text.trim();
  if (!cleanText) {
    throw new TtsSynthesisError("EMPTY_AUDIO", "Reply has no text to speak.", false);
  }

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

  const speakLocally = async () => {
    const localVoice = resolveKokoroVoice({
      speakerRole,
      speakerName: speakerName.trim() || "Story Guide",
    });
    const blob = await synthesizeKokoroAudio(
      cleanText,
      localVoice,
      undefined,
      () => !signal?.aborted
    );
    return { blob, voiceName: localVoice, source: "kokoro" as const };
  };

  if (getVoiceEnginePreference() === "kokoro") {
    if (!isKokoroLoaded()) {
      void preloadKokoro().catch(() => {});
      throw new TtsSynthesisError("UNAVAILABLE", "Soft Local is not ready yet.", false);
    }
    return speakLocally();
  }

  // Gemini can't be used right now: a warm Soft Local beats the browser voice.
  const offline = typeof navigator !== "undefined" && !navigator.onLine;
  if (offline || isGeminiTtsCoolingDown()) {
    if (isKokoroLoaded()) return speakLocally();
    throw offline
      ? new TtsSynthesisError("OFFLINE", "Device is offline.", false)
      : new TtsSynthesisError("UNAVAILABLE", "Gemini voice is cooling down.", false);
  }

  const voiceName = resolveVoiceName({
    speakerRole,
    speakerName: speakerName.trim() || "Story Guide",
  });

  try {
    await assertAppCheckReady(signal);

    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Voice Quest reply cancelled.", false);
    }

    const model = getTtsModel(voiceName);
    const textPart: TextPart = {
      type: "text",
      text: cleanText,
      speechMetadata: {
        style: buildSpeechStyle(speakerRole, mood),
      },
    };

    const audioBlob = await generateWithBackoff(model, textPart, signal);
    recordGeminiTtsSuccess();
    return { blob: audioBlob, voiceName, source: "gemini" };
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof TtsSynthesisError && err.code === "ABORTED")
    ) {
      throw err;
    }
    recordGeminiTtsFailure();
    if (isKokoroLoaded()) {
      try {
        return await speakLocally();
      } catch {
        // Fall through to the Gemini error so the browser voice can take over.
      }
    }
    throw classifyError(err, signal);
  }
}
