// src/hooks/useVoiceQuest.ts
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { AppCheckTokenError } from "../lib/firebase";
import { runStageCVoiceQuest, type QuestContext } from "../lib/geminiStages";
import type { QuestTurnResult } from "../lib/schemas";
import type { SfxTag } from "../lib/sfx";
import {
  synthesizeQuestReplyAudio,
  TtsSynthesisError,
} from "../lib/ttsService";
import {
  createVoiceRecorder,
  DEFAULT_MAX_RECORDING_MS,
  isVoiceRecordingSupported,
  VoiceRecorderError,
  type VoiceRecorderController,
} from "../lib/voiceRecorder";

export type VoiceQuestStatus =
  | "idle"
  | "recording"
  | "thinking"
  | "speaking"
  | "error";

export interface QuestMessage {
  id: string;
  role: "child" | "guide";
  text: string;
  speakerName?: string;
  mood?: QuestTurnResult["mood"];
  actionBadges?: string[];
  voiceSource?: "gemini" | "kokoro" | "browser" | "silent";
  rawResult?: QuestTurnResult;
  createdAt: number;
}

export interface UseVoiceQuestOptions {
  bookId: string;
  bookTitle: string;
  pages: PageRecord[];
  currentPageIndex: number;
  onBeforeStartAudio: () => void;
  onJumpToPage: (pageIndex: number) => void;
}

export interface UseVoiceQuestResult {
  isOpen: boolean;
  status: VoiceQuestStatus;
  recordingElapsedMs: number;
  maxDurationMs: number;
  messages: QuestMessage[];
  followUpChoices: string[];
  highlightedHotspotId: string;
  errorMessage: string | null;
  micSupported: boolean;
  open: () => void;
  close: () => void;
  toggleOpen: () => void;
  startRecording: () => Promise<void>;
  stopRecordingAndSubmit: () => Promise<void>;
  cancelRecording: () => void;
  submitVoiceBlob: (blob: Blob) => Promise<void>;
  submitTextPrompt: (prompt: string) => Promise<void>;
  replayMessage: (msg: QuestMessage) => Promise<void>;
  stopAudio: () => void;
  stopAll: () => void;
  clearHighlight: () => void;
  dismissError: () => void;
}

const MAX_MESSAGES = 10;
const HIGHLIGHT_DURATION_MS = 3_800;
const PAGE_FLIP_SFX_DELAY_MS = 350;
const RECORDING_TICK_MS = 100;

const BROWSER_MOOD_TUNING: Record<
  QuestTurnResult["mood"],
  { rate: number; pitch: number }
> = {
  calm: { rate: 0.91, pitch: 0.98 },
  gentle: { rate: 0.93, pitch: 1.0 },
  warm: { rate: 0.97, pitch: 1.03 },
  playful: { rate: 1.05, pitch: 1.1 },
  excited: { rate: 1.08, pitch: 1.13 },
};

const SFX_BADGE_LABELS: Partial<Record<SfxTag, string>> = {
  ambient_sparkle: "Played sparkle chime",
  water_splash: "Played water splash",
  rain_soft: "Played soft rain",
  wind_breeze: "Played gentle breeze",
  thunder_distant: "Played distant thunder",
  door_creak: "Played door creak",
  footsteps_grass: "Played footsteps",
  bird_chirp: "Played bird chirp",
  duck_quack: "Played duck quack",
  frog_croak: "Played frog croak",
  rabbit_rustle: "Played rabbit rustle",
  dog_bark: "Played dog bark",
  cat_meow: "Played cat meow",
  lion_roar: "Played lion roar",
  elephant_trumpet: "Played elephant trumpet",
  owl_hoot: "Played owl hoot",
  horse_neigh: "Played horse neigh",
  bell_chime: "Played bell chime",
};

function formatSfxBadge(tag: SfxTag): string | null {
  if (tag === "none") return null;
  const known = SFX_BADGE_LABELS[tag];
  if (known) return known;
  return `Played ${tag.replace(/_/g, " ")}`;
}

