// src/lib/kokoroWorker.ts
// Runs Kokoro off the main thread, where generating a sentence in WASM would
// otherwise freeze taps and animations. Only kokoroTts.ts talks to it.
import { KokoroTTS, type GenerateOptions } from "kokoro-js";

export type KokoroWorkerRequest =
  | { type: "load"; modelId: string }
  | {
      type: "generate";
      id: number;
      text: string;
      voice: NonNullable<GenerateOptions["voice"]>;
      speed: number;
    };

export type KokoroWorkerResponse =
  | { type: "progress"; percent: number }
  | { type: "ready" }
  | { type: "load-error"; message: string }
  | { type: "result"; id: number; blob: Blob }
  | { type: "error"; id: number; message: string };

interface RawProgressEvent {
  file?: string;
  loaded?: number;
  total?: number;
}

// The project compiles against the DOM lib, so borrow the matching shape.
const scope = self as unknown as Worker;

let tts: KokoroTTS | null = null;

function post(message: KokoroWorkerResponse): void {
  scope.postMessage(message);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function reportProgress(event: RawProgressEvent): void {
  // The small config files each finish at once; only the model weights are
  // large enough for their progress to mean anything.
  if (!event.file?.endsWith(".onnx")) return;
  const { loaded, total } = event;
  if (typeof loaded !== "number" || typeof total !== "number" || total <= 0) {
    return;
  }
  // 100% is reserved for a model that is ready to speak.
  post({ type: "progress", percent: Math.min(99, (loaded / total) * 100) });
}

scope.onmessage = async (event: MessageEvent<KokoroWorkerRequest>) => {
  const request = event.data;

  if (request.type === "load") {
    try {
      // WASM only: kokoro-js advises fp32 (a far larger download) on WebGPU,
      // and q8 there can load cleanly yet produce broken audio.
      tts = await KokoroTTS.from_pretrained(request.modelId, {
        device: "wasm",
        dtype: "q8",
        progress_callback: (info) => reportProgress(info as RawProgressEvent),
      });
      post({ type: "ready" });
    } catch (err) {
      post({ type: "load-error", message: describe(err) });
    }
    return;
  }

  try {
    if (!tts) throw new Error("Kokoro is not loaded.");
    const audio = await tts.generate(request.text, {
      voice: request.voice,
      speed: request.speed,
    });
    const blob = audio.toBlob();
    post({
      type: "result",
      id: request.id,
      blob: blob.type === "audio/wav" ? blob : new Blob([blob], { type: "audio/wav" }),
    });
  } catch (err) {
    post({ type: "error", id: request.id, message: describe(err) });
  }
};
