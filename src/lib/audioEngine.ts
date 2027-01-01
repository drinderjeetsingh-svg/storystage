// src/lib/audioEngine.ts
import { getSfxPath, type SfxTag } from "./sfx";

export type SoundKey = SfxTag | "page_flip";

type WindowWithWebkitAudio = Window & {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
};

const MUTE_STORAGE_KEY = "storystage:sfx-muted";
const DEFAULT_VOLUME = 0.72;

let audioCtx: AudioContext | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlockedOnce = false;
let mutedState: boolean | null = null;
const muteListeners = new Set<(muted: boolean) => void>();

const bufferCache = new Map<string, AudioBuffer>();
const missingUrls = new Set<string>();
const inFlightFetches = new Map<string, Promise<AudioBuffer | null>>();

function getSoundUrl(key: SoundKey): string | null {
  if (key === "page_flip") return "/sfx/page_flip.mp3";
  return getSfxPath(key);
}

function readPersistedMute(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(MUTE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function isMuted(): boolean {
  if (mutedState === null) {
    mutedState = readPersistedMute();
  }
  return mutedState;
}

export function setMuted(muted: boolean): void {
  mutedState = muted;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(MUTE_STORAGE_KEY, String(muted));
    } catch {
      // Ignore storage quota or sandbox errors
    }
  }
  for (const listener of [...muteListeners]) {
    try {
      listener(muted);
    } catch {
      // Keep notifying remaining listeners
    }
  }
}

export function subscribeMuteChange(
  listener: (muted: boolean) => void
): () => void {
  muteListeners.add(listener);
  return () => {
    muteListeners.delete(listener);
  };
}

function getOrCreateContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (audioCtx && audioCtx.state !== "closed") return audioCtx;

  const win = window as WindowWithWebkitAudio;
  const AudioCtxCtor = win.AudioContext ?? win.webkitAudioContext;
  if (!AudioCtxCtor) return null;

  try {
    audioCtx = new AudioCtxCtor();
    noiseBuffer = null;
    unlockedOnce = false;
    return audioCtx;
  } catch {
    return null;
  }
}

const RESUME_TIMEOUT_MS = 1000;

/**
 * Resumes a context that is not running, including iOS Safari's "interrupted"
 * state after a call or app switch. Bounded, because resume() can stay pending
 * outside a user gesture. Returns whether the context is running.
 */
