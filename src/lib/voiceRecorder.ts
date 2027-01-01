// src/lib/voiceRecorder.ts

export type VoiceRecorderErrorCode =
  | "too_short"
  | "permission_denied"
  | "no_device"
  | "unsupported"
  | "aborted"
  | "failed";

export class VoiceRecorderError extends Error {
  readonly code: VoiceRecorderErrorCode;

  constructor(code: VoiceRecorderErrorCode, message: string) {
    super(message);
    this.name = "VoiceRecorderError";
    this.code = code;
  }
}

export interface VoiceRecordingResult {
  blob: Blob;
  durationMs: number;
  mimeType: string;
}

export interface VoiceRecorderStartOptions {
  maxDurationMs?: number;
  onAutoStop?: () => void;
  /** The mic was lost mid-recording, with no stop() waiting to report it. */
  onError?: (error: VoiceRecorderError) => void;
}

export const DEFAULT_MAX_RECORDING_MS = 12_000;
const MIN_RECORDING_MS = 400;
const MIN_RECORDING_BYTES = 512;

const PREFERRED_AUDIO_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined"
  );
}

export function selectSupportedAudioMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  if (typeof MediaRecorder.isTypeSupported !== "function") return undefined;

  for (const mime of PREFERRED_AUDIO_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // Continue checking next candidate MIME type
    }
  }
  return undefined;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.onended = null;
    try {
      track.stop();
    } catch {
      // Track may already be stopped
    }
  }
}

function mapGetUserMediaError(err: unknown): VoiceRecorderError {
  if (err instanceof VoiceRecorderError) return err;
  if (err instanceof DOMException || err instanceof Error) {
    const name = err.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return new VoiceRecorderError(
        "permission_denied",
        "Microphone permission was denied. You can tap a question or type below."
      );
    }
    if (
      name === "NotFoundError" ||
      name === "DevicesNotFoundError" ||
      name === "NotReadableError"
    ) {
      return new VoiceRecorderError(
        "no_device",
        "No working microphone was found. You can tap a question or type below."
      );
    }
    if (name === "AbortError") {
      return new VoiceRecorderError("aborted", "Recording cancelled.");
    }
  }
  return new VoiceRecorderError(
    "failed",
    "Could not start microphone recording. Please try typing your question."
  );
}

export class VoiceRecorderController {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private selectedMimeType: string | undefined = undefined;
  private startedAt = 0;
  private autoStopTimer: number | null = null;
  private stopFallbackTimer: number | null = null;
  private sessionId = 0;
  private isRecording = false;
  private pendingStopReject: ((err: VoiceRecorderError) => void) | null = null;

  private clearTimers(): void {
    if (this.autoStopTimer !== null) {
      window.clearTimeout(this.autoStopTimer);
      this.autoStopTimer = null;
    }
    if (this.stopFallbackTimer !== null) {
      window.clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
  }

  private releaseResources(): void {
    this.clearTimers();
    const rec = this.recorder;
    this.recorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onerror = null;
      rec.onstop = null;
    }
    const currentStream = this.stream;
    this.stream = null;
    stopStreamTracks(currentStream);
    this.chunks = [];
    this.isRecording = false;
    this.selectedMimeType = undefined;
    this.startedAt = 0;
  }

  async start(options?: VoiceRecorderStartOptions): Promise<void> {
    if (!isVoiceRecordingSupported()) {
      throw new VoiceRecorderError(
        "unsupported",
        "Voice recording is not supported in this browser. You can tap a question or type below."
      );
    }

    if (this.isRecording || this.stream || this.recorder) {
      this.cancel();
    }

    const mySession = ++this.sessionId;
    const maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_RECORDING_MS;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      throw mapGetUserMediaError(err);
    }

    // If cancel() or another start() happened while awaiting permission, release mic immediately.
    if (mySession !== this.sessionId) {
      stopStreamTracks(stream);
      throw new VoiceRecorderError("aborted", "Recording cancelled.");
    }

