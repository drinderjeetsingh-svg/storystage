// src/components/player/VoiceQuestDrawer.tsx
import { useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  Loader2,
  Mic,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Volume2,
  X,
} from "lucide-react";
import type {
  QuestMessage,
  VoiceQuestStatus,
} from "../../hooks/useVoiceQuest";

interface VoiceQuestDrawerProps {
  id?: string;
  status: VoiceQuestStatus;
  recordingElapsedMs: number;
  maxDurationMs: number;
  messages: QuestMessage[];
  followUpChoices: string[];
  errorMessage: string | null;
  micSupported: boolean;
  onClose: () => void;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onCancelRecording: () => void;
  onSubmitText: (text: string) => void;
  onReplayMessage: (msg: QuestMessage) => void;
  onStopAudio: () => void;
  onDismissError: () => void;
}

function formatTimer(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function getStatusPill(status: VoiceQuestStatus): {
  label: string;
  className: string;
  dotClassName: string;
} {
  switch (status) {
    case "recording":
      return {
        label: "Listening...",
        className: "bg-rose-100 text-rose-800 ring-1 ring-rose-200",
        dotClassName: "bg-rose-500 animate-pulse",
      };
    case "thinking":
      return {
        label: "Thinking with Gemini...",
        className: "bg-amber-100 text-amber-900 ring-1 ring-amber-200",
        dotClassName: "bg-amber-500 animate-pulse",
      };
    case "speaking":
      return {
        label: "Speaking...",
        className: "bg-indigo-100 text-indigo-800 ring-1 ring-indigo-200",
        dotClassName: "bg-indigo-500 animate-pulse",
      };
    default:
      return {
        label: "Ask the Story",
        className: "bg-[#F3ECE0] text-[#5E5042] ring-1 ring-[#E2D5C0]",
        dotClassName: "bg-emerald-500",
      };
  }
}

function getVoiceSourceLabel(
  source: QuestMessage["voiceSource"]
): { label: string; className: string } | null {
  switch (source) {
    case "gemini":
      return {
        label: "Gemini Voice",
        className: "bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200/70",
      };
    case "kokoro":
      return {
        label: "Soft Local",
        className: "bg-teal-50 text-teal-700 ring-1 ring-teal-200/70",
      };
    case "browser":
      return {
        label: "Browser Voice",
        className: "bg-stone-100 text-stone-600 ring-1 ring-stone-200",
      };
    case "silent":
      return {
        label: "Muted",
        className: "bg-stone-100 text-stone-500 ring-1 ring-stone-200",
      };
    default:
      return null;
  }
}

export function VoiceQuestDrawer({
  id = "voice-quest-drawer",
  status,
  recordingElapsedMs,
  maxDurationMs,
  messages,
  followUpChoices,
  errorMessage,
  micSupported,
  onClose,
  onStartRecording,
  onStopRecording,
  onCancelRecording,
  onSubmitText,
  onReplayMessage,
  onStopAudio,
  onDismissError,
}: VoiceQuestDrawerProps) {
  const [draft, setDraft] = useState("");
  const headingId = useId();
  const inputId = useId();
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const statusPill = getStatusPill(status);
  const isBusy = status === "thinking" || status === "recording";

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [messages.length, status]);

  function handleFormSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const cleaned = draft.trim();
    if (!cleaned || isBusy) return;
    setDraft("");
    onSubmitText(cleaned);
  }

  return (
    <aside
      id={id}
      aria-labelledby={headingId}
      data-no-swipe="true"
      className="story-drawer-in fixed inset-x-0 bottom-0 z-40 flex h-[max(50dvh,19rem)] flex-col overflow-hidden rounded-t-3xl border-t border-x border-[#DFD2BE] bg-[#FFFDF9]/93 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-[#2B241E] shadow-[0_-12px_40px_-14px_rgba(43,36,30,0.34)] backdrop-blur-md md:inset-x-auto md:right-5 md:bottom-5 md:w-[26rem] md:max-w-md md:h-auto md:max-h-[62vh] md:rounded-3xl md:border md:pb-0 md:shadow-[0_24px_60px_-20px_rgba(43,36,30,0.4)]"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#EFE7D9] bg-[#FAF4E9]/85 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 to-amber-500 text-white shadow-xs"
          >
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <h2
            id={headingId}
            className="truncate text-sm font-extrabold tracking-tight text-[#2B241E]"
          >
            Voice Quest
          </h2>
          <span
            role="status"
            aria-live="polite"
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${statusPill.className}`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${statusPill.dotClassName}`}
            />
            <span>{statusPill.label}</span>
          </span>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close Voice Quest"
          className="story-touch-target inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#6B5C4B] transition hover:bg-[#EAE0CE] hover:text-[#2B241E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Mini-Transcript */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3">
        {messages.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[#DFD2BE] bg-[#FAF6EF]/80 px-3.5 py-3 text-center text-xs leading-relaxed text-[#6B5C4B]">
            <p className="font-semibold text-[#4A3F35]">
              Curious about what&apos;s hiding on this page?
            </p>
            <p className="mt-0.5">
              Tap the mic, pick a question chip, or type below — watch the book
              react!
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === "child") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-indigo-600 px-3 py-2 text-xs leading-snug font-semibold text-white shadow-xs">
                    {msg.text}
                  </div>
                </div>
              );
            }

            const voiceBadge = getVoiceSourceLabel(msg.voiceSource);
            return (
              <div key={msg.id} className="flex justify-start">
                <div className="max-w-[92%] space-y-1.5 rounded-2xl rounded-bl-sm border border-[#E7DCC9] bg-white px-3 py-2.5 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-900">
                        {msg.speakerName || "Story Guide"}
                      </span>
                      {voiceBadge && (
                        <span
                          className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[9px] font-bold ${voiceBadge.className}`}
                        >
                          <Volume2 className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>{voiceBadge.label}</span>
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => onReplayMessage(msg)}
                      aria-label={`Replay reply from ${msg.speakerName || "Story Guide"}`}
                      className="story-touch-target inline-flex items-center gap-1 rounded-full bg-[#F3ECE0] px-2 py-0.5 text-[10px] font-bold text-[#5E5042] transition hover:bg-amber-100 hover:text-amber-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500"
                    >
                      <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                      <span>Replay</span>
                    </button>
                  </div>

                  <p className="text-xs leading-relaxed text-[#2B241E]">
                    {msg.text}
                  </p>

                  {msg.actionBadges && msg.actionBadges.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {msg.actionBadges.map((badge, i) => (
                        <span
                          key={`${msg.id}-badge-${i}`}
                          className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 ring-1 ring-emerald-200/80"
                        >
                          <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>{badge}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}

        {status === "thinking" && (
          <div className="flex justify-start">
            <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-sm border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs font-semibold text-amber-900">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
              <span>Listening closely &amp; thinking...</span>
            </div>
          </div>
        )}

        <div ref={scrollEndRef} />
      </div>

      {/* Inline Error Bar */}
      {errorMessage && (
        <div
          role="alert"
          className="mx-3 mb-2 flex shrink-0 items-start gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-800"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
          <span className="min-w-0 flex-1">{errorMessage}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label="Dismiss error"
            className="rounded-full p-0.5 text-rose-600 transition hover:bg-rose-200/60"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Interactive Controls Footer */}
      <div className="shrink-0 space-y-2 border-t border-[#EFE7D9] bg-[#FAF5EC]/90 px-3.5 py-2.5">
        {/* Tappable Starter / Follow-up Chips */}
        {followUpChoices.length > 0 && (
          <div
            aria-label="Suggested story questions"
            // One swipeable row on phones, so the conversation keeps its height.
            className="flex gap-1.5 overflow-x-auto pb-0.5 md:flex-wrap md:overflow-visible md:pb-0"
          >
            {followUpChoices.map((choice) => (
              <button
                key={choice}
                type="button"
                disabled={isBusy}
                onClick={() => onSubmitText(choice)}
                className="story-touch-target inline-flex max-w-full shrink-0 items-center gap-1 rounded-full border border-amber-200/90 bg-white px-2.5 py-1 text-left text-[11px] font-semibold text-[#3C3228] shadow-2xs transition hover:border-amber-400 hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-amber-500"
              >
                <Sparkles
                  className="h-3 w-3 shrink-0 text-amber-500"
                  aria-hidden="true"
                />
                <span className="truncate">{choice}</span>
              </button>
            ))}
          </div>
        )}

        {/* Primary Tap-to-Talk Control */}
        <div className="flex items-center gap-2">
          {status === "recording" ? (
            <>
              <button
                type="button"
                onClick={onStopRecording}
                className="story-touch-target inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-rose-600 px-4 py-2 text-xs font-extrabold text-white shadow-sm ring-4 ring-rose-300/60 transition hover:bg-rose-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-600"
              >
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 animate-pulse rounded-full bg-white"
                />
                <span>Tap to Send</span>
                <span className="tabular-nums opacity-95">
                  {formatTimer(recordingElapsedMs)} / {formatTimer(maxDurationMs)}
                </span>
              </button>
              <button
                type="button"
                onClick={onCancelRecording}
                aria-label="Cancel recording"
                className="story-touch-target inline-flex items-center justify-center rounded-full border border-[#DFD2BE] bg-white px-3 py-2 text-xs font-bold text-[#5E5042] transition hover:bg-[#F3ECE0]"
              >
                Cancel
              </button>
            </>
          ) : status === "speaking" ? (
            <>
              <button
                type="button"
                onClick={onStopAudio}
                className="story-touch-target inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-xs font-extrabold text-white shadow-sm transition hover:bg-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                <span>Stop Speaking</span>
              </button>
              <button
                type="button"
                onClick={onStartRecording}
                disabled={!micSupported}
                aria-label="Ask another voice question"
                className="story-touch-target inline-flex items-center justify-center gap-1 rounded-full border border-[#DFD2BE] bg-white px-3 py-2 text-xs font-bold text-[#3C3228] transition hover:bg-[#F3ECE0] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Ask</span>
              </button>
            </>
          ) : status === "thinking" ? (
            <button
              type="button"
              disabled
              className="story-touch-target inline-flex flex-1 cursor-not-allowed items-center justify-center gap-2 rounded-full bg-amber-500/85 px-4 py-2 text-xs font-extrabold text-white shadow-xs"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              <span>Thinking with Gemini...</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onStartRecording}
              disabled={!micSupported}
              aria-describedby={!micSupported ? `${inputId}-mic-hint` : undefined}
              className="story-touch-target inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-gradient-to-r from-indigo-600 to-amber-600 px-4 py-2 text-xs font-extrabold text-white shadow-sm transition hover:brightness-105 disabled:cursor-not-allowed disabled:from-stone-400 disabled:to-stone-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
              <span>Tap to Ask</span>
            </button>
          )}
        </div>

        {!micSupported && (
          <p
            id={`${inputId}-mic-hint`}
            className="text-[10px] font-medium text-[#7A6B5B]"
          >
            Microphone isn&apos;t supported in this browser — tap a chip or type
            below.
          </p>
        )}

        {/* Always-Available Text Input Fallback */}
        <form onSubmit={handleFormSubmit} className="flex items-center gap-1.5">
          <label htmlFor={inputId} className="sr-only">
            Or type a question for the story guide
          </label>
          <input
            id={inputId}
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Or type a question..."
            disabled={isBusy}
            autoComplete="off"
            className="min-w-0 flex-1 rounded-full border border-[#DFD2BE] bg-white px-3.5 py-1.5 text-xs text-[#2B241E] placeholder:text-[#9A8A76] focus:border-indigo-400 focus:ring-2 focus:ring-indigo-200 focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={isBusy || !draft.trim()}
            aria-label="Send question"
            className="story-touch-target inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-600 text-white shadow-xs transition hover:bg-amber-700 disabled:cursor-not-allowed disabled:bg-[#D5C7B2] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </form>
      </div>
    </aside>
  );
}
