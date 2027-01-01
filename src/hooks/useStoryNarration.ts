// src/hooks/useStoryNarration.ts
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getSpeechTimeoutMs,
  getUnlockedAudioContext,
  isMuted,
  playSfx,
  primeSpeechSynthesis,
  resumeAudioContext,
  subscribeMuteChange,
  unlockAudio,
} from "../lib/audioEngine";
import type { PageRecord } from "../lib/db";
import { isKokoroLoaded, preloadKokoro } from "../lib/kokoroTts";
import {
  getVoiceEnginePreference,
  setVoiceEnginePreference,
  isGeminiTtsCoolingDown,
  recordGeminiTtsFailure,
  recordGeminiTtsSuccess,
  synthesizeSegmentAudio,
  TtsSynthesisError,
  type StorySegment,
  type VoiceEngine,
} from "../lib/ttsService";

export type NarrationStatus = "idle" | "loading" | "playing" | "paused";
export type NarrationVoiceSource = "idle" | "gemini" | "kokoro" | "cache" | "browser";

export interface NarrationState {
  status: NarrationStatus;
  activeSegmentIndex: number | null;
  voiceSource: NarrationVoiceSource;
  voiceEngine: VoiceEngine;
  localVoiceProgress: number | null;
  autoTurnPages: boolean;
  statusNote: string | null;
}

export interface UseStoryNarrationOptions {
  bookId: string;
  pages: PageRecord[];
  currentPageIndex: number;
  onAdvancePage: () => void;
}

export interface UseStoryNarrationResult extends NarrationState {
  togglePlayPause: () => void;
  playFromSegment: (segmentIndex: number) => void;
  stop: () => void;
  setVoiceEngine: (engine: VoiceEngine) => void;
  setAutoTurnPages: (enabled: boolean) => void;
  dismissStatusNote: () => void;
}

const AUTO_TURN_DELAY_MS = 650;
const WORDLESS_PAGE_DELAY_MS = 1500;

const BROWSER_VOICE_TUNING: Record<
  StorySegment["mood"],
  { rate: number; pitch: number }
> = {
  calm: { rate: 0.9, pitch: 0.98 },
  gentle: { rate: 0.92, pitch: 1.0 },
  warm: { rate: 0.96, pitch: 1.02 },
  suspenseful: { rate: 0.88, pitch: 0.95 },
  playful: { rate: 1.05, pitch: 1.1 },
  excited: { rate: 1.08, pitch: 1.12 },
};

export function getSpeakableSegments(
  page: PageRecord | undefined
): StorySegment[] {
  if (!page?.analysis) return [];

  if (page.analysis.segments.length > 0) {
    return page.analysis.segments;
  }

  const ocrText = page.analysis.ocrFullText.trim();
  if (ocrText) {
    return [
      {
        speakerRole: "narrator",
        speakerName: "Narrator",
        text: ocrText,
        mood: "warm",
        ambientSfxTag: "none",
      },
    ];
  }

  const visualSummary = page.analysis.visualSummary.trim();
  if (visualSummary) {
    return [
      {
        speakerRole: "narrator",
        speakerName: "Narrator",
        text: visualSummary,
        mood: "gentle",
        ambientSfxTag: "none",
      },
    ];
  }

  return [];
}

function pickBrowserEnglishVoice(): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    return null;
  }
  const voices = window.speechSynthesis.getVoices();
  if (voices.length === 0) return null;

  const englishVoices = voices.filter((v) =>
    v.lang.toLowerCase().startsWith("en")
  );
  if (englishVoices.length === 0) return voices[0] ?? null;

  const preferredNames = ["samantha", "karen", "moira", "aria", "jenny", "google us english"];
  for (const needle of preferredNames) {
    const match = englishVoices.find((v) =>
      v.name.toLowerCase().includes(needle)
    );
    if (match) return match;
  }

  const natural = englishVoices.find((v) =>
    v.name.toLowerCase().includes("natural") ||
    v.name.toLowerCase().includes("enhanced")
  );
  return natural ?? englishVoices.find((v) => v.localService) ?? englishVoices[0];
}

