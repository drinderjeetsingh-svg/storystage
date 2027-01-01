// src/lib/kokoroTts.ts
import type { GenerateOptions, KokoroTTS } from "kokoro-js";

export type KokoroVoiceId = NonNullable<GenerateOptions["voice"]>;
export type KokoroProgressListener = (percent: number) => void;

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_NARRATOR_VOICE: KokoroVoiceId = "af_heart";
export const KOKORO_CHARACTER_VOICES: readonly KokoroVoiceId[] = [
  "af_bella",
  "bf_emma",
  "am_michael",
  "af_sarah",
];

const ALLOWED_VOICES = new Set<KokoroVoiceId>([
  KOKORO_NARRATOR_VOICE,
  ...KOKORO_CHARACTER_VOICES,
]);

const DEFAULT_STORY_SPEED = 0.94;

interface RawProgressEvent {
  status?: string;
  file?: string;
  progress?: number;
  loaded?: number;
  total?: number;
}

let loadedInstance: KokoroTTS | null = null;
let loadPromise: Promise<KokoroTTS> | null = null;
let synthesisQueue: Promise<void> = Promise.resolve();
let maxReportedPercent = 0;
const progressListeners = new Set<KokoroProgressListener>();

function fnv1aHashUint(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveKokoroVoice(segment: {
  speakerRole: "narrator" | "character";
  speakerName: string;
}): KokoroVoiceId {
  if (segment.speakerRole === "narrator") return KOKORO_NARRATOR_VOICE;
  const normalized = segment.speakerName.trim().toLowerCase() || "character";
  const idx = fnv1aHashUint(normalized) % KOKORO_CHARACTER_VOICES.length;
  return KOKORO_CHARACTER_VOICES[idx];
}

function normalizeVoiceId(voice?: string): KokoroVoiceId {
  if (!voice) return KOKORO_NARRATOR_VOICE;
  if (ALLOWED_VOICES.has(voice as KokoroVoiceId)) {
    return voice as KokoroVoiceId;
  }
  return KOKORO_NARRATOR_VOICE;
}

function emitProgress(percent: number): void {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  if (clamped < maxReportedPercent && clamped < 100) return;
  maxReportedPercent = clamped;
  for (const listener of [...progressListeners]) {
    try {
      listener(clamped);
    } catch {
      // Keep notifying other listeners
    }
  }
}

function handleTransformersProgress(event: RawProgressEvent): void {
  // The small config files each finish at once; only the model weights are
  // large enough for their progress to mean anything.
  if (!event.file?.endsWith(".onnx")) return;
  const { loaded, total } = event;
  if (typeof loaded !== "number" || typeof total !== "number" || total <= 0) {
    return;
  }
  // 100% is reserved for a model that is ready to speak.
  emitProgress(Math.min(99, (loaded / total) * 100));
}

function encodeFloat32PcmAsWav(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, pcm, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export function isKokoroLoaded(): boolean {
  return loadedInstance !== null;
}

async function getOrLoadKokoro(
  onProgress?: KokoroProgressListener
): Promise<KokoroTTS> {
  if (loadedInstance) {
    onProgress?.(100);
    return loadedInstance;
  }

  if (onProgress) {
    progressListeners.add(onProgress);
    if (maxReportedPercent > 0) {
      onProgress(maxReportedPercent);
    }
  }

  if (!loadPromise) {
    maxReportedPercent = 0;
    emitProgress(1);

    loadPromise = (async () => {
      const { KokoroTTS: KokoroTtsClass } = await import("kokoro-js");

      // WASM only: kokoro-js advises fp32 (a far larger download) on WebGPU,
      // and q8 there can load cleanly yet produce broken audio.
      const instance = await KokoroTtsClass.from_pretrained(KOKORO_MODEL_ID, {
        device: "wasm",
        dtype: "q8",
        progress_callback: (info) => {
          handleTransformersProgress(info as RawProgressEvent);
        },
      });

      loadedInstance = instance;
      emitProgress(100);
      return instance;
    })()
      .catch((err) => {
        loadedInstance = null;
        maxReportedPercent = 0;
        throw err;
      })
      .finally(() => {
        loadPromise = null;
        progressListeners.clear();
      });
  }

  try {
    return await loadPromise;
  } finally {
    if (onProgress) {
      progressListeners.delete(onProgress);
    }
  }
}

export async function preloadKokoro(
  onProgress?: KokoroProgressListener
): Promise<void> {
  await getOrLoadKokoro(onProgress);
}

/**
 * Generates a local `audio/wav` Blob using Kokoro-82M (`af_heart` by default).
 * Calls are serialized to avoid exhausting WASM memory during prefetch.
 */
export async function synthesizeKokoroAudio(
  text: string,
  voice?: string,
  onProgress?: KokoroProgressListener,
  isStillWanted?: () => boolean
): Promise<Blob> {
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error("Cannot synthesize empty text with Kokoro.");
  }

  const tts = await getOrLoadKokoro(onProgress);
  const selectedVoice = normalizeVoiceId(voice);

  const runTask = async (): Promise<Blob> => {
    // The page may have been turned while this job waited its turn.
    if (isStillWanted && !isStillWanted()) {
      throw new DOMException("Speech is no longer needed.", "AbortError");
    }
    const rawAudio = await tts.generate(cleanText, {
      voice: selectedVoice,
      speed: DEFAULT_STORY_SPEED,
    });

    if (typeof rawAudio.toBlob === "function") {
      const blob = rawAudio.toBlob();
      return blob.type === "audio/wav"
        ? blob
        : new Blob([blob], { type: "audio/wav" });
    }

    return encodeFloat32PcmAsWav(rawAudio.audio, rawAudio.sampling_rate);
  };

  const resultPromise = synthesisQueue.then(runTask, runTask);
  synthesisQueue = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}
