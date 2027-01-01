// src/lib/kokoroTts.ts
import type { GenerateOptions } from "kokoro-js";
import type { KokoroWorkerRequest, KokoroWorkerResponse } from "./kokoroWorker";

export type KokoroVoiceId = NonNullable<GenerateOptions["voice"]>;
export type KokoroProgressListener = (percent: number) => void;

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_NARRATOR_VOICE: KokoroVoiceId = "af_heart";
const KOKORO_CHARACTER_VOICES: {
  feminine: readonly KokoroVoiceId[];
  masculine: readonly KokoroVoiceId[];
} = {
  feminine: ["af_bella", "bf_emma", "af_sarah"],
  masculine: ["am_michael"],
};

const ALLOWED_VOICES = new Set<KokoroVoiceId>([
  KOKORO_NARRATOR_VOICE,
  ...KOKORO_CHARACTER_VOICES.feminine,
  ...KOKORO_CHARACTER_VOICES.masculine,
]);

const DEFAULT_STORY_SPEED = 1;
// A worker killed for using too much memory may never answer.
const GENERATE_TIMEOUT_MS = 120_000;

interface PendingJob {
  resolve: (blob: Blob) => void;
  reject: (err: Error) => void;
  timer: number;
}

let worker: Worker | null = null;
let modelReady = false;
let loadPromise: Promise<void> | null = null;
let rejectLoad: ((err: Error) => void) | null = null;
let nextJobId = 0;
const pendingJobs = new Map<number, PendingJob>();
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

/** Keeps only voices that suit a title in the name, such as Mrs. or Grandpa. */
export function voicesSuitingName<T>(
  name: string,
  voices: { feminine: readonly T[]; masculine: readonly T[] }
): readonly T[] {
  if (/\b(mrs|ms|miss|mother|mama|mum|mummy|mom|mommy|grandma|granny|aunt|auntie|queen|princess|sister|girl|hen)\b/i.test(name)) {
    return voices.feminine;
  }
  if (/\b(mr|father|papa|dad|daddy|grandpa|uncle|king|prince|brother|boy)\b/i.test(name)) {
    return voices.masculine;
  }
  return [...voices.feminine, ...voices.masculine];
}

export function resolveKokoroVoice(segment: {
  speakerRole: "narrator" | "character";
  speakerName: string;
}): KokoroVoiceId {
  if (segment.speakerRole === "narrator") return KOKORO_NARRATOR_VOICE;
  const normalized = segment.speakerName.trim().toLowerCase() || "character";
  const voices = voicesSuitingName(normalized, KOKORO_CHARACTER_VOICES);
  return voices[fnv1aHashUint(normalized) % voices.length];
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

function send(target: Worker, message: KokoroWorkerRequest): void {
  target.postMessage(message);
}

function takeJob(id: number): PendingJob | undefined {
  const job = pendingJobs.get(id);
  if (job) {
    window.clearTimeout(job.timer);
    pendingJobs.delete(id);
  }
  return job;
}

/** Drops a broken worker, failing whatever waited on it; the next call retries. */
function discardWorker(reason: Error): void {
  worker?.terminate();
  worker = null;
  modelReady = false;
  rejectLoad?.(reason);
  rejectLoad = null;
  for (const id of [...pendingJobs.keys()]) {
    takeJob(id)?.reject(reason);
  }
}

export function isKokoroLoaded(): boolean {
  return modelReady;
}

function startWorker(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const next = new Worker(new URL("./kokoroWorker.ts", import.meta.url), {
      type: "module",
    });
    worker = next;
    rejectLoad = reject;

    next.onmessage = (event: MessageEvent<KokoroWorkerResponse>) => {
      const message = event.data;
      switch (message.type) {
        case "progress":
          emitProgress(message.percent);
          break;
        case "ready":
          modelReady = true;
          rejectLoad = null;
          emitProgress(100);
          resolve();
          break;
        case "load-error":
          discardWorker(new Error(message.message));
          break;
        case "result":
          takeJob(message.id)?.resolve(message.blob);
          break;
        case "error":
          takeJob(message.id)?.reject(new Error(message.message));
          break;
      }
    };
    next.onerror = () => discardWorker(new Error("The local voice stopped working."));

    send(next, { type: "load", modelId: KOKORO_MODEL_ID });
  });
}

async function loadKokoro(onProgress?: KokoroProgressListener): Promise<void> {
  if (modelReady) {
    onProgress?.(100);
    return;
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

    loadPromise = startWorker()
      .catch((err) => {
        // The download is over: let every listener take its progress bar down,
        // including one whose sentence has already been abandoned.
        emitProgress(100);
        maxReportedPercent = 0;
        throw err;
      })
      .finally(() => {
        loadPromise = null;
        progressListeners.clear();
      });
  }

  try {
    await loadPromise;
  } finally {
    if (onProgress) {
      progressListeners.delete(onProgress);
    }
  }
}

function generateInWorker(text: string, voice: KokoroVoiceId): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    const target = worker;
    if (!target || !modelReady) {
      reject(new Error("Kokoro is not loaded."));
      return;
    }
    const id = ++nextJobId;
    const timer = window.setTimeout(() => {
      discardWorker(new Error("The local voice took too long."));
    }, GENERATE_TIMEOUT_MS);
    pendingJobs.set(id, { resolve, reject, timer });
    send(target, { type: "generate", id, text, voice, speed: DEFAULT_STORY_SPEED });
  });
}

export async function preloadKokoro(
  onProgress?: KokoroProgressListener
): Promise<void> {
  await loadKokoro(onProgress);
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

  await loadKokoro(onProgress);
  const selectedVoice = normalizeVoiceId(voice);

  const runTask = async (): Promise<Blob> => {
    // The page may have been turned while this job waited its turn.
    if (isStillWanted && !isStillWanted()) {
      throw new DOMException("Speech is no longer needed.", "AbortError");
    }
    // The worker may have been discarded since this job was queued.
    await loadKokoro();
    return generateInWorker(cleanText, selectedVoice);
  };

  const resultPromise = synthesisQueue.then(runTask, runTask);
  synthesisQueue = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}
