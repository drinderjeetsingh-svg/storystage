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
import { PageAudioQueue, type PreparedPage } from "../lib/pageAudioQueue";
import {
  getVoiceEnginePreference,
  setVoiceEnginePreference,
  isGeminiDailyLimitReached,
  isGeminiTtsCoolingDown,
  recordGeminiTtsFailure,
  recordGeminiTtsSuccess,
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
// Long enough that flicking through a book does not load every page.
const PAGE_OPEN_LOAD_DELAY_MS = 1000;
// A page is turned anyway once the next one has kept it waiting this long.
const NEXT_PAGE_WAIT_LIMIT_MS = 20_000;
// Gemini requests have no time limit of their own.
const GEMINI_PAGE_WAIT_LIMIT_MS = 45_000;
const LINE_CHECK_INTERVAL_MS = 60;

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

function pageAudioKey(engine: VoiceEngine, page: PageRecord): string {
  return `${engine}:${page.id}`;
}

/** The next page with something to say, skipping wordless pictures. */
function findNextSpokenPage(
  pages: PageRecord[],
  pageIndex: number
): PageRecord | undefined {
  return pages
    .slice(pageIndex + 1)
    .find((page) => getSpeakableSegments(page).some((line) => line.text.trim()));
}

function findLineAt(page: PreparedPage, seconds: number): number {
  let current = page.cues[0].segmentIndex;
  for (const cue of page.cues) {
    if (cue.start > seconds) break;
    current = cue.segmentIndex;
  }
  return current;
}

function withTimeLimit<T>(work: Promise<T>, limitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new TtsSynthesisError("UNAVAILABLE", "The voice took too long.", false));
    }, limitMs);
    work.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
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
  if (isGeminiDailyLimitReached()) {
    return "Using browser voice (today's Gemini voice limit is used up).";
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
  const [pageAudio] = useState(() => new PageAudioQueue());
  // Set by a rate limit, until Gemini next makes a page successfully.
  const preloadPausedRef = useRef(false);
  const autoTurnTimerRef = useRef<number | null>(null);
  const pendingAutoPlayPageRef = useRef<number | null>(null);
  // Set once a page has been read to the end and only the page turn remains.
  const finishedPageRef = useRef<number | null>(null);
  const startPageRef = useRef<
    ((pageIndex: number, segmentIndex: number) => void) | null
  >(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const activePageRef = useRef<{ pageId: string; audio: PreparedPage } | null>(
    null
  );
  const lineTimerRef = useRef<number | null>(null);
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
    if (lineTimerRef.current !== null) {
      window.clearInterval(lineTimerRef.current);
      lineTimerRef.current = null;
    }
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

  const resetActivePage = useCallback(() => {
    activePageRef.current = null;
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
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActivePage();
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
      cancelBrowserSpeech,
      clearTimers,
      resetActivePage,
      teardownSourceNode,
    ]
  );

  const pauseInternal = useCallback(() => {
    const currentStatus = statusRef.current;
    if (currentStatus !== "playing" && currentStatus !== "loading") return;

    runIdRef.current += 1;
    pendingAutoPlayPageRef.current = null;
    clearTimers();

    if (
      currentStatus === "playing" &&
      !usingBrowserFallbackRef.current &&
      audioCtxRef.current &&
      activePageRef.current
    ) {
      const elapsed = Math.max(
        0,
        audioCtxRef.current.currentTime - playbackStartedAtRef.current
      );
      pauseOffsetRef.current = Math.min(
        activePageRef.current.audio.buffer.duration,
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
  }, [cancelBrowserSpeech, clearTimers, teardownSourceNode]);

  const loadPage = useCallback(
    (page: PageRecord, cacheOnly = false): Promise<PreparedPage> => {
      const engine = voiceEngineRef.current;
      return pageAudio.load(pageAudioKey(engine, page), {
        bookId: bookIdRef.current,
        pageId: page.id,
        segments: getSpeakableSegments(page),
        engine,
        cacheOnly,
        onLocalProgress: (percent) => {
          if (voiceEngineRef.current !== "kokoro") return;
          setLocalVoiceProgress(percent >= 100 ? null : percent);
        },
      });
    },
    [pageAudio]
  );

  /** Loads a page ahead of time, unless the voice cannot be used right now. */
  const preloadPage = useCallback(
    (page: PageRecord): Promise<PreparedPage> | null => {
      if (isMuted()) return null;
      if (!getSpeakableSegments(page).some((line) => line.text.trim())) return null;
      if (voiceEngineRef.current === "gemini" && isGeminiTtsCoolingDown()) {
        return null;
      }
      if (voiceEngineRef.current === "gemini" && preloadPausedRef.current) {
        return null;
      }
      const loading = loadPage(page);
      loading.catch((err) => {
        // Save what quota is left for the page being read.
        if (err instanceof TtsSynthesisError && err.code === "RATE_LIMITED") {
          preloadPausedRef.current = true;
        }
      });
      return loading;
    },
    [loadPage]
  );

  const preloadNextPage = useCallback(
    (pageIndex: number) => {
      const next = findNextSpokenPage(pagesRef.current, pageIndex);
      // A failed preload is tried again when the page is reached.
      if (next) preloadPage(next)?.catch(() => {});
    },
    [preloadPage]
  );

  const retainNearbyPages = useCallback(
    (pageIndex: number) => {
      const nearby = [
        pagesRef.current[pageIndex],
        findNextSpokenPage(pagesRef.current, pageIndex),
      ];
      pageAudio.retain(
        nearby.flatMap((page) =>
          page ? [pageAudioKey(voiceEngineRef.current, page)] : []
        )
      );
    },
    [pageAudio]
  );

  const scheduleEndOfPage = useCallback(
    (runId: number, pageIndex: number, delayMs: number) => {
      clearTimers();
      finishedPageRef.current = pageIndex;
      const targetIndex = pageIndex + 1;
      if (!autoTurnRef.current || targetIndex >= pagesRef.current.length) {
        stopInternal(false);
        return;
      }

      const turnPage = () => {
        if (runId !== runIdRef.current || isMuted()) return;
        if (!autoTurnRef.current) {
          stopInternal(false);
          return;
        }
        pendingAutoPlayPageRef.current = targetIndex;
        // Otherwise this page's last line lights up on the new page.
        setActiveSegmentIndex(null);
        onAdvancePageRef.current();
      };

      autoTurnTimerRef.current = window.setTimeout(() => {
        autoTurnTimerRef.current = null;
        if (runId !== runIdRef.current || isMuted()) return;

        // Stay on this picture, which can still be played with, until the next
        // page can be read straight away.
        const key = pageAudioKey(
          voiceEngineRef.current,
          pagesRef.current[targetIndex]
        );
        const loading = pageAudio.isReady(key) ? undefined : pageAudio.pending(key);
        if (!loading) {
          turnPage();
          return;
        }
        statusRef.current = "loading";
        setStatus("loading");
        setActiveSegmentIndex(null);
        withTimeLimit(loading, NEXT_PAGE_WAIT_LIMIT_MS).then(turnPage, turnPage);
      }, delayMs);
    },
    [clearTimers, pageAudio, stopInternal]
  );

  const playPage = useCallback(
    (params: {
      runId: number;
      ctx: AudioContext;
      audio: PreparedPage;
      page: PageRecord;
      pageIndex: number;
      segments: StorySegment[];
      source: NarrationVoiceSource;
      offsetSeconds: number;
    }) => {
      const { runId, ctx, audio, page, pageIndex, segments, source } = params;
      if (runId !== runIdRef.current || isMuted()) return;

      teardownSourceNode();
      cancelBrowserSpeech();

      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = audio.buffer;
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(ctx.destination);

      const offset = Math.max(
        0,
        Math.min(params.offsetSeconds, audio.buffer.duration)
      );
      const startedAt = ctx.currentTime;
      audioCtxRef.current = ctx;
      sourceNodeRef.current = src;
      gainNodeRef.current = gain;
      activePageRef.current = { pageId: page.id, audio };
      activeVoiceSourceRef.current = source;
      pauseOffsetRef.current = offset;
      playbackStartedAtRef.current = startedAt;
      usingBrowserFallbackRef.current = false;

      const enterLine = (segmentIndex: number, withSound: boolean) => {
        activeSegmentIndexRef.current = segmentIndex;
        setActiveSegmentIndex(segmentIndex);
        const ambientTag = segments[segmentIndex]?.ambientSfxTag;
        if (withSound && ambientTag && ambientTag !== "none") {
          void playSfx(ambientTag, { volume: 0.16 });
        }
      };

      src.onended = () => {
        if (sourceNodeRef.current === src) teardownSourceNode();
        if (runId !== runIdRef.current || isMuted()) return;
        resetActivePage();
        scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
      };

      statusRef.current = "playing";
      setStatus("playing");
      setVoiceSource(source);

      try {
        src.start(0, offset);
      } catch {
        resetActivePage();
        scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
        return;
      }

      // Resuming mid-line must not repeat that line's sound effect.
      let line = findLineAt(audio, offset);
      const atLineStart = audio.cues.some(
        (cue) => Math.abs(cue.start - offset) < 0.01
      );
      enterLine(line, atLineStart);
      lineTimerRef.current = window.setInterval(() => {
        const current = findLineAt(audio, offset + ctx.currentTime - startedAt);
        if (current === line) return;
        line = current;
        enterLine(line, true);
      }, LINE_CHECK_INTERVAL_MS);

      preloadNextPage(pageIndex);
    },
    [
      cancelBrowserSpeech,
      preloadNextPage,
      resetActivePage,
      scheduleEndOfPage,
      teardownSourceNode,
    ]
  );

  /** Reads the rest of the page with the browser voice, line by line. */
  const speakWithBrowserFallback = useCallback(
    (params: {
      runId: number;
      pageIndex: number;
      segments: StorySegment[];
      segmentIndex: number;
      note: string;
    }) => {
      const { runId, pageIndex, segments, note } = params;

      if (typeof window === "undefined" || !("speechSynthesis" in window)) {
        setStatusNote("Audio narration is unavailable in this browser.");
        stopInternal(false);
        return;
      }

      teardownSourceNode();
      resetActivePage();
      usingBrowserFallbackRef.current = true;
      activeVoiceSourceRef.current = "browser";
      setStatusNote(note);

      const speakLine = (fromIndex: number) => {
        if (runId !== runIdRef.current || isMuted()) return;
        cancelBrowserSpeech();

        let segmentIndex = fromIndex;
        while (segmentIndex < segments.length && !segments[segmentIndex].text.trim()) {
          segmentIndex += 1;
        }
        const segment = segments[segmentIndex];
        if (!segment) {
          scheduleEndOfPage(runId, pageIndex, AUTO_TURN_DELAY_MS);
          return;
        }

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
          speakLine(segmentIndex + 1);
        };

        utterance.onend = advance;
        utterance.onerror = (event) => {
          if (event.error === "canceled" || event.error === "interrupted") return;
          advance();
        };

        utteranceRef.current = utterance;
        activeSegmentIndexRef.current = segmentIndex;
        statusRef.current = "playing";
        setStatus("playing");
        setActiveSegmentIndex(segmentIndex);
        setVoiceSource("browser");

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
      };

      speakLine(params.segmentIndex);
    },
    [
      cancelBrowserSpeech,
      clearSpeechTimer,
      resetActivePage,
      scheduleEndOfPage,
      stopInternal,
      teardownSourceNode,
    ]
  );

  /** Waits for the whole page to be ready, then reads it from the given line. */
  const startPage = useCallback(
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
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActivePage();

      if (!page || !segments.some((line) => line.text.trim())) {
        activeSegmentIndexRef.current = null;
        setActiveSegmentIndex(null);
        if (autoTurnRef.current && pageIndex < pagesRef.current.length - 1) {
          statusRef.current = "loading";
          setStatus("loading");
          setVoiceSource("idle");
          preloadNextPage(pageIndex);
          scheduleEndOfPage(runId, pageIndex, WORDLESS_PAGE_DELAY_MS);
        } else {
          stopInternal(false);
        }
        return;
      }

      const clampedIdx = Math.max(0, Math.min(segmentIndex, segments.length - 1));
      activeSegmentIndexRef.current = clampedIdx;
      statusRef.current = "loading";
      setStatus("loading");
      setActiveSegmentIndex(clampedIdx);

      // Unlock Web Audio synchronously before awaiting any async TTS call.
      const ctxPromise = getUnlockedAudioContext();

      void (async () => {
        const activeEngine = voiceEngineRef.current;
        const key = pageAudioKey(activeEngine, page);
        const coolingDown =
          activeEngine === "gemini" && isGeminiTtsCoolingDown();
        const isStale = () => runId !== runIdRef.current || isMuted();
        // Errors after the page is made say nothing about Gemini.
        let synthesized = false;
        try {
          const wasReady = pageAudio.isReady(key);
          const loading = loadPage(page, coolingDown);
          const audio =
            activeEngine === "gemini"
              ? await withTimeLimit(loading, GEMINI_PAGE_WAIT_LIMIT_MS)
              : await loading;
          synthesized = true;
          if (isStale()) return;

          // A failure covered by Soft Local still counts towards the cooldown.
          if (audio.geminiError && !wasReady) recordGeminiTtsFailure();

          if (audio.source === "kokoro" || audio.geminiError) {
            setLocalVoiceProgress(null);
            setStatusNote(
              activeEngine === "gemini"
                ? "Using Soft Local voice while Gemini is unavailable."
                : null
            );
          } else if (audio.source === "gemini") {
            recordGeminiTtsSuccess();
            preloadPausedRef.current = false;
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
          const running = await resumeAudioContext(ctx);
          if (isStale()) return;
          if (!running) {
            speakWithBrowserFallback({
              runId,
              pageIndex,
              segments,
              segmentIndex: clampedIdx,
              note: "Using browser voice (audio was interrupted).",
            });
            return;
          }

          const cue = audio.cues.find((c) => c.segmentIndex >= clampedIdx);
          playPage({
            runId,
            ctx,
            audio,
            page,
            pageIndex,
            segments,
            source: audio.source,
            offsetSeconds: cue?.start ?? 0,
          });
        } catch (err) {
          if (isStale()) return;
          // Don't let a request that hung block the next try.
          if (!synthesized) pageAudio.drop(key);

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
          // Give the next page a chance at the real voice.
          preloadNextPage(pageIndex);
        }
      })();
    },
    [
      cancelBrowserSpeech,
      clearTimers,
      loadPage,
      pageAudio,
      playPage,
      preloadNextPage,
      resetActivePage,
      scheduleEndOfPage,
      speakWithBrowserFallback,
      stopInternal,
      teardownSourceNode,
    ]
  );

  useEffect(() => {
    startPageRef.current = startPage;
  }, [startPage]);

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
      activePageRef.current?.pageId === page.id
    ) {
      const audio = activePageRef.current.audio;
      const resumeOffset = pauseOffsetRef.current;
      const resumeSource = activeVoiceSourceRef.current;
      runIdRef.current += 1;
      const runId = runIdRef.current;

      void getUnlockedAudioContext().then(async (ctx) => {
        const isStale = () => runId !== runIdRef.current || isMuted();
        if (isStale()) return;
        // A stopped context never fires onended, so don't resume on one.
        const running = ctx !== null && (await resumeAudioContext(ctx));
        if (isStale()) return;
        if (!ctx || !running) {
          speakWithBrowserFallback({
            runId,
            pageIndex,
            segments,
            segmentIndex: findLineAt(audio, resumeOffset),
            note: "Using browser voice (audio was interrupted).",
          });
          return;
        }
        playPage({
          runId,
          ctx,
          audio,
          page,
          pageIndex,
          segments,
          source: resumeSource,
          offsetSeconds: resumeOffset,
        });
      });
      return;
    }

    const startIdx =
      currentStatus === "paused" && activeSegmentIndexRef.current !== null
        ? activeSegmentIndexRef.current
        : 0;
    startPage(pageIndex, startIdx);
  }, [
    pauseInternal,
    playPage,
    scheduleEndOfPage,
    speakWithBrowserFallback,
    startPage,
  ]);

  const playFromSegment = useCallback(
    (segmentIndex: number) => {
      void unlockAudio();
      primeSpeechSynthesis();
      startPage(currentPageIndexRef.current, segmentIndex);
    },
    [startPage]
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
            startPageRef.current?.(resumePageIndex, resumeSegmentIndex);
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
            startPageRef.current?.(resumePageIndex, resumeSegmentIndex);
          }
        }
      } else {
        setLocalVoiceProgress(null);
        if (wasActive && !isMuted()) {
          startPageRef.current?.(resumePageIndex, resumeSegmentIndex);
        }
      }
    },
    [stopInternal]
  );

  // Load the page that was just opened, then the one after it.
  useEffect(() => {
    retainNearbyPages(currentPageIndex);
    const timer = window.setTimeout(() => {
      // Soft Local is a large download, so it waits for the first Read Aloud.
      if (voiceEngine === "kokoro" && !isKokoroLoaded()) return;
      const page = pagesRef.current[currentPageIndex];
      if (!page) return;
      const loading = preloadPage(page);
      if (!loading) {
        if (getSpeakableSegments(page).length === 0) preloadNextPage(currentPageIndex);
        return;
      }
      loading
        .then(() => {
          if (currentPageIndexRef.current === currentPageIndex) {
            preloadNextPage(currentPageIndex);
          }
        })
        .catch(() => {
          // Tried again when the page is read
        });
    }, PAGE_OPEN_LOAD_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    bookId,
    currentPageIndex,
    preloadNextPage,
    preloadPage,
    retainNearbyPages,
    voiceEngine,
  ]);

  // Resume automatically from segment 0 when auto-turn advances to the target page.
  useEffect(() => {
    if (pendingAutoPlayPageRef.current !== currentPageIndex) return;
    const timer = window.setTimeout(() => {
      if (pendingAutoPlayPageRef.current !== currentPageIndex) return;
      pendingAutoPlayPageRef.current = null;
      if (isMuted()) return;
      startPageRef.current?.(currentPageIndex, 0);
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
        pageAudio.cancelUnfinished();
        setStatusNote("Narration paused while sound is muted.");
      }
    });
  }, [pageAudio, pauseInternal]);

  // Cancel all audio, timers, speech, and pending fetches on unmount.
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      pendingAutoPlayPageRef.current = null;
      clearTimers();
      teardownSourceNode();
      cancelBrowserSpeech();
      resetActivePage();
      pageAudio.retain([]);
    };
  }, [
    cancelBrowserSpeech,
    clearTimers,
    pageAudio,
    resetActivePage,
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