function getFallbackStatusNote(
  err: unknown,
  coolingDown: boolean,
  engine: VoiceEngine
): string {
  if (engine === "kokoro") {
    return "Using browser voice (local soft voice unavailable on this device).";
  }
  if (err instanceof TtsSynthesisError && err.code === "APP_CHECK") {
    return `Using browser voice. ${err.message}`;
  }
  if (coolingDown) {
    return "Using browser voice while Gemini voice cools down.";
  }
  if (err instanceof TtsSynthesisError) {
    if (err.code === "RATE_LIMITED") {
      return "Using browser voice (Gemini quota busy).";
    }
    if (err.code === "OFFLINE") {
      return "Using browser voice (offline mode).";
    }
    if (err.code === "UNAVAILABLE") {
      return "Using browser voice (Gemini voice temporarily busy).";
    }
  }
  return "Using browser voice (Gemini voice unavailable).";
}

export function useStoryNarration({
  bookId,
  pages,
  currentPageIndex,
  onAdvancePage,
}: UseStoryNarrationOptions): UseStoryNarrationResult {
  const [status, setStatus] = useState<NarrationStatus>("idle");
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number | null>(
    null
  );
  const [voiceSource, setVoiceSource] = useState<NarrationVoiceSource>("idle");
  const [voiceEngine, setVoiceEngineState] = useState<VoiceEngine>(() =>
    getVoiceEnginePreference()
  );
  const [localVoiceProgress, setLocalVoiceProgress] = useState<number | null>(
    null
  );
  const [autoTurnPages, setAutoTurnPagesState] = useState(true);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const statusRef = useRef<NarrationStatus>("idle");
  const voiceEngineRef = useRef<VoiceEngine>(voiceEngine);
  const autoTurnRef = useRef(true);
  const pagesRef = useRef(pages);
  const currentPageIndexRef = useRef(currentPageIndex);
  const bookIdRef = useRef(bookId);
  const onAdvancePageRef = useRef(onAdvancePage);

  const runIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const prefetchRef = useRef<{ key: string; controller: AbortController } | null>(
    null
  );
  const autoTurnTimerRef = useRef<number | null>(null);
  const pendingAutoPlayPageRef = useRef<number | null>(null);
  // Set once a page has been read to the end and only the page turn remains.
  const finishedPageRef = useRef<number | null>(null);
  const startSegmentRef = useRef<
    ((pageIndex: number, segmentIndex: number) => void) | null
  >(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const activeBufferRef = useRef<AudioBuffer | null>(null);
  const activeBufferPageIdRef = useRef<string | null>(null);
  const activeSegmentIndexRef = useRef<number | null>(null);
  const activeVoiceSourceRef = useRef<NarrationVoiceSource>("idle");
  const playbackStartedAtRef = useRef(0);
  const pauseOffsetRef = useRef(0);
  const usingBrowserFallbackRef = useRef(false);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speechTimerRef = useRef<number | null>(null);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    pagesRef.current = pages;
    currentPageIndexRef.current = currentPageIndex;
    bookIdRef.current = bookId;
    onAdvancePageRef.current = onAdvancePage;
  }, [pages, currentPageIndex, bookId, onAdvancePage]);

  const setAutoTurnPages = useCallback((enabled: boolean) => {
    autoTurnRef.current = enabled;
    setAutoTurnPagesState(enabled);
  }, []);

  const dismissStatusNote = useCallback(() => {
    setStatusNote(null);
  }, []);

  const clearTimers = useCallback(() => {
    if (autoTurnTimerRef.current !== null) {
      window.clearTimeout(autoTurnTimerRef.current);
      autoTurnTimerRef.current = null;
    }
  }, []);

  const teardownSourceNode = useCallback(() => {
    const src = sourceNodeRef.current;
    const gain = gainNodeRef.current;
    sourceNodeRef.current = null;
    gainNodeRef.current = null;
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Already stopped
      }
      try {
        src.disconnect();
      } catch {
        // Already disconnected
      }
    }
    if (gain) {
      try {
        gain.disconnect();
      } catch {
        // Already disconnected
      }
    }
  }, []);

  const clearSpeechTimer = useCallback(() => {
    if (speechTimerRef.current !== null) {
      window.clearTimeout(speechTimerRef.current);
      speechTimerRef.current = null;
    }
  }, []);

  const cancelBrowserSpeech = useCallback(() => {
    clearSpeechTimer();
    const currentUtterance = utteranceRef.current;
    // speechSynthesis is shared: leave a Voice Quest reply alone.
    if (!currentUtterance) return;
    currentUtterance.onend = null;
    currentUtterance.onerror = null;
    utteranceRef.current = null;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Non-fatal
      }
    }
  }, [clearSpeechTimer]);

  // keepPrefetchKey spares a prefetch of the sentence that is about to play.
  const abortActiveRequests = useCallback((keepPrefetchKey?: string) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const prefetch = prefetchRef.current;
    if (prefetch && prefetch.key !== keepPrefetchKey) {
      prefetch.controller.abort();
      prefetchRef.current = null;
    }
  }, []);

  const resetActiveBuffer = useCallback(() => {
    activeBufferRef.current = null;
    activeBufferPageIdRef.current = null;
    pauseOffsetRef.current = 0;
    playbackStartedAtRef.current = 0;
    usingBrowserFallbackRef.current = false;
  }, []);

  const stopInternal = useCallback(
    (clearNote = false) => {
      runIdRef.current += 1;
      pendingAutoPlayPageRef.current = null;
      finishedPageRef.current = null;
      clearTimers();
      abortActiveRequests();
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActiveBuffer();
      activeSegmentIndexRef.current = null;
      activeVoiceSourceRef.current = "idle";
      statusRef.current = "idle";
      setStatus("idle");
      setActiveSegmentIndex(null);
      setVoiceSource("idle");
      if (clearNote) {
        setStatusNote(null);
      }
    },
    [
      abortActiveRequests,
      cancelBrowserSpeech,
      clearTimers,
      resetActiveBuffer,
      teardownSourceNode,
    ]
  );

  const pauseInternal = useCallback(() => {
    const currentStatus = statusRef.current;
    if (currentStatus !== "playing" && currentStatus !== "loading") return;

    runIdRef.current += 1;
    pendingAutoPlayPageRef.current = null;
    clearTimers();
    abortActiveRequests();

    if (
      currentStatus === "playing" &&
      !usingBrowserFallbackRef.current &&
      audioCtxRef.current &&
      activeBufferRef.current
    ) {
      const elapsed = Math.max(
        0,
        audioCtxRef.current.currentTime - playbackStartedAtRef.current
      );
      pauseOffsetRef.current = Math.min(
        activeBufferRef.current.duration,
        pauseOffsetRef.current + elapsed
      );
      teardownSourceNode();
    } else {
      teardownSourceNode();
      cancelBrowserSpeech();
      pauseOffsetRef.current = 0;
    }

    statusRef.current = "paused";
    setStatus("paused");
  }, [abortActiveRequests, cancelBrowserSpeech, clearTimers, teardownSourceNode]);

  const scheduleEndOfPage = useCallback(
    (runId: number, pageIndex: number, delayMs: number) => {
      clearTimers();
      finishedPageRef.current = pageIndex;
      const totalPages = pagesRef.current.length;
      if (autoTurnRef.current && pageIndex < totalPages - 1) {
        const targetIndex = pageIndex + 1;
        autoTurnTimerRef.current = window.setTimeout(() => {
          autoTurnTimerRef.current = null;
          if (runId !== runIdRef.current || isMuted()) return;
          pendingAutoPlayPageRef.current = targetIndex;
          onAdvancePageRef.current();
        }, delayMs);
      } else {
        stopInternal(false);
      }
    },
    [clearTimers, stopInternal]
  );

  const prefetchNextSegment = useCallback(
    (
      page: PageRecord,
      segments: StorySegment[],
      nextIndex: number,
      signal: AbortSignal
    ) => {
      // Its own controller: starting the next sentence must not cancel it.
      if (nextIndex >= segments.length) return;
      if (isMuted() || signal.aborted) return;

      const engine = voiceEngineRef.current;
      if (engine === "gemini" && isGeminiTtsCoolingDown()) {
        return;
      }
      if (engine === "kokoro" && !isKokoroLoaded()) {
        return;
      }

      const nextSegment = segments[nextIndex];
      if (!nextSegment?.text.trim()) return;

      const key = `${engine}:${page.id}:${nextIndex}`;
      const previous = prefetchRef.current;
      if (previous && previous.key !== key) previous.controller.abort();
      const controller =
        previous?.key === key ? previous.controller : new AbortController();
      prefetchRef.current = { key, controller };

      void synthesizeSegmentAudio({
        bookId: bookIdRef.current,
        pageId: page.id,
        segmentIndex: nextIndex,
        segment: nextSegment,
        signal: controller.signal,
        engine,
      }).catch(() => {
        // Swallow prefetch errors so active playback is never disrupted.
      });
    },
    []
  );

  const playBufferFromOffset = useCallback(
    (params: {
      runId: number;
      ctx: AudioContext;
      buffer: AudioBuffer;
      page: PageRecord;
      pageIndex: number;
      segments: StorySegment[];
      segmentIndex: number;
      source: "gemini" | "kokoro" | "cache";
      offsetSeconds: number;
      signal: AbortSignal;
    }) => {
      const {
        runId,
        ctx,
        buffer,
        page,
        pageIndex,
        segments,
        segmentIndex,
        source,
        offsetSeconds,
        signal,
      } = params;

      if (runId !== runIdRef.current || signal.aborted || isMuted()) return;

      teardownSourceNode();
      cancelBrowserSpeech();

      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = buffer;
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(ctx.destination);

      const safeOffset = Math.max(0, Math.min(offsetSeconds, buffer.duration));
      audioCtxRef.current = ctx;
      sourceNodeRef.current = src;
      gainNodeRef.current = gain;
      activeBufferRef.current = buffer;
      activeBufferPageIdRef.current = page.id;
      activeSegmentIndexRef.current = segmentIndex;
      activeVoiceSourceRef.current = source;
      pauseOffsetRef.current = safeOffset;
      playbackStartedAtRef.current = ctx.currentTime;
      usingBrowserFallbackRef.current = false;

      if (safeOffset === 0) {
        const ambientTag = segments[segmentIndex]?.ambientSfxTag;
        if (ambientTag && ambientTag !== "none") {
          void playSfx(ambientTag, { volume: 0.16 });
        }
      }

      src.onended = () => {
        if (sourceNodeRef.current === src) {
          sourceNodeRef.current = null;
          gainNodeRef.current = null;
        }
        try {
          src.disconnect();
          gain.disconnect();
        } catch {
          // Already disconnected
        }

        if (runId !== runIdRef.current || isMuted()) return;

        resetActiveBuffer();
        const nextIdx = segmentIndex + 1;
        if (nextIdx < segments.length) {
          startSegmentRef.current?.(pageIndex, nextIdx);
        } else {
          scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
        }
      };

      statusRef.current = "playing";
      setStatus("playing");
      setActiveSegmentIndex(segmentIndex);
      setVoiceSource(source);

      try {
        src.start(0, safeOffset);
      } catch {
        if (runId === runIdRef.current) {
          resetActiveBuffer();
          scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
        }
        return;
      }

      prefetchNextSegment(page, segments, segmentIndex + 1, signal);
    },
    [
      cancelBrowserSpeech,
      prefetchNextSegment,
      resetActiveBuffer,
      scheduleEndOfPage,
      teardownSourceNode,
    ]
  );

  const speakWithBrowserFallback = useCallback(
    (params: {
      runId: number;
      pageIndex: number;
      segments: StorySegment[];
      segmentIndex: number;
      note: string;
    }) => {
      const { runId, pageIndex, segments, segmentIndex, note } = params;
      if (runId !== runIdRef.current || isMuted()) return;

      const segment = segments[segmentIndex];
      if (!segment?.text.trim()) {
        scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
        return;
      }

      if (typeof window === "undefined" || !("speechSynthesis" in window)) {
        setStatusNote("Audio narration is unavailable in this browser.");
        stopInternal(false);
        return;
      }

      teardownSourceNode();
      cancelBrowserSpeech();
      resetActiveBuffer();

      usingBrowserFallbackRef.current = true;
      activeSegmentIndexRef.current = segmentIndex;
      activeVoiceSourceRef.current = "browser";

      const utterance = new SpeechSynthesisUtterance(segment.text.trim());
      const tuning = BROWSER_VOICE_TUNING[segment.mood];
      utterance.rate = tuning.rate;
      utterance.pitch = tuning.pitch;
      const voice = pickBrowserEnglishVoice();
      if (voice) {
        utterance.voice = voice;
      }

      const ambientTag = segment.ambientSfxTag;
      if (ambientTag && ambientTag !== "none") {
        void playSfx(ambientTag, { volume: 0.16 });
      }

      let started = false;
      utterance.onstart = () => {
        started = true;
      };

      const advance = () => {
        clearSpeechTimer();
        if (utteranceRef.current === utterance) {
          utteranceRef.current = null;
        }
        if (runId !== runIdRef.current || isMuted()) return;
        const nextIdx = segmentIndex + 1;
        if (nextIdx < segments.length) {
          startSegmentRef.current?.(pageIndex, nextIdx);
        } else {
          scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
        }
      };

      utterance.onend = advance;
      utterance.onerror = (event) => {
        if (event.error === "canceled" || event.error === "interrupted") return;
        advance();
      };

      utteranceRef.current = utterance;
      statusRef.current = "playing";
      setStatus("playing");
      setActiveSegmentIndex(segmentIndex);
      setVoiceSource("browser");
      setStatusNote(note);

      try {
        // Clear anything left in the queue so this sentence starts now.
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utterance);
      } catch {
        stopInternal(false);
        return;
      }

      // Some browsers drop an utterance without ever firing end or error.
      speechTimerRef.current = window.setTimeout(() => {
        speechTimerRef.current = null;
        if (runId !== runIdRef.current) return;
        cancelBrowserSpeech();
        if (started) {
          advance();
        } else {
          stopInternal(false);
          setStatusNote(
            "Browser voice did not respond. Tap Read Aloud to try again."
          );
        }
      }, getSpeechTimeoutMs(segment.text, tuning.rate));
    },
    [
      cancelBrowserSpeech,
      clearSpeechTimer,
      resetActiveBuffer,
      scheduleEndOfPage,
      stopInternal,
      teardownSourceNode,
    ]
  );

  const startSegment = useCallback(
    (pageIndex: number, segmentIndex: number) => {
      if (isMuted()) {
        setStatusNote("Sound is muted — turn Sound on to listen.");
        return;
      }

      const page = pagesRef.current[pageIndex];
      const segments = getSpeakableSegments(page);

      runIdRef.current += 1;
      const runId = runIdRef.current;
      finishedPageRef.current = null;
      clearTimers();
      abortActiveRequests(
        page ? `${voiceEngineRef.current}:${page.id}:${segmentIndex}` : undefined
      );
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActiveBuffer();

      if (!page || segments.length === 0) {
        activeSegmentIndexRef.current = null;
        setActiveSegmentIndex(null);
        if (autoTurnRef.current && pageIndex < pagesRef.current.length - 1) {
          statusRef.current = "loading";
          setStatus("loading");
          setVoiceSource("idle");
          scheduleEndOfPage(runId, pageIndex, WORDLESS_PAGE_DELAY_MS);
        } else {
          stopInternal(false);
        }
        return;
      }

      const clampedIdx = Math.max(0, Math.min(segmentIndex, segments.length - 1));
      const segment = segments[clampedIdx];
      const controller = new AbortController();
      abortControllerRef.current = controller;

      activeSegmentIndexRef.current = clampedIdx;
      statusRef.current = "loading";
      setStatus("loading");
      setActiveSegmentIndex(clampedIdx);

      // Unlock Web Audio synchronously before awaiting any async TTS call.
      const ctxPromise = getUnlockedAudioContext();

      void (async () => {
        const activeEngine = voiceEngineRef.current;
        const coolingDown =
          activeEngine === "gemini" && isGeminiTtsCoolingDown();
        // Errors after synthesis (decode, playback) say nothing about Gemini.
        let synthesized = false;
        try {
          const result = await synthesizeSegmentAudio({
            bookId: bookIdRef.current,
            pageId: page.id,
            segmentIndex: clampedIdx,
            segment,
            signal: controller.signal,
            cacheOnly: coolingDown,
            engine: activeEngine,
            onLocalProgress: (percent) => {
              if (voiceEngineRef.current !== "kokoro") return;
              setLocalVoiceProgress(percent >= 100 ? null : percent);
            },
          });

          synthesized = true;

          if (runId !== runIdRef.current || controller.signal.aborted || isMuted()) {
            return;
          }

          // A failure covered by Soft Local still counts towards the cooldown.
          if (result.geminiError) recordGeminiTtsFailure();

          if (result.source === "kokoro" || result.geminiError) {
            setLocalVoiceProgress(null);
            setStatusNote(
              activeEngine === "gemini"
                ? "Using Soft Local voice while Gemini is unavailable."
                : null
            );
          } else if (result.source === "gemini") {
            recordGeminiTtsSuccess();
            setStatusNote(null);
          } else if (!coolingDown) {
            setStatusNote(null);
          }

          const ctx = await ctxPromise;
          if (!ctx) {
            throw new TtsSynthesisError(
              "UNAVAILABLE",
              "Web Audio API unavailable.",
              false
            );
          }
          // A stopped context never fires onended, so don't start on one.
          if (!(await resumeAudioContext(ctx))) {
            if (runId !== runIdRef.current || controller.signal.aborted) return;
            speakWithBrowserFallback({
              runId,
              pageIndex,
              segments,
              segmentIndex: clampedIdx,
              note: "Using browser voice (audio was interrupted).",
            });
            return;
          }

          const arrayBuffer = await result.blob.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arrayBuffer);

          if (runId !== runIdRef.current || controller.signal.aborted || isMuted()) {
            return;
          }

          playBufferFromOffset({
            runId,
            ctx,
            buffer: decoded,
            page,
            pageIndex,
            segments,
            segmentIndex: clampedIdx,
            source: result.source,
            offsetSeconds: 0,
            signal: controller.signal,
          });
        } catch (err) {
          if (
            runId !== runIdRef.current ||
            controller.signal.aborted ||
            isMuted() ||
            (err instanceof TtsSynthesisError && err.code === "ABORTED")
          ) {
            return;
          }

          if (activeEngine === "kokoro") {
            setLocalVoiceProgress(null);
          } else if (!coolingDown && !synthesized) {
            recordGeminiTtsFailure();
          }

          speakWithBrowserFallback({
            runId,
            pageIndex,
            segments,
            segmentIndex: clampedIdx,
            note: getFallbackStatusNote(err, coolingDown, activeEngine),
          });
        }
      })();
    },
    [
      abortActiveRequests,
      cancelBrowserSpeech,
      clearTimers,
      playBufferFromOffset,
      resetActiveBuffer,
      scheduleEndOfPage,
      speakWithBrowserFallback,
      stopInternal,
      teardownSourceNode,
    ]
  );

  useEffect(() => {
    startSegmentRef.current = startSegment;
  }, [startSegment]);

  const togglePlayPause = useCallback(() => {
    void unlockAudio();
    primeSpeechSynthesis();

    const currentStatus = statusRef.current;
    if (currentStatus === "playing" || currentStatus === "loading") {
      pauseInternal();
      return;
    }

    if (isMuted()) {
      setStatusNote("Sound is muted — turn Sound on to listen.");
      return;
    }

    const pageIndex = currentPageIndexRef.current;
    const page = pagesRef.current[pageIndex];
    const segments = getSpeakableSegments(page);

    // Paused between the last sentence and the page turn: just turn the page.
    if (currentStatus === "paused" && finishedPageRef.current === pageIndex) {
      runIdRef.current += 1;
      statusRef.current = "playing";
      setStatus("playing");
      scheduleEndOfPage(runIdRef.current, pageIndex, 0);
      return;
    }

    if (
      currentStatus === "paused" &&
      page &&
      !usingBrowserFallbackRef.current &&
      activeBufferRef.current &&
      activeBufferPageIdRef.current === page.id &&
      activeSegmentIndexRef.current !== null &&
      (activeVoiceSourceRef.current === "gemini" ||
        activeVoiceSourceRef.current === "kokoro" ||
        activeVoiceSourceRef.current === "cache") &&
      pauseOffsetRef.current < activeBufferRef.current.duration - 0.05
    ) {
      runIdRef.current += 1;
      const runId = runIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const resumeOffset = pauseOffsetRef.current;
      const resumeSegmentIdx = activeSegmentIndexRef.current;
      const resumeSource = activeVoiceSourceRef.current;
      const cachedBuffer = activeBufferRef.current;

      const ctxPromise = getUnlockedAudioContext();
      void ctxPromise.then(async (ctx) => {
        const isStale = () =>
          runId !== runIdRef.current || controller.signal.aborted || isMuted();
        if (isStale()) return;
        // A stopped context never fires onended, so don't resume on one.
        const running = ctx !== null && (await resumeAudioContext(ctx));
        if (isStale()) return;
        if (!ctx || !running) {
          speakWithBrowserFallback({
            runId,
            pageIndex,
            segments,
            segmentIndex: resumeSegmentIdx,
            note: "Using browser voice (audio was interrupted).",
          });
          return;
        }
        playBufferFromOffset({
          runId,
          ctx,
          buffer: cachedBuffer,
          page,
          pageIndex,
          segments,
          segmentIndex: resumeSegmentIdx,
          source: resumeSource,
          offsetSeconds: resumeOffset,
          signal: controller.signal,
        });
      });
      return;
    }

    const startIdx =
      currentStatus === "paused" && activeSegmentIndexRef.current !== null
        ? activeSegmentIndexRef.current
        : 0;
    startSegment(pageIndex, startIdx);
  }, [
    pauseInternal,
    playBufferFromOffset,
    scheduleEndOfPage,
    speakWithBrowserFallback,
    startSegment,
  ]);

  const playFromSegment = useCallback(
    (segmentIndex: number) => {
      void unlockAudio();
      primeSpeechSynthesis();
      startSegment(currentPageIndexRef.current, segmentIndex);
    },
    [startSegment]
  );

  const stop = useCallback(() => {
    stopInternal(false);
  }, [stopInternal]);

  const setVoiceEngine = useCallback(
    (engine: VoiceEngine) => {
      if (voiceEngineRef.current === engine) return;
      primeSpeechSynthesis();

      const wasActive =
        statusRef.current === "playing" || statusRef.current === "loading";
      const resumePageIndex = currentPageIndexRef.current;
      const resumeSegmentIndex = activeSegmentIndexRef.current ?? 0;

      // Cleanly stop any current voice before switching so two voices never overlap.
      stopInternal(true);

      voiceEngineRef.current = engine;
      setVoiceEnginePreference(engine);
      setVoiceEngineState(engine);

      if (engine === "kokoro") {
        if (!isKokoroLoaded()) {
          setLocalVoiceProgress(0);
          if (wasActive && !isMuted()) {
            startSegmentRef.current?.(resumePageIndex, resumeSegmentIndex);
          } else {
            void preloadKokoro((percent) => {
              if (voiceEngineRef.current !== "kokoro") return;
              setLocalVoiceProgress(percent >= 100 ? null : percent);
            })
              .then(() => {
                setLocalVoiceProgress(null);
              })
              .catch(() => {
                setLocalVoiceProgress(null);
                // The reader may have switched back to Gemini meanwhile.
                if (voiceEngineRef.current !== "kokoro") return;
                setStatusNote(
                  "Soft Local voice could not download right now. Browser voice will be used as backup."
                );
              });
          }
        } else {
          setLocalVoiceProgress(null);
          if (wasActive && !isMuted()) {
            startSegmentRef.current?.(resumePageIndex, resumeSegmentIndex);
          }
        }
      } else {
        setLocalVoiceProgress(null);
        if (wasActive && !isMuted()) {
          startSegmentRef.current?.(resumePageIndex, resumeSegmentIndex);
        }
      }
    },
    [stopInternal]
  );

  // Resume automatically from segment 0 when auto-turn advances to the target page.
  useEffect(() => {
    if (pendingAutoPlayPageRef.current !== currentPageIndex) return;
    const timer = window.setTimeout(() => {
      if (pendingAutoPlayPageRef.current !== currentPageIndex) return;
      pendingAutoPlayPageRef.current = null;
      if (isMuted()) return;
      startSegmentRef.current?.(currentPageIndex, 0);
    }, 60);

    return () => {
      window.clearTimeout(timer);
    };
  }, [currentPageIndex]);

  // Pause/stop narration cleanly if the user mutes sound while playing or loading.
  useEffect(() => {
    return subscribeMuteChange((muted) => {
      if (
        muted &&
        (statusRef.current === "playing" || statusRef.current === "loading")
      ) {
        pauseInternal();
        setStatusNote("Narration paused while sound is muted.");
      }
    });
  }, [pauseInternal]);

  // Cancel all audio, timers, speech, and pending fetches on unmount.
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      pendingAutoPlayPageRef.current = null;
      clearTimers();
      abortActiveRequests();
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActiveBuffer();
    };
  }, [
    abortActiveRequests,
    cancelBrowserSpeech,
    clearTimers,
    resetActiveBuffer,
    teardownSourceNode,
  ]);

  return {
    status,
    activeSegmentIndex,
    voiceSource,
    voiceEngine,
    localVoiceProgress,
    autoTurnPages,
    statusNote,
    togglePlayPause,
    playFromSegment,
    stop,
    setVoiceEngine,
    setAutoTurnPages,
    dismissStatusNote,
  };
}