// Labels can be names, plurals or things ("Mrs. Rabbit", "Friendly Sparrows",
// "Woven Basket"), so the wording must not add an article or a verb to agree.
function buildStarterPrompts(page: PageRecord | undefined): string[] {
  const hotspots = page?.analysis?.hotspots ?? [];
  const prompts: string[] = [];

  if (hotspots[0]) {
    prompts.push(`Can you show me: ${hotspots[0].label.trim()}?`);
  }

  if (hotspots[1]) {
    const secondName = hotspots[1].label.trim();
    if (hotspots[1].sfxTag !== "none") {
      prompts.push(`Play the sound for: ${secondName}`);
    } else {
      prompts.push(`Tell me about: ${secondName}`);
    }
  }

  prompts.push("What happens on this page?");

  if (prompts.length < 2 && page?.analysis?.visualSummary) {
    prompts.push("Who is in this story?");
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of prompts) {
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  return unique.slice(0, 3);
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

  const preferredNames = [
    "samantha",
    "karen",
    "moira",
    "aria",
    "jenny",
    "google us english",
  ];
  for (const needle of preferredNames) {
    const match = englishVoices.find((v) =>
      v.name.toLowerCase().includes(needle)
    );
    if (match) return match;
  }

  return (
    englishVoices.find(
      (v) =>
        v.name.toLowerCase().includes("natural") ||
        v.name.toLowerCase().includes("enhanced")
    ) ??
    englishVoices.find((v) => v.localService) ??
    englishVoices[0]
  );
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof TtsSynthesisError && err.code === "ABORTED") return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function createMessageId(): string {
  return `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

interface QuestSessionState {
  bookId: string;
  messages: QuestMessage[];
  // Suggestions belong to the page that was showing when they were made.
  followUp: { pageId: string; choices: string[] } | null;
  errorMessage: string | null;
}

export function useVoiceQuest({
  bookId,
  bookTitle,
  pages,
  currentPageIndex,
  onBeforeStartAudio,
  onJumpToPage,
}: UseVoiceQuestOptions): UseVoiceQuestResult {
  const [isOpen, setIsOpen] = useState(false);
  const [status, setStatus] = useState<VoiceQuestStatus>("idle");
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [highlightedHotspotId, setHighlightedHotspotId] = useState("");
  const [micSupported] = useState<boolean>(() => isVoiceRecordingSupported());
  const [session, setSession] = useState<QuestSessionState>(() => ({
    bookId,
    messages: [],
    followUp: null,
    errorMessage: null,
  }));

  const statusRef = useRef<VoiceQuestStatus>("idle");
  const isOpenRef = useRef(false);
  const bookIdRef = useRef(bookId);
  const bookTitleRef = useRef(bookTitle);
  const pagesRef = useRef(pages);
  const currentPageIndexRef = useRef(currentPageIndex);
  const onBeforeStartAudioRef = useRef(onBeforeStartAudio);
  const onJumpToPageRef = useRef(onJumpToPage);

  const runIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const recorderRef = useRef<VoiceRecorderController | null>(null);
  const recordingStartAtRef = useRef(0);
  const recordingIntervalRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const sfxTimerRef = useRef<number | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speechTimerRef = useRef<number | null>(null);
  const autoStopHandlerRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    bookIdRef.current = bookId;
    bookTitleRef.current = bookTitle;
    pagesRef.current = pages;
    currentPageIndexRef.current = currentPageIndex;
    onBeforeStartAudioRef.current = onBeforeStartAudio;
    onJumpToPageRef.current = onJumpToPage;
  }, [
    bookId,
    bookTitle,
    pages,
    currentPageIndex,
    onBeforeStartAudio,
    onJumpToPage,
  ]);

  const setStatusSynced = useCallback((next: VoiceQuestStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const appendMessage = useCallback((msg: QuestMessage) => {
    const activeBookId = bookIdRef.current;
    setSession((prev) => {
      const base = prev.bookId === activeBookId ? prev.messages : [];
      return {
        bookId: activeBookId,
        messages: [...base, msg].slice(-MAX_MESSAGES),
        followUp: prev.bookId === activeBookId ? prev.followUp : null,
        errorMessage: prev.bookId === activeBookId ? prev.errorMessage : null,
      };
    });
  }, []);

  const updateMessage = useCallback(
    (id: string, patch: Partial<QuestMessage>) => {
      const activeBookId = bookIdRef.current;
      setSession((prev) => {
        if (prev.bookId !== activeBookId) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === id ? { ...m, ...patch } : m
          ),
        };
      });
    },
    []
  );

  const setSessionChoices = useCallback((followUp: QuestSessionState["followUp"]) => {
    const activeBookId = bookIdRef.current;
    setSession((prev) => ({
      bookId: activeBookId,
      messages: prev.bookId === activeBookId ? prev.messages : [],
      followUp,
      errorMessage: prev.bookId === activeBookId ? prev.errorMessage : null,
    }));
  }, []);

  const setSessionError = useCallback((errorMessage: string | null) => {
    const activeBookId = bookIdRef.current;
    setSession((prev) => ({
      bookId: activeBookId,
      messages: prev.bookId === activeBookId ? prev.messages : [],
      followUp: prev.bookId === activeBookId ? prev.followUp : null,
      errorMessage,
    }));
  }, []);

  const clearRecordingInterval = useCallback(() => {
    if (recordingIntervalRef.current !== null) {
      window.clearInterval(recordingIntervalRef.current);
      recordingIntervalRef.current = null;
    }
    recordingStartAtRef.current = 0;
  }, []);

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  const clearSfxTimer = useCallback(() => {
    if (sfxTimerRef.current !== null) {
      window.clearTimeout(sfxTimerRef.current);
      sfxTimerRef.current = null;
    }
  }, []);

  const clearHighlight = useCallback(() => {
    clearHighlightTimer();
    setHighlightedHotspotId("");
  }, [clearHighlightTimer]);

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
    // speechSynthesis is shared: leave story narration alone.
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

  const abortActiveRequest = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  // Yields the audio channel completely: pending reply, open or requested mic,
  // and any spoken reply.
  const stopAudio = useCallback(() => {
    runIdRef.current += 1;
    clearSfxTimer();
    clearRecordingInterval();
    setRecordingElapsedMs(0);
    // Also releases a mic request still waiting on the permission prompt.
    recorderRef.current?.cancel();
    abortActiveRequest();
    teardownSourceNode();
    cancelBrowserSpeech();
    if (statusRef.current !== "idle" && statusRef.current !== "error") {
      setStatusSynced("idle");
    }
  }, [
    abortActiveRequest,
    cancelBrowserSpeech,
    clearRecordingInterval,
    clearSfxTimer,
    setStatusSynced,
    teardownSourceNode,
  ]);

  const stopAll = useCallback(() => {
    runIdRef.current += 1;
    clearRecordingInterval();
    setRecordingElapsedMs(0);
    recorderRef.current?.cancel();
    clearSfxTimer();
    clearHighlight();
    abortActiveRequest();
    teardownSourceNode();
    cancelBrowserSpeech();
    setStatusSynced("idle");
  }, [
    abortActiveRequest,
    cancelBrowserSpeech,
    clearHighlight,
    clearRecordingInterval,
    clearSfxTimer,
    setStatusSynced,
    teardownSourceNode,
  ]);

  const getRecorder = useCallback((): VoiceRecorderController => {
    if (!recorderRef.current) {
      recorderRef.current = createVoiceRecorder();
    }
    return recorderRef.current;
  }, []);

  const buildQuestContext = useCallback((): QuestContext => {
    const allPages = pagesRef.current;
    const activeIdx = Math.max(
      0,
      Math.min(currentPageIndexRef.current, Math.max(0, allPages.length - 1))
    );
    const activePage = allPages[activeIdx];

    return {
      bookTitle: bookTitleRef.current,
      activePageIndex: activeIdx,
      activePageHotspots: (activePage?.analysis?.hotspots ?? []).map((h) => ({
        id: h.id,
        label: h.label,
        sfxTag: h.sfxTag,
      })),
      storyPagesSummary: allPages.map((p, idx) => ({
        pageIndex: idx,
        ocrText: (p.analysis?.ocrFullText || "").slice(0, 500),
        visualSummary: p.analysis?.visualSummary || "",
      })),
    };
  }, []);

  const speakWithBrowserFallback = useCallback(
    (params: {
      runId: number;
      messageId: string;
      text: string;
      mood: QuestTurnResult["mood"];
    }): boolean => {
      const { runId, messageId, text, mood } = params;
      if (runId !== runIdRef.current || isMuted()) {
        return false;
      }
      if (typeof window === "undefined" || !("speechSynthesis" in window)) {
        updateMessage(messageId, { voiceSource: "silent" });
        setStatusSynced("idle");
        return false;
      }

      teardownSourceNode();
      cancelBrowserSpeech();

      const utterance = new SpeechSynthesisUtterance(text.trim());
      const tuning = BROWSER_MOOD_TUNING[mood];
      utterance.rate = tuning.rate;
      utterance.pitch = tuning.pitch;
      const voice = pickBrowserEnglishVoice();
      if (voice) {
        utterance.voice = voice;
      }

      const finish = () => {
        clearSpeechTimer();
        if (utteranceRef.current === utterance) {
          utteranceRef.current = null;
        }
        if (runId === runIdRef.current && statusRef.current === "speaking") {
          setStatusSynced("idle");
        }
      };

      utterance.onend = finish;
      utterance.onerror = (event) => {
        if (event.error === "canceled" || event.error === "interrupted") return;
        finish();
      };

      utteranceRef.current = utterance;
      updateMessage(messageId, { voiceSource: "browser" });
      setStatusSynced("speaking");

      try {
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utterance);
        // Some browsers drop an utterance without ever firing end or error.
        speechTimerRef.current = window.setTimeout(() => {
          if (runId !== runIdRef.current) return;
          cancelBrowserSpeech();
          finish();
        }, getSpeechTimeoutMs(text, tuning.rate));
        return true;
      } catch {
        utteranceRef.current = null;
        updateMessage(messageId, { voiceSource: "silent" });
        setStatusSynced("idle");
        return false;
      }
    },
    [
      cancelBrowserSpeech,
      clearSpeechTimer,
      setStatusSynced,
      teardownSourceNode,
      updateMessage,
    ]
  );

  const speakGuideReply = useCallback(
    async (params: {
      runId: number;
      signal: AbortSignal;
      messageId: string;
      text: string;
      speakerName: string;
      mood: QuestTurnResult["mood"];
      ctxPromise: Promise<AudioContext | null>;
    }) => {
      const { runId, signal, messageId, text, speakerName, mood, ctxPromise } =
        params;

      if (runId !== runIdRef.current || signal.aborted) return;

      if (isMuted()) {
        updateMessage(messageId, { voiceSource: "silent" });
        setStatusSynced("idle");
        return;
      }

      try {
        const { blob, source } = await synthesizeQuestReplyAudio({
          text,
          speakerName,
          mood,
          signal,
        });

        if (runId !== runIdRef.current || signal.aborted) return;
        if (isMuted()) {
          updateMessage(messageId, { voiceSource: "silent" });
          setStatusSynced("idle");
          return;
        }

        const ctx = await ctxPromise;
        if (!ctx) {
          throw new TtsSynthesisError(
            "UNAVAILABLE",
            "Web Audio API unavailable.",
            false
          );
        }
        if (!(await resumeAudioContext(ctx))) {
          throw new TtsSynthesisError(
            "UNAVAILABLE",
            "Web Audio is not running.",
            false
          );
        }

        const raw = await blob.arrayBuffer();
        const decoded = await ctx.decodeAudioData(raw);

        if (runId !== runIdRef.current || signal.aborted) return;
        if (isMuted()) {
          updateMessage(messageId, { voiceSource: "silent" });
          setStatusSynced("idle");
          return;
        }

        teardownSourceNode();
        cancelBrowserSpeech();

        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = decoded;
        gain.gain.value = 1;
        src.connect(gain);
        gain.connect(ctx.destination);

        sourceNodeRef.current = src;
        gainNodeRef.current = gain;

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
          if (runId === runIdRef.current && statusRef.current === "speaking") {
            setStatusSynced("idle");
          }
        };

        updateMessage(messageId, { voiceSource: source });
        setStatusSynced("speaking");
        src.start(0);
      } catch (err) {
        if (isAbortError(err, signal) || runId !== runIdRef.current) return;
        if (isMuted()) {
          updateMessage(messageId, { voiceSource: "silent" });
          setStatusSynced("idle");
          return;
        }
        speakWithBrowserFallback({
          runId,
          messageId,
          text,
          mood,
        });
      }
    },
    [
      cancelBrowserSpeech,
      setStatusSynced,
      speakWithBrowserFallback,
      teardownSourceNode,
      updateMessage,
    ]
  );

  const executeTurn = useCallback(
    async (userTurn: { audioBlob: Blob } | { textPrompt: string }) => {
      // Unlock Web Audio synchronously within the user gesture for iOS Safari.
      void unlockAudio();
      const ctxPromise = getUnlockedAudioContext();

      // Mutual exclusion: stop narration & any prior quest work.
      onBeforeStartAudioRef.current();
      clearRecordingInterval();
      setRecordingElapsedMs(0);
      recorderRef.current?.cancel();
      clearSfxTimer();
      abortActiveRequest();
      teardownSourceNode();
      cancelBrowserSpeech();
      setSessionError(null);

      const runId = ++runIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const childText =
        "audioBlob" in userTurn
          ? "🎙️ Voice question"
          : userTurn.textPrompt.trim();

      appendMessage({
        id: createMessageId(),
        role: "child",
        text: childText,
        createdAt: Date.now(),
      });

      setStatusSynced("thinking");

      const context = buildQuestContext();
      const activeIdx = context.activePageIndex;
      const askedPageId = pagesRef.current[activeIdx]?.id;
      const activePageHotspots =
        pagesRef.current[activeIdx]?.analysis?.hotspots ?? [];

      try {
        const result = await runStageCVoiceQuest(context, userTurn, {
          signal: controller.signal,
        });

        if (runId !== runIdRef.current || controller.signal.aborted) return;

        const actionBadges: string[] = [];
        let didJump = false;
        // If the page was turned while waiting, still answer, but don't
        // spotlight or jump: both were meant for the page that was asked about.
        const stillOnAskedPage =
          pagesRef.current[currentPageIndexRef.current]?.id === askedPageId;

        // 1. Page Jump (without closing drawer or cancelling spoken reply)
        if (
          stillOnAskedPage &&
          result.jumpToPageIndex >= 0 &&
          result.jumpToPageIndex !== activeIdx &&
          result.jumpToPageIndex < pagesRef.current.length
        ) {
          didJump = true;
          clearHighlight();
          onJumpToPageRef.current(result.jumpToPageIndex);
          actionBadges.push(`Flipped to Page ${result.jumpToPageIndex + 1}`);
        }

        // 2. SFX Trigger (slightly delayed when flipping pages)
        if (result.triggerSfxTag !== "none") {
          const sfxBadge = formatSfxBadge(result.triggerSfxTag);
          if (sfxBadge) actionBadges.push(sfxBadge);

          if (didJump) {
            clearSfxTimer();
            const tag = result.triggerSfxTag;
            sfxTimerRef.current = window.setTimeout(() => {
              sfxTimerRef.current = null;
              if (runId !== runIdRef.current) return;
              void playSfx(tag, { volume: 0.7 });
            }, PAGE_FLIP_SFX_DELAY_MS);
          } else {
            void playSfx(result.triggerSfxTag, { volume: 0.7 });
          }
        }

        // 3. Hotspot Pulse (only on the current page if no jump occurred)
        if (stillOnAskedPage && result.highlightHotspotId && !didJump) {
          const matchedHotspot = activePageHotspots.find(
            (h) => h.id === result.highlightHotspotId
          );
          if (matchedHotspot) {
            clearHighlightTimer();
            setHighlightedHotspotId(matchedHotspot.id);
            highlightTimerRef.current = window.setTimeout(() => {
              highlightTimerRef.current = null;
              setHighlightedHotspotId("");
            }, HIGHLIGHT_DURATION_MS);
            actionBadges.push(`Spotlighted ${matchedHotspot.label}`);
          }
        }

        const guideMessageId = createMessageId();
        appendMessage({
          id: guideMessageId,
          role: "guide",
          text: result.replyText,
          speakerName: result.speakerName || "Story Guide",
          mood: result.mood,
          actionBadges,
          voiceSource: isMuted() ? "silent" : undefined,
          rawResult: result,
          createdAt: Date.now(),
        });

        // After a jump the ref still holds the old index, so read the target.
        const replyPage =
          pagesRef.current[didJump ? result.jumpToPageIndex : currentPageIndexRef.current];
        setSessionChoices(
          replyPage
            ? { pageId: replyPage.id, choices: result.followUpChoices.slice(0, 2) }
            : null
        );

        await speakGuideReply({
          runId,
          signal: controller.signal,
          messageId: guideMessageId,
          text: result.replyText,
          speakerName: result.speakerName || "Story Guide",
          mood: result.mood,
          ctxPromise,
        });
      } catch (err) {
        if (isAbortError(err, controller.signal) || runId !== runIdRef.current) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : "The story guide couldn't hear that just now.";
        const friendly =
          err instanceof AppCheckTokenError
            ? msg
            : msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")
            ? "The story guide is catching its breath — please try again in a moment."
            : msg.toLowerCase().includes("offline") ||
                (typeof navigator !== "undefined" && !navigator.onLine)
              ? "You're offline right now. Reconnect to ask the story guide!"
              : "Couldn't reach the story guide. Please try again or tap a prompt!";
        setSessionError(friendly);
        setStatusSynced("error");
      }
    },
    [
      abortActiveRequest,
      appendMessage,
      buildQuestContext,
      cancelBrowserSpeech,
      clearHighlight,
      clearHighlightTimer,
      clearRecordingInterval,
      clearSfxTimer,
      setSessionChoices,
      setSessionError,
      setStatusSynced,
      speakGuideReply,
      teardownSourceNode,
    ]
  );

  const submitVoiceBlob = useCallback(
    async (blob: Blob) => {
      await executeTurn({ audioBlob: blob });
    },
    [executeTurn]
  );

  const submitTextPrompt = useCallback(
    async (prompt: string) => {
      const cleaned = prompt.trim();
      if (!cleaned) return;
      primeSpeechSynthesis();
      await executeTurn({ textPrompt: cleaned });
    },
    [executeTurn]
  );

  const stopRecordingAndSubmit = useCallback(async () => {
    void unlockAudio();
    if (statusRef.current !== "recording") return;
    primeSpeechSynthesis();

    clearRecordingInterval();
    const recorder = getRecorder();
    try {
      const { blob } = await recorder.stop();
      setRecordingElapsedMs(0);
      await executeTurn({ audioBlob: blob });
    } catch (err) {
      setRecordingElapsedMs(0);
      if (err instanceof VoiceRecorderError && err.code === "aborted") {
        // Whatever cancelled the recording may already own the status.
        if (statusRef.current === "recording") setStatusSynced("idle");
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : "Could not finish recording. Please try again.";
      setSessionError(message);
      setStatusSynced("error");
    }
  }, [
    clearRecordingInterval,
    executeTurn,
    getRecorder,
    setSessionError,
    setStatusSynced,
  ]);

  useEffect(() => {
    autoStopHandlerRef.current = () => {
      void stopRecordingAndSubmit();
    };
  }, [stopRecordingAndSubmit]);

  const startRecording = useCallback(async () => {
    void unlockAudio();
    primeSpeechSynthesis();
    onBeforeStartAudioRef.current();
    abortActiveRequest();
    clearSfxTimer();
    teardownSourceNode();
    cancelBrowserSpeech();
    setSessionError(null);
    const runId = ++runIdRef.current;
    if (statusRef.current !== "recording") setStatusSynced("idle");

    if (!micSupported) {
      setSessionError(
        "Voice recording isn't available here — tap a question or type below!"
      );
      setStatusSynced("error");
      return;
    }

    const recorder = getRecorder();
    try {
      await recorder.start({
        maxDurationMs: DEFAULT_MAX_RECORDING_MS,
        onAutoStop: () => autoStopHandlerRef.current?.(),
        onError: (err) => {
          if (runId !== runIdRef.current) return;
          // Invalidate this startRecording() run so it cannot overwrite "error"
          // with "recording" if it resumes after the interruption fires.
          runIdRef.current += 1;
          clearRecordingInterval();
          setRecordingElapsedMs(0);
          setSessionError(err.message);
          setStatusSynced("error");
        },
      });
      if (runId !== runIdRef.current) return;
      clearRecordingInterval();
      recordingStartAtRef.current = Date.now();
      setRecordingElapsedMs(0);
      setStatusSynced("recording");
      recordingIntervalRef.current = window.setInterval(() => {
        const elapsed = Math.min(
          DEFAULT_MAX_RECORDING_MS,
          Date.now() - recordingStartAtRef.current
        );
        setRecordingElapsedMs(elapsed);
      }, RECORDING_TICK_MS);
    } catch (err) {
      // Superseded (new question, narration, drawer closed): leave status alone.
      if (runId !== runIdRef.current) return;
      clearRecordingInterval();
      setRecordingElapsedMs(0);
      if (err instanceof VoiceRecorderError && err.code === "aborted") {
        setStatusSynced("idle");
        return;
      }
      const message =
        err instanceof VoiceRecorderError
          ? err.message
          : "Could not access microphone — tap a question or type below!";
      setSessionError(message);
      setStatusSynced("error");
    }
  }, [
    abortActiveRequest,
    cancelBrowserSpeech,
    clearRecordingInterval,
    clearSfxTimer,
    getRecorder,
    micSupported,
    setSessionError,
    setStatusSynced,
    teardownSourceNode,
  ]);

  const cancelRecording = useCallback(() => {
    clearRecordingInterval();
    setRecordingElapsedMs(0);
    recorderRef.current?.cancel();
    if (statusRef.current === "recording") {
      setStatusSynced("idle");
    }
  }, [clearRecordingInterval, setStatusSynced]);

  const replayMessage = useCallback(
    async (msg: QuestMessage) => {
      if (msg.role !== "guide" || !msg.text.trim()) return;
      void unlockAudio();
      primeSpeechSynthesis();
      const ctxPromise = getUnlockedAudioContext();

      onBeforeStartAudioRef.current();
      clearRecordingInterval();
      setRecordingElapsedMs(0);
      recorderRef.current?.cancel();
      clearSfxTimer();
      abortActiveRequest();
      teardownSourceNode();
      cancelBrowserSpeech();
      setSessionError(null);

      if (isMuted()) {
        setSessionError("Sound is muted — turn Sound on to replay the voice.");
        return;
      }

      const runId = ++runIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      setStatusSynced("speaking");

      await speakGuideReply({
        runId,
        signal: controller.signal,
        messageId: msg.id,
        text: msg.text,
        speakerName: msg.speakerName || "Story Guide",
        mood: msg.mood || "warm",
        ctxPromise,
      });
    },
    [
      abortActiveRequest,
      cancelBrowserSpeech,
      clearRecordingInterval,
      clearSfxTimer,
      setSessionError,
      setStatusSynced,
      speakGuideReply,
      teardownSourceNode,
    ]
  );

  const open = useCallback(() => {
    void unlockAudio();
    isOpenRef.current = true;
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    stopAll();
    isOpenRef.current = false;
    setIsOpen(false);
  }, [stopAll]);

  const toggleOpen = useCallback(() => {
    if (isOpenRef.current) {
      close();
    } else {
      open();
    }
  }, [close, open]);

  const dismissError = useCallback(() => {
    setSessionError(null);
    if (statusRef.current === "error") {
      setStatusSynced("idle");
    }
  }, [setSessionError, setStatusSynced]);

  // Stop any in-flight voice quest resources when bookId changes (no synchronous setState).
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      clearRecordingInterval();
      recorderRef.current?.cancel();
      clearSfxTimer();
      clearHighlightTimer();
      abortActiveRequest();
      teardownSourceNode();
      cancelBrowserSpeech();
    };
  }, [
    bookId,
    abortActiveRequest,
    cancelBrowserSpeech,
    clearHighlightTimer,
    clearRecordingInterval,
    clearSfxTimer,
    teardownSourceNode,
  ]);

  // Immediately stop active spoken reply when user toggles global mute on.
  useEffect(() => {
    return subscribeMuteChange((muted) => {
      if (muted && statusRef.current === "speaking") {
        stopAudio();
      }
    });
  }, [stopAudio]);

  const messages = session.bookId === bookId ? session.messages : [];
  const followUp = session.bookId === bookId ? session.followUp : null;
  const errorMessage = session.bookId === bookId ? session.errorMessage : null;

  const activePage = pages[currentPageIndex];
  const modelChoices =
    followUp && followUp.pageId === activePage?.id ? followUp.choices : null;
  const starterPrompts = useMemo(
    () => buildStarterPrompts(activePage),
    [activePage]
  );

  const followUpChoices =
    modelChoices && modelChoices.length > 0 ? modelChoices : starterPrompts;

  return {
    isOpen,
    status,
    recordingElapsedMs,
    maxDurationMs: DEFAULT_MAX_RECORDING_MS,
    messages,
    followUpChoices,
    highlightedHotspotId,
    errorMessage,
    micSupported,
    open,
    close,
    toggleOpen,
    startRecording,
    stopRecordingAndSubmit,
    cancelRecording,
    submitVoiceBlob,
    submitTextPrompt,
    replayMessage,
    stopAudio,
    stopAll,
    clearHighlight,
    dismissError,
  };
}
