// src/lib/ttsService.ts
import {
  getGenerativeModel,
  ResponseModality,
  type GenerativeModel,
  type TextPart,
} from "firebase/ai";
import { getCachedAudio, putCachedAudio } from "./db";
import { getDemoRecording } from "./demoNarration";
import { ai, AppCheckTokenError, assertAppCheckReady } from "./firebase";
import {
  isKokoroLoaded,
  KOKORO_MODEL_ID,
  preloadKokoro,
  resolveKokoroVoice,
  synthesizeKokoroAudio,
  voicesSuitingName,
  type KokoroProgressListener,
} from "./kokoroTts";
import type { PageAnalysisResult } from "./schemas";

export type StorySegment = PageAnalysisResult["segments"][number];
export type SegmentMood = StorySegment["mood"];
export type VoiceEngine = "gemini" | "kokoro";

export const TTS_MODEL: string =
  import.meta.env.VITE_GEMINI_TTS_MODEL || "gemini-3.8-flash-tts";
// Has the same voices and its own daily allowance.
const BACKUP_TTS_MODEL: string =
  import.meta.env.VITE_GEMINI_BACKUP_TTS_MODEL || "gemini-3.8-flash-lite-tts";
const TTS_MODELS = [...new Set([TTS_MODEL, BACKUP_TTS_MODEL])];

const VOICE_ENGINE_STORAGE_KEY = "storystage-voice-engine";
const NARRATOR_VOICE = "Aoede";
const CHARACTER_VOICES = {
  feminine: ["Leda", "Kore", "Zephyr"],
  masculine: ["Puck", "Fenrir"],
};
const TTS_CACHE_VERSION = "v3-storyteller";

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
  calm: "cozy and close, like sharing a secret under a blanket; relaxed but still full of interest",
  warm: "sunny and loving, with a big smile you can hear and a lilting, musical rise and fall",
  playful: "cheeky and giggly, bouncing along with a twinkle; stretch the fun words and enjoy the silly bits",
  excited: "bright, bouncy and wide-eyed with delight, bubbling over as if it is happening right now",
  suspenseful: "a big, whispery uh-oh; slow down, lean in, and leave a tiny pause before the surprise, thrilling but never scary",
  gentle: "tender and kind, like a cuddle; soft, with real feeling in every phrase",
};

/** Directs a performance: a grown-up acting a story out, not reading it aloud. */
function buildSpeechStyle(
  speakerRole: StorySegment["speakerRole"],
  speakerName: string,
  mood: StorySegment["mood"]
): string {
  const moodCue = MOOD_STYLE_MAP[mood];
  if (speakerRole === "narrator") {
    return `A playful parent telling a favourite story to a toddler on their lap, acting it out rather than reading it: lively, natural, varied in pace and pitch, flowing straight on from the line before. ${moodCue}`;
  }
  const name = speakerName.trim() || "a storybook character";
  return `The same parent doing the voice of ${name} for a delighted toddler: a distinct, lovable character voice that suits who ${name} is, in the middle of the scene. ${moodCue}`;
}

const modelCache = new Map<string, GenerativeModel>();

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
  | "DAILY_LIMIT"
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