export async function resumeAudioContext(ctx: AudioContext): Promise<boolean> {
  const isRunning = () => (ctx.state as string) === "running";
  if (isRunning() || ctx.state === "closed") return isRunning();

  let timer: number | undefined;
  try {
    await Promise.race([
      ctx.resume(),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, RESUME_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Some browsers reject resume if outside a trusted gesture.
  } finally {
    window.clearTimeout(timer);
  }
  return isRunning();
}

/** Generous upper bound for a speechSynthesis utterance that never ends. */
export function getSpeechTimeoutMs(text: string, rate: number): number {
  return 5000 + (text.length * 130) / Math.max(0.5, rate);
}

/**
 * Unlocks Web Audio on iOS Safari / mobile browsers.
 * Safe to call repeatedly inside click/pointer handlers.
 */
export async function unlockAudio(): Promise<void> {
  const ctx = getOrCreateContext();
  if (!ctx) return;

  await resumeAudioContext(ctx);

  if (!unlockedOnce && ctx.state === "running") {
    unlockedOnce = true;
    try {
      // Silent 1-sample buffer nudges older WebKit/iOS Safari audio graphs awake.
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.onended = () => {
        src.disconnect();
      };
      src.start(0);
    } catch {
      // Non-fatal
    }
  }
}

let speechPrimed = false;

/**
 * iOS Safari only lets speechSynthesis start from a tap until it has spoken
 * once. The backup voice is needed after a failed request, long after the tap,
 * so call this from tap handlers to speak a silent utterance first.
 */
export function primeSpeechSynthesis(): void {
  if (speechPrimed || typeof window === "undefined") return;
  if (!("speechSynthesis" in window)) return;
  try {
    const synth = window.speechSynthesis;
    if (!synth.speaking && !synth.pending) {
      const silent = new SpeechSynthesisUtterance(" ");
      silent.volume = 0;
      synth.speak(silent);
    }
    speechPrimed = true;
  } catch {
    // Try again on the next tap
  }
}

/**
 * Returns the shared unlocked AudioContext so narration and SFX stay on the
 * same iOS Safari audio graph. Returns null only if Web Audio is unavailable.
 */
export async function getUnlockedAudioContext(): Promise<AudioContext | null> {
  const ctx = getOrCreateContext();
  if (!ctx) return null;
  await unlockAudio();
  return getOrCreateContext();
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) {
    return noiseBuffer;
  }
  const length = Math.floor(ctx.sampleRate * 1.5);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBuffer = buffer;
  return buffer;
}

function disconnectAll(nodes: AudioNode[]): void {
  for (const node of nodes) {
    try {
      node.disconnect();
    } catch {
      // Already disconnected
    }
  }
}

async function fetchAndDecodeBuffer(
  ctx: AudioContext,
  url: string
): Promise<AudioBuffer | null> {
  const cached = bufferCache.get(url);
  if (cached) return cached;
  if (missingUrls.has(url)) return null;

  const existing = inFlightFetches.get(url);
  if (existing) return existing;

  const task = (async (): Promise<AudioBuffer | null> => {
    // A dropped connection or server error is worth retrying on the next tap.
    let received = false;
    try {
      const res = await fetch(url);
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      // Guard against Firebase Hosting SPA rewrite returning index.html with HTTP 200.
      if (!res.ok || contentType.includes("text/html")) {
        if (res.status < 500) missingUrls.add(url);
        return null;
      }

      const raw = await res.arrayBuffer();
      received = true;
      const decoded = await ctx.decodeAudioData(raw);
      bufferCache.set(url, decoded);
      return decoded;
    } catch {
      if (received) missingUrls.add(url);
      return null;
    } finally {
      inFlightFetches.delete(url);
    }
  })();

  inFlightFetches.set(url, task);
  return task;
}

function playDecodedBuffer(
  ctx: AudioContext,
  buffer: AudioBuffer,
  volume: number
): void {
  const src = ctx.createBufferSource();
  const gain = ctx.createGain();
  src.buffer = buffer;
  gain.gain.value = volume;
  src.connect(gain);
  gain.connect(ctx.destination);
  src.onended = () => disconnectAll([src, gain]);
  src.start(0);
}

// ---------- Procedural Web Audio Fallbacks (kid-friendly, gentle) ----------

function scheduleTone(
  ctx: AudioContext,
  opts: {
    type?: OscillatorType;
    startFreq: number;
    endFreq?: number;
    startTime: number;
    duration: number;
    gain: number;
    attack?: number;
    filterFreq?: number;
    filterQ?: number;
    vibratoHz?: number;
    vibratoDepth?: number;
  }
): void {
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  const nodes: AudioNode[] = [osc, amp];

  osc.type = opts.type ?? "sine";
  osc.frequency.setValueAtTime(Math.max(20, opts.startFreq), opts.startTime);
  if (opts.endFreq !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(
      Math.max(20, opts.endFreq),
      opts.startTime + opts.duration
    );
  }

  let tail: AudioNode = osc;
  if (opts.filterFreq !== undefined) {
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(opts.filterFreq, opts.startTime);
    filter.Q.value = opts.filterQ ?? 1.2;
    tail.connect(filter);
    tail = filter;
    nodes.push(filter);
  }

  if (opts.vibratoHz && opts.vibratoDepth) {
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = opts.vibratoHz;
    lfoGain.gain.value = opts.vibratoDepth;
    lfo.connect(lfoGain);
    lfoGain.connect(osc.frequency);
    lfo.start(opts.startTime);
    lfo.stop(opts.startTime + opts.duration + 0.03);
    nodes.push(lfo, lfoGain);
  }

  const attack = Math.min(opts.attack ?? 0.015, opts.duration * 0.45);
  amp.gain.setValueAtTime(0.0001, opts.startTime);
  amp.gain.linearRampToValueAtTime(Math.max(0.0002, opts.gain), opts.startTime + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, opts.startTime + opts.duration);

  tail.connect(amp);
  amp.connect(ctx.destination);

  osc.onended = () => disconnectAll(nodes);
  osc.start(opts.startTime);
  osc.stop(opts.startTime + opts.duration + 0.03);
}

function scheduleNoise(
  ctx: AudioContext,
  opts: {
    startTime: number;
    duration: number;
    gain: number;
    filterType: BiquadFilterType;
    startFreq: number;
    endFreq?: number;
    q?: number;
    attack?: number;
  }
): void {
  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);
  src.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = opts.filterType;
  filter.frequency.setValueAtTime(Math.max(40, opts.startFreq), opts.startTime);
  if (opts.endFreq !== undefined) {
    filter.frequency.exponentialRampToValueAtTime(
      Math.max(40, opts.endFreq),
      opts.startTime + opts.duration
    );
  }
  filter.Q.value = opts.q ?? 1.2;

  const amp = ctx.createGain();
  const attack = Math.min(opts.attack ?? 0.02, opts.duration * 0.45);
  amp.gain.setValueAtTime(0.0001, opts.startTime);
  amp.gain.linearRampToValueAtTime(Math.max(0.0002, opts.gain), opts.startTime + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, opts.startTime + opts.duration);

  src.connect(filter);
  filter.connect(amp);
  amp.connect(ctx.destination);

  src.onended = () => disconnectAll([src, filter, amp]);
  src.start(opts.startTime, Math.random() * 0.6);
  src.stop(opts.startTime + opts.duration + 0.03);
}