    const preferredMime = selectSupportedAudioMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        stopStreamTracks(stream);
        throw new VoiceRecorderError(
          "failed",
          "Could not initialize audio recorder on this device."
        );
      }
    }

    this.stream = stream;
    this.recorder = recorder;
    this.chunks = [];
    this.selectedMimeType = preferredMime || recorder.mimeType || undefined;
    this.startedAt = Date.now();
    this.isRecording = true;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (mySession !== this.sessionId) return;
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    // An error, a recorder that stops by itself or a lost track all end the take.
    // stop() replaces these recorder handlers before it stops anything.
    const handleInterruption = () => {
      if (mySession !== this.sessionId || !this.isRecording) return;
      const error = new VoiceRecorderError(
        "failed",
        "The microphone was interrupted. Please try again."
      );
      const rejectStop = this.pendingStopReject;
      this.pendingStopReject = null;
      this.releaseResources();
      if (rejectStop) rejectStop(error);
      else options?.onError?.(error);
    };
    recorder.onerror = handleInterruption;
    recorder.onstop = handleInterruption;
    for (const track of stream.getTracks()) {
      track.onended = () => {
        // During stop(), let the recorder finish saving what it captured.
        if (!this.pendingStopReject) handleInterruption();
      };
    }

    try {
      recorder.start();
    } catch {
      this.releaseResources();
      throw new VoiceRecorderError(
        "failed",
        "Could not start recording. Please try again."
      );
    }

    if (mySession !== this.sessionId || !this.isRecording) {
      throw new VoiceRecorderError(
        "failed",
        "The microphone was interrupted. Please try again."
      );
    }

    this.autoStopTimer = window.setTimeout(() => {
      this.autoStopTimer = null;
      if (mySession !== this.sessionId || !this.isRecording) return;
      if (options?.onAutoStop) {
        options.onAutoStop();
      } else if (this.recorder && this.recorder.state !== "inactive") {
        this.recorder.onstop = null;
        try {
          this.recorder.stop();
        } catch {
          this.releaseResources();
        }
      }
    }, maxDurationMs);
  }

  stop(): Promise<VoiceRecordingResult> {
    if (!this.isRecording || !this.recorder) {
      return Promise.reject(
        new VoiceRecorderError("failed", "No active recording to stop.")
      );
    }

    const mySession = this.sessionId;
    const recorder = this.recorder;
    const startedAt = this.startedAt;
    const fallbackMime = this.selectedMimeType;

    this.clearTimers();

    return new Promise<VoiceRecordingResult>((resolve, reject) => {
      let settled = false;

      const finalize = () => {
        if (settled) return;
        settled = true;
        this.pendingStopReject = null;

        if (mySession !== this.sessionId) {
          this.releaseResources();
          reject(new VoiceRecorderError("aborted", "Recording cancelled."));
          return;
        }

        const durationMs = Math.max(0, Date.now() - startedAt);
        const collectedChunks = this.chunks;
        const mimeType =
          recorder.mimeType ||
          fallbackMime ||
          collectedChunks[0]?.type ||
          "audio/webm";
        const blob = new Blob(collectedChunks, { type: mimeType });

        // Always stop every MediaStreamTrack so the red mic dot turns off immediately.
        this.releaseResources();

        if (durationMs < MIN_RECORDING_MS || blob.size < MIN_RECORDING_BYTES) {
          reject(
            new VoiceRecorderError(
              "too_short",
              "That was a tiny tap! Hold on for a second and ask your question."
            )
          );
          return;
        }

        resolve({
          blob,
          durationMs,
          mimeType: blob.type || mimeType,
        });
      };

      this.pendingStopReject = (err: VoiceRecorderError) => {
        if (settled) return;
        settled = true;
        this.pendingStopReject = null;
        this.releaseResources();
        reject(err);
      };

      recorder.onstop = finalize;
      recorder.onerror = () => {
        if (settled) return;
        settled = true;
        this.pendingStopReject = null;
        this.releaseResources();
        reject(
          new VoiceRecorderError(
            "failed",
            "Recording failed while saving audio. Please try again."
          )
        );
      };

      if (recorder.state === "inactive") {
        finalize();
        return;
      }

      // Safety net in case a mobile browser stalls onstop
      this.stopFallbackTimer = window.setTimeout(() => {
        finalize();
      }, 2000);

      try {
        recorder.stop();
      } catch {
        if (!settled) {
          settled = true;
          this.pendingStopReject = null;
          this.releaseResources();
          reject(
            new VoiceRecorderError(
              "failed",
              "Could not stop the microphone cleanly."
            )
          );
        }
      }
    });
  }

  cancel(): void {
    this.sessionId += 1;
    const rejectStop = this.pendingStopReject;
    this.pendingStopReject = null;
    this.clearTimers();

    const rec = this.recorder;
    this.recorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onerror = null;
      rec.onstop = null;
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // Ignore stop errors during cancel
        }
      }
    }

    const currentStream = this.stream;
    this.stream = null;
    stopStreamTracks(currentStream);

    this.chunks = [];
    this.isRecording = false;
    this.selectedMimeType = undefined;
    this.startedAt = 0;

    if (rejectStop) {
      rejectStop(new VoiceRecorderError("aborted", "Recording cancelled."));
    }
  }
}

export function createVoiceRecorder(): VoiceRecorderController {
  return new VoiceRecorderController();
}