interface LocalLineResult {
  blob: Blob;
  source: "kokoro" | "cache";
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
  const voices = voicesSuitingName(normalized, CHARACTER_VOICES);
  return voices[fnv1aHashUint(normalized) % voices.length];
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

interface TakeSpeaker {
  label: string;
  voiceName: string;
}

/** One speaker uses a plain voice; two share a single multi-speaker take. */
function getTtsModel(
  modelName: string,
  speakers: TakeSpeaker[]
): GenerativeModel {
  const cacheKey = JSON.stringify([modelName, speakers]);
  const existing = modelCache.get(cacheKey);
  if (existing) return existing;

  const toVoiceConfig = (voiceName: string) => ({
    prebuiltVoiceConfig: { voiceName },
  });
  const model = getGenerativeModel(ai, {
    model: modelName,
    generationConfig: {
      responseModalities: [ResponseModality.AUDIO],
      speechConfig:
        speakers.length === 1
          ? { voiceConfig: toVoiceConfig(speakers[0].voiceName) }
          : {
              multiSpeakerVoiceConfig: {
                speakerVoiceConfigs: speakers.map((speaker) => ({
                  speaker: speaker.label,
                  voiceConfig: toVoiceConfig(speaker.voiceName),
                })),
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
    // Trying again in a second cannot help once the day's requests are gone.
    if (/per\s?day/i.test(msg)) {
      return new TtsSynthesisError("DAILY_LIMIT", msg, false);
    }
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
  parts: TextPart[],
  signal: AbortSignal | undefined,
  maxRetries: number
): Promise<Blob> {
  let lastError: TtsSynthesisError | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new TtsSynthesisError("ABORTED", "Narration request cancelled.", false);
    }

    try {
      const result = await model.generateContent(
        parts,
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

const TRY_BACKUP_MODEL_CODES: ReadonlySet<TtsErrorCode> = new Set([
  "DAILY_LIMIT",
  "RATE_LIMITED",
  "UNAVAILABLE",
  "EMPTY_AUDIO",
]);

/** Performs with the best Gemini voice model that still has requests left. */
async function performWithGemini(
  speakers: TakeSpeaker[],
  parts: TextPart[],
  signal?: AbortSignal
): Promise<{ blob: Blob; modelName: string }> {
  const available = TTS_MODELS.filter((name) => !isDailyLimitReached(name));
  let firstError: TtsSynthesisError | null = null;

  for (const [index, modelName] of available.entries()) {
    const isLast = index === available.length - 1;
    try {
      const blob = await generateWithBackoff(
        getTtsModel(modelName, speakers),
        parts,
        signal,
        isLast ? 2 : 1
      );
      dailyLimitUntil.delete(modelName);
      return { blob, modelName };
    } catch (err) {
      const error = classifyError(err, signal);
      if (error.code === "DAILY_LIMIT") {
        dailyLimitUntil.set(modelName, Date.now() + GEMINI_DAILY_LIMIT_RECHECK_MS);
      }
      if (!TRY_BACKUP_MODEL_CODES.has(error.code)) throw error;
      firstError ??= error;
    }
  }

  throw (
    firstError ??
    new TtsSynthesisError("DAILY_LIMIT", "Daily Gemini voice limit reached.", false)
  );
}

async function synthesizeWithKokoroAndCache(params: {
  bookId: string;
  pageId: string;
  segmentIndex: number;
  segment: StorySegment;
  cleanText: string;
  signal?: AbortSignal;
  onLocalProgress?: KokoroProgressListener;
}): Promise<LocalLineResult> {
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
      return { blob: cachedBlob, source: "cache" };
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

  // Saved in the background: a slow or full disk must not delay the story.
  void putCachedAudio({
    cacheKey,
    bookId,
    pageId,
    audioBlob,
    mimeType: audioBlob.type || "audio/wav",
    createdAt: Date.now(),
  }).catch(() => {});

  return { blob: audioBlob, source: "kokoro" };
}

/** A stretch of a page performed in one go; segmentIndexes are in reading order. */
export interface PageClip {
  blob: Blob;
  segmentIndexes: number[];
}

export interface SynthesizePageResult {
  clips: PageClip[];
  source: "gemini" | "kokoro" | "cache";
  /** Set when Gemini failed and Soft Local covered for it. */
  geminiError?: TtsSynthesisError;
}

export interface SynthesizePageParams {
  bookId: string;
  pageId: string;
  segments: StorySegment[];
  signal?: AbortSignal;
  engine: VoiceEngine;
  /** When true, skips calling Gemini (still reads cache / loaded Soft Local). */
  cacheOnly?: boolean;
  onLocalProgress?: KokoroProgressListener;
}

const MAX_SPEAKERS_PER_TAKE = 2;

function speakerLabel(segment: StorySegment): string {
  if (segment.speakerRole === "narrator") return "Narrator";
  return segment.speakerName.trim() || "Character";
}

/** Splits a page into the fewest consecutive takes of at most two speakers. */
export function splitIntoTakes(segments: StorySegment[]): number[][] {
  const takes: number[][] = [];
  let speakers = new Set<string>();
  segments.forEach((segment, index) => {
    if (!segment.text.trim()) return;
    const label = speakerLabel(segment);
    const isFull = !speakers.has(label) && speakers.size >= MAX_SPEAKERS_PER_TAKE;
    if (takes.length === 0 || isFull) {
      takes.push([]);
      speakers = new Set();
    }
    speakers.add(label);
    takes[takes.length - 1].push(index);
  });
  return takes;
}

async function synthesizeTake(
  params: SynthesizePageParams,
  segmentIndexes: number[]
): Promise<{ clip: PageClip; cached: boolean }> {
  const { bookId, pageId, segments, signal, cacheOnly } = params;
  const lines = segmentIndexes.map((index) => segments[index]);

  const speakers: TakeSpeaker[] = [];
  for (const line of lines) {
    const label = speakerLabel(line);
    if (!speakers.some((speaker) => speaker.label === label)) {
      speakers.push({ label, voiceName: resolveVoiceName(line) });
    }
  }
  // The book's words stay verbatim; direction lives only in speechMetadata.
  const parts: TextPart[] = lines.map((line) => ({
    type: "text",
    text: line.text.trim(),
    speechMetadata: {
      ...(speakers.length > 1 ? { speaker: speakerLabel(line) } : {}),
      style: buildSpeechStyle(line.speakerRole, line.speakerName, line.mood),
    },
  }));

  const cacheKeyFor = (modelName: string) => {
    const contentHash = fnv1aHashHex(
      JSON.stringify([TTS_CACHE_VERSION, modelName, speakers, parts])
    );
    return `${bookId}:${pageId}:take-${segmentIndexes[0]}:gemini:${contentHash}`;
  };
  // Saved in the background: a slow or full disk must not delay the story.
  const save = (cacheKey: string, blob: Blob) => {
    void putCachedAudio({
      cacheKey,
      bookId,
      pageId,
      audioBlob: blob,
      mimeType: blob.type || "audio/wav",
      createdAt: Date.now(),
    }).catch(() => {});
  };

  for (const modelName of TTS_MODELS) {
    const cacheKey = cacheKeyFor(modelName);
    const cachedBlob = await getCachedAudio(cacheKey).catch(() => null);
    if (cachedBlob && cachedBlob.size > 0) {
      return { clip: { blob: cachedBlob, segmentIndexes }, cached: true };
    }
    const recording = await getDemoRecording(cacheKey, signal).catch(() => null);
    if (recording) {
      save(cacheKey, recording);
      return { clip: { blob: recording, segmentIndexes }, cached: true };
    }
  }

  if (cacheOnly) {
    throw new TtsSynthesisError("UNAVAILABLE", "Page is not cached.", false);
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new TtsSynthesisError("OFFLINE", "Device is offline.", false);
  }

  await assertAppCheckReady(signal);
  const { blob, modelName } = await performWithGemini(speakers, parts, signal);
  save(cacheKeyFor(modelName), blob);

  return { clip: { blob, segmentIndexes }, cached: false };
}

async function synthesizePageLocally(
  params: SynthesizePageParams
): Promise<SynthesizePageResult> {
  const clips: PageClip[] = [];
  let allCached = true;
  for (const [index, segment] of params.segments.entries()) {
    const cleanText = segment.text.trim();
    if (!cleanText) continue;
    const result = await synthesizeWithKokoroAndCache({
      bookId: params.bookId,
      pageId: params.pageId,
      segmentIndex: index,
      segment,
      cleanText,
      signal: params.signal,
      onLocalProgress: params.onLocalProgress,
    });
    if (result.source !== "cache") allCached = false;
    clips.push({ blob: result.blob, segmentIndexes: [index] });
  }
  return { clips, source: allCached ? "cache" : "kokoro" };
}

/**
 * Makes the audio for a whole page. Gemini performs it in as few takes as it
 * can, so lines flow into each other; Soft Local speaks it line by line.
 */
export async function synthesizePageAudio(
  params: SynthesizePageParams
): Promise<SynthesizePageResult> {
  const { signal, segments, engine } = params;
  const takes = splitIntoTakes(segments);
  if (takes.length === 0) {
    throw new TtsSynthesisError("EMPTY_AUDIO", "Page has no text to speak.", false);
  }
  if (engine === "kokoro") return synthesizePageLocally(params);

  try {
    const results = await Promise.all(
      takes.map((take) => synthesizeTake(params, take))
    );
    return {
      clips: results.map((result) => result.clip),
      source: results.every((result) => result.cached) ? "cache" : "gemini",
    };
  } catch (err) {
    const geminiError = classifyError(err, signal);
    if (geminiError.code === "ABORTED" || !isKokoroLoaded()) throw geminiError;
    try {
      const local = await synthesizePageLocally(params);
      return params.cacheOnly ? local : { ...local, geminiError };
    } catch {
      throw geminiError;
    }
  }
}

const GEMINI_COOLDOWN_MS = 60_000;
let geminiFailures = 0;
let geminiCooldownUntil = 0;
// The limit lifts at an hour we can't rely on, so look again now and then.
const GEMINI_DAILY_LIMIT_RECHECK_MS = 30 * 60_000;
const dailyLimitUntil = new Map<string, number>();

function isDailyLimitReached(modelName: string): boolean {
  return Date.now() < (dailyLimitUntil.get(modelName) ?? 0);
}

/** True once every Gemini voice model has used up its requests for the day. */
export function isGeminiDailyLimitReached(): boolean {
  return TTS_MODELS.every(isDailyLimitReached);
}

/** Shared by Read Aloud and Voice Quest, so neither hammers a failing service. */
export function isGeminiTtsCoolingDown(): boolean {
  return Date.now() < geminiCooldownUntil || isGeminiDailyLimitReached();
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

    const textPart: TextPart = {
      type: "text",
      text: cleanText,
      speechMetadata: {
        style: buildSpeechStyle(speakerRole, speakerName, mood),
      },
    };

    const { blob: audioBlob } = await performWithGemini(
      [{ label: "Speaker", voiceName }],
      [textPart],
      signal
    );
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