function playProceduralFallback(
  ctx: AudioContext,
  tag: Exclude<SoundKey, "none">,
  volume: number
): void {
  const t = ctx.currentTime + 0.005;
  const v = Math.max(0.05, Math.min(1, volume));

  switch (tag) {
    case "page_flip": {
      // Soft band-pass paper rustle (~160 ms)
      scheduleNoise(ctx, {
        startTime: t,
        duration: 0.16,
        gain: 0.2 * v,
        filterType: "bandpass",
        startFreq: 1400,
        endFreq: 2600,
        q: 1.4,
        attack: 0.022,
      });
      scheduleNoise(ctx, {
        startTime: t + 0.035,
        duration: 0.11,
        gain: 0.1 * v,
        filterType: "highpass",
        startFreq: 2800,
        endFreq: 1800,
        q: 0.7,
        attack: 0.018,
      });
      break;
    }

    case "water_splash": {
      scheduleNoise(ctx, {
        startTime: t,
        duration: 0.34,
        gain: 0.18 * v,
        filterType: "bandpass",
        startFreq: 1900,
        endFreq: 650,
        q: 1.3,
        attack: 0.018,
      });
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 380,
        endFreq: 760,
        startTime: t + 0.04,
        duration: 0.11,
        gain: 0.11 * v,
      });
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 520,
        endFreq: 980,
        startTime: t + 0.13,
        duration: 0.09,
        gain: 0.08 * v,
      });
      break;
    }

    case "rain_soft": {
      scheduleNoise(ctx, {
        startTime: t,
        duration: 0.75,
        gain: 0.11 * v,
        filterType: "bandpass",
        startFreq: 1800,
        endFreq: 1200,
        q: 0.8,
        attack: 0.14,
      });
      for (const offset of [0.1, 0.28, 0.48]) {
        scheduleTone(ctx, {
          type: "sine",
          startFreq: 1350 + Math.random() * 250,
          endFreq: 860,
          startTime: t + offset,
          duration: 0.07,
          gain: 0.03 * v,
        });
      }
      break;
    }

    case "wind_breeze": {
      scheduleNoise(ctx, {
        startTime: t,
        duration: 0.88,
        gain: 0.13 * v,
        filterType: "bandpass",
        startFreq: 360,
        endFreq: 920,
        q: 2.2,
        attack: 0.26,
      });
      scheduleNoise(ctx, {
        startTime: t + 0.22,
        duration: 0.65,
        gain: 0.09 * v,
        filterType: "bandpass",
        startFreq: 780,
        endFreq: 320,
        q: 1.8,
        attack: 0.18,
      });
      break;
    }

    case "thunder_distant": {
      scheduleNoise(ctx, {
        startTime: t,
        duration: 1.05,
        gain: 0.2 * v,
        filterType: "lowpass",
        startFreq: 210,
        endFreq: 78,
        q: 0.9,
        attack: 0.12,
      });
      scheduleTone(ctx, {
        type: "triangle",
        startFreq: 68,
        endFreq: 42,
        startTime: t,
        duration: 0.85,
        gain: 0.08 * v,
        attack: 0.1,
        filterFreq: 150,
      });
      break;
    }

    case "bird_chirp": {
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 1750,
        endFreq: 2550,
        startTime: t,
        duration: 0.11,
        gain: 0.13 * v,
      });
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 2050,
        endFreq: 2920,
        startTime: t + 0.14,
        duration: 0.13,
        gain: 0.12 * v,
      });
      break;
    }

    case "duck_quack": {
      for (const offset of [0, 0.22]) {
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const amp = ctx.createGain();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(520, t + offset);
        osc.frequency.exponentialRampToValueAtTime(340, t + offset + 0.14);

        filter.type = "bandpass";
        filter.frequency.setValueAtTime(1150, t + offset);
        filter.frequency.exponentialRampToValueAtTime(760, t + offset + 0.14);
        filter.Q.value = 3.2;

        amp.gain.setValueAtTime(0.0001, t + offset);
        amp.gain.linearRampToValueAtTime(0.18 * v, t + offset + 0.018);
        amp.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.15);

        osc.connect(filter);
        filter.connect(amp);
        amp.connect(ctx.destination);
        osc.onended = () => disconnectAll([osc, filter, amp]);
        osc.start(t + offset);
        osc.stop(t + offset + 0.17);
      }
      break;
    }

    case "frog_croak": {
      for (const offset of [0, 0.25]) {
        scheduleTone(ctx, {
          type: "triangle",
          startFreq: 165,
          endFreq: 120,
          startTime: t + offset,
          duration: 0.17,
          gain: 0.2 * v,
          filterFreq: 520,
          vibratoHz: 28,
          vibratoDepth: 18,
        });
      }
      break;
    }

    case "owl_hoot": {
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 392,
        endFreq: 370,
        startTime: t,
        duration: 0.24,
        gain: 0.16 * v,
        attack: 0.055,
      });
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 370,
        endFreq: 330,
        startTime: t + 0.31,
        duration: 0.34,
        gain: 0.15 * v,
        attack: 0.06,
      });
      break;
    }

    case "cat_meow": {
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const amp = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(480, t);
      osc.frequency.exponentialRampToValueAtTime(790, t + 0.14);
      osc.frequency.exponentialRampToValueAtTime(450, t + 0.42);

      filter.type = "lowpass";
      filter.frequency.setValueAtTime(1600, t);
      filter.frequency.exponentialRampToValueAtTime(900, t + 0.42);

      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.linearRampToValueAtTime(0.16 * v, t + 0.05);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + 0.44);

      osc.connect(filter);
      filter.connect(amp);
      amp.connect(ctx.destination);
      osc.onended = () => disconnectAll([osc, filter, amp]);
      osc.start(t);
      osc.stop(t + 0.46);
      break;
    }

    case "dog_bark": {
      for (const offset of [0, 0.22]) {
        scheduleTone(ctx, {
          type: "triangle",
          startFreq: 330,
          endFreq: 185,
          startTime: t + offset,
          duration: 0.13,
          gain: 0.2 * v,
          filterFreq: 950,
          attack: 0.015,
        });
        scheduleNoise(ctx, {
          startTime: t + offset,
          duration: 0.09,
          gain: 0.06 * v,
          filterType: "bandpass",
          startFreq: 850,
          endFreq: 420,
          q: 1.5,
        });
      }
      break;
    }

    case "lion_roar": {
      // Gentle storybook growl so toddlers aren't startled
      scheduleTone(ctx, {
        type: "sawtooth",
        startFreq: 145,
        endFreq: 82,
        startTime: t,
        duration: 0.52,
        gain: 0.11 * v,
        attack: 0.08,
        filterFreq: 360,
        vibratoHz: 18,
        vibratoDepth: 10,
      });
      scheduleNoise(ctx, {
        startTime: t + 0.02,
        duration: 0.48,
        gain: 0.1 * v,
        filterType: "lowpass",
        startFreq: 420,
        endFreq: 170,
        q: 1.1,
        attack: 0.09,
      });
      break;
    }

    case "elephant_trumpet": {
      scheduleTone(ctx, {
        type: "sawtooth",
        startFreq: 260,
        endFreq: 560,
        startTime: t,
        duration: 0.22,
        gain: 0.11 * v,
        attack: 0.04,
        filterFreq: 1400,
        vibratoHz: 14,
        vibratoDepth: 12,
      });
      scheduleTone(ctx, {
        type: "triangle",
        startFreq: 540,
        endFreq: 390,
        startTime: t + 0.2,
        duration: 0.26,
        gain: 0.12 * v,
        attack: 0.02,
        filterFreq: 1200,
      });
      break;
    }

    case "horse_neigh": {
      scheduleTone(ctx, {
        type: "triangle",
        startFreq: 690,
        endFreq: 420,
        startTime: t,
        duration: 0.46,
        gain: 0.13 * v,
        attack: 0.03,
        filterFreq: 1500,
        vibratoHz: 16,
        vibratoDepth: 48,
      });
      break;
    }

    case "rabbit_rustle": {
      for (const offset of [0, 0.11, 0.22]) {
        scheduleNoise(ctx, {
          startTime: t + offset,
          duration: 0.09,
          gain: 0.12 * v,
          filterType: "bandpass",
          startFreq: 2200,
          endFreq: 1400,
          q: 1.8,
          attack: 0.015,
        });
      }
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 520,
        endFreq: 740,
        startTime: t + 0.04,
        duration: 0.09,
        gain: 0.07 * v,
      });
      break;
    }

    case "ambient_sparkle": {
      const notes = [880, 1174.66, 1318.51, 1760];
      notes.forEach((freq, idx) => {
        scheduleTone(ctx, {
          type: "sine",
          startFreq: freq,
          startTime: t + idx * 0.065,
          duration: 0.34,
          gain: 0.09 * v,
          attack: 0.012,
        });
      });
      break;
    }

    case "bell_chime": {
      scheduleTone(ctx, {
        type: "sine",
        startFreq: 659.25,
        startTime: t,
        duration: 0.8,
        gain: 0.15 * v,
        attack: 0.008,
      });
      scheduleTone(ctx, {
        type: "triangle",
        startFreq: 1318.5,
        startTime: t,
        duration: 0.45,
        gain: 0.06 * v,
        attack: 0.006,
      });
      break;
    }

    case "door_creak": {
      for (let i = 0; i < 4; i++) {
        scheduleTone(ctx, {
          type: "sawtooth",
          startFreq: 185 + i * 24,
          endFreq: 235 + i * 28,
          startTime: t + i * 0.095,
          duration: 0.085,
          gain: 0.06 * v,
          filterFreq: 620,
          attack: 0.012,
        });
      }
      break;
    }

    case "footsteps_grass": {
      for (const offset of [0, 0.2, 0.4]) {
        scheduleNoise(ctx, {
          startTime: t + offset,
          duration: 0.12,
          gain: 0.15 * v,
          filterType: "bandpass",
          startFreq: 950,
          endFreq: 520,
          q: 1.2,
          attack: 0.02,
        });
      }
      break;
    }
  }
}

export async function playSfx(
  tag: SoundKey,
  options?: { volume?: number }
): Promise<void> {
  if (tag === "none" || isMuted()) return;

  const url = getSoundUrl(tag);
  if (!url) return;

  const ctx = getOrCreateContext();
  if (!ctx) return;

  const volume = Math.max(0, Math.min(1, options?.volume ?? DEFAULT_VOLUME));

  if (!(await resumeAudioContext(ctx))) return;

  // Fast path: decoded buffer already cached
  const cached = bufferCache.get(url);
  if (cached) {
    playDecodedBuffer(ctx, cached, volume);
    return;
  }

  // Fast path: known missing MP3 -> synthesize immediately without re-fetching
  if (missingUrls.has(url)) {
    playProceduralFallback(ctx, tag, volume);
    return;
  }

  // Try fetching the MP3 once; on 404/HTML rewrite/decode error, fall back & remember
  const decoded = await fetchAndDecodeBuffer(ctx, url);
  if (isMuted()) return;

  if (decoded) {
    playDecodedBuffer(ctx, decoded, volume);
  } else {
    playProceduralFallback(ctx, tag, volume);
  }
}

export function playPageFlip(volume = 0.65): Promise<void> {
  return playSfx("page_flip", { volume });
}
