// src/components/player/StoryPlayerView.tsx
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Headphones,
  Loader2,
  Maximize2,
  Mic,
  Minimize2,
  Sparkles,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  isMuted,
  playPageFlip,
  playSfx,
  setMuted,
  unlockAudio,
} from "../../lib/audioEngine";
import {
  getBookWithOrderedPages,
  type BookRecord,
  type PageRecord,
} from "../../lib/db";
import { HotspotStage } from "./HotspotStage";

interface StoryPlayerViewProps {
  bookId: string;
  initialPageIndex?: number;
  backTarget?: "review" | "bookshelf";
  onExitToReview: () => void;
  onExitToBookshelf: () => void;
}

interface FlipState {
  direction: "next" | "prev";
  seq: number;
}

const SWIPE_THRESHOLD_PX = 55;

export function StoryPlayerView({
  bookId,
  initialPageIndex = 0,
  backTarget = "review",
  onExitToReview,
  onExitToBookshelf,
}: StoryPlayerViewProps) {
  const [book, setBook] = useState<BookRecord | null>(null);
  const [pages, setPages] = useState<PageRecord[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [flipState, setFlipState] = useState<FlipState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showHints, setShowHints] = useState(true);
  const [muted, setMutedState] = useState<boolean>(() => isMuted());
  const [captionExpanded, setCaptionExpanded] = useState(true);
  const [canFullscreen] = useState<boolean>(
    () => typeof document !== "undefined" && Boolean(document.fullscreenEnabled)
  );
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== "undefined" && Boolean(document.fullscreenElement)
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ambientTimerRef = useRef<number | null>(null);
  const flipSeqRef = useRef(0);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const handleExit = useCallback(() => {
    if (backTarget === "bookshelf") {
      onExitToBookshelf();
    } else {
      onExitToReview();
    }
  }, [backTarget, onExitToBookshelf, onExitToReview]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const bundle = await getBookWithOrderedPages(bookId);
        if (cancelled) return;
        if (!bundle) {
          setError("This book could not be found in local storage.");
          setBook(null);
          setPages([]);
          return;
        }
        const clampedStart = Math.max(
          0,
          Math.min(initialPageIndex, Math.max(0, bundle.pages.length - 1))
        );
        setBook(bundle.book);
        setPages(bundle.pages);
        setCurrentIndex(clampedStart);
        setFlipState(null);
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load book.");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bookId, initialPageIndex]);

  useEffect(() => {
    return () => {
      if (ambientTimerRef.current !== null) {
        window.clearTimeout(ambientTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!canFullscreen) return;
    function onFullscreenChange() {
      setIsFullscreen(Boolean(document.fullscreenElement));
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [canFullscreen]);

  const goToPage = useCallback(
    (nextIndex: number) => {
      if (pages.length === 0) return;
      const clamped = Math.max(0, Math.min(pages.length - 1, nextIndex));
      if (clamped === currentIndex) return;

      const direction: "next" | "prev" = clamped > currentIndex ? "next" : "prev";
      flipSeqRef.current += 1;

      void unlockAudio();
      void playPageFlip();

      setCurrentIndex(clamped);
      setFlipState({ direction, seq: flipSeqRef.current });

      if (ambientTimerRef.current !== null) {
        window.clearTimeout(ambientTimerRef.current);
        ambientTimerRef.current = null;
      }

      const ambientTag = pages[clamped]?.analysis?.segments[0]?.ambientSfxTag;
      if (ambientTag && ambientTag !== "none") {
        ambientTimerRef.current = window.setTimeout(() => {
          ambientTimerRef.current = null;
          void playSfx(ambientTag, { volume: 0.25 });
        }, 430);
      }
    },
    [currentIndex, pages]
  );

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.key === "ArrowRight") {
        e.preventDefault();
        goToPage(currentIndex + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToPage(currentIndex - 1);
      } else if (e.key === "Escape") {
        if (document.fullscreenElement) {
          return;
        }
        e.preventDefault();
        handleExit();
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [currentIndex, goToPage, handleExit]);

  function handleToggleMute() {
    const nextMuted = !muted;
    setMuted(nextMuted);
    setMutedState(nextMuted);
    if (!nextMuted) {
      void unlockAudio();
      void playSfx("ambient_sparkle", { volume: 0.3 });
    } else if (ambientTimerRef.current !== null) {
      window.clearTimeout(ambientTimerRef.current);
      ambientTimerRef.current = null;
    }
  }

  async function handleToggleFullscreen() {
    if (!canFullscreen) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (containerRef.current?.requestFullscreen) {
        await containerRef.current.requestFullscreen();
      }
    } catch {
      // Gracefully ignore fullscreen rejections
    }
  }

  function handleTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (e.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, [data-hotspot], [data-no-swipe]")) {
      touchStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleTouchEnd(e: React.TouchEvent<HTMLDivElement>) {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || e.changedTouches.length === 0) return;

    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;

    if (Math.abs(dx) > SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) * 1.25) {
      if (dx < 0) {
        goToPage(currentIndex + 1);
      } else {
        goToPage(currentIndex - 1);
      }
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F4ECDF] text-[#4A3F35]">
        <div className="inline-flex items-center gap-2 rounded-full bg-[#FFFDF9] px-5 py-2.5 text-sm font-semibold shadow-sm ring-1 ring-[#E2D5C0]">
          <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
          <span>Opening your storybook...</span>
        </div>
      </div>
    );
  }

  if (!book || pages.length === 0) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[#F4ECDF] px-4 text-center">
        <p className="max-w-md rounded-2xl border border-rose-200 bg-rose-50 px-5 py-3 text-sm font-medium text-rose-800">
          {error ?? "This book has no pages to play yet."}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onExitToReview}
            className="inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-2 text-sm font-semibold text-[#3C3228] ring-1 ring-[#DFD2BE] hover:bg-[#FAF6EF]"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to Review</span>
          </button>
          <button
            type="button"
            onClick={onExitToBookshelf}
            className="inline-flex items-center gap-1.5 rounded-full bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-700"
          >
            <span>Bookshelf</span>
          </button>
        </div>
      </div>
    );
  }

  const activePage = pages[currentIndex];
  const segments = activePage.analysis?.segments ?? [];
  const visualSummary = activePage.analysis?.visualSummary ?? "";
  const isFirst = currentIndex === 0;
  const isLast = currentIndex === pages.length - 1;
  const flipClass =
    flipState?.direction === "next"
      ? "story-flip-next"
      : flipState?.direction === "prev"
        ? "story-flip-prev"
        : "";

  return (
    <div
      ref={containerRef}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      className="flex min-h-screen flex-col bg-gradient-to-b from-[#F5ECDE] via-[#FAF5EC] to-[#EDE2CF] text-[#2B241E]"
    >
      {/* Top Floating Toolbar */}
      <header className="sticky top-0 z-30 flex items-center justify-between gap-2 px-3 pt-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2 rounded-full border border-[#E2D5C0] bg-[#FFFDF9]/90 p-1 pr-3 shadow-sm backdrop-blur-md">
          <button
            type="button"
            onClick={handleExit}
            aria-label={backTarget === "bookshelf" ? "Back to Bookshelf" : "Back to Review"}
            className="story-touch-target inline-flex items-center gap-1 rounded-full bg-[#F3ECE0] px-3 py-1.5 text-xs font-bold text-[#3C3228] transition hover:bg-[#E7DCC9]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">
              {backTarget === "bookshelf" ? "Shelf" : "Review"}
            </span>
          </button>

          <span className="max-w-[34vw] truncate text-xs font-extrabold text-[#2B241E] sm:max-w-[260px] sm:text-sm">
            {book.title}
          </span>

          <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
            Page {currentIndex + 1} of {pages.length}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[#E2D5C0] bg-[#FFFDF9]/90 p-1 shadow-sm backdrop-blur-md">
          <button
            type="button"
            onClick={() => {
              void unlockAudio();
              setShowHints((v) => !v);
            }}
            aria-pressed={showHints}
            className={`story-touch-target inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold transition ${
              showHints
                ? "bg-amber-500 text-white shadow-xs hover:bg-amber-600"
                : "text-[#5E5042] hover:bg-[#F3ECE0]"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Magic Hints</span>
          </button>

          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={muted ? "Unmute sound effects" : "Mute sound effects"}
            aria-pressed={muted}
            className={`story-touch-target inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-bold transition ${
              muted
                ? "bg-[#EFE8DC] text-[#7A6B5B] hover:bg-[#E5DAC7]"
                : "bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
            }`}
          >
            {muted ? (
              <VolumeX className="h-4 w-4" />
            ) : (
              <Volume2 className="h-4 w-4" />
            )}
            <span className="hidden md:inline">{muted ? "Muted" : "Sound"}</span>
          </button>

          {canFullscreen && (
            <button
              type="button"
              onClick={() => void handleToggleFullscreen()}
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              className="story-touch-target inline-flex items-center justify-center rounded-full p-1.5 text-[#5E5042] transition hover:bg-[#F3ECE0]"
            >
              {isFullscreen ? (
                <Minimize2 className="h-4 w-4" />
              ) : (
                <Maximize2 className="h-4 w-4" />
              )}
            </button>
          )}
        </div>
      </header>

      {/* Center 3D Flip Stage */}
      <main className="relative flex flex-1 flex-col items-center justify-center px-2 py-4 sm:px-6">
        <div className="relative flex w-full max-w-6xl items-center justify-center gap-2 sm:gap-5">
          {/* Left Page Turn */}
          <button
            type="button"
            onClick={() => goToPage(currentIndex - 1)}
            disabled={isFirst}
            aria-label="Previous page"
            className="story-touch-target z-20 hidden h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#DFD2BE] bg-[#FFFDF9]/92 text-[#3C3228] shadow-md transition hover:scale-105 hover:bg-white disabled:cursor-not-allowed disabled:opacity-30 sm:inline-flex"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="story-stage-perspective flex min-w-0 flex-1 items-center justify-center">
            <div
              key={`${activePage.id}-${flipState?.seq ?? 0}`}
              className={`max-w-full ${flipClass}`}
            >
              <HotspotStage
                page={activePage}
                pageNumber={currentIndex + 1}
                showHints={showHints}
                maxHeightClassName={
                  captionExpanded
                    ? "max-h-[54vh] sm:max-h-[60vh]"
                    : "max-h-[68vh] sm:max-h-[76vh]"
                }
              />
            </div>
          </div>

          {/* Right Page Turn */}
          <button
            type="button"
            onClick={() => goToPage(currentIndex + 1)}
            disabled={isLast}
            aria-label="Next page"
            className="story-touch-target z-20 hidden h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#DFD2BE] bg-[#FFFDF9]/92 text-[#3C3228] shadow-md transition hover:scale-105 hover:bg-white disabled:cursor-not-allowed disabled:opacity-30 sm:inline-flex"
          >
            <ChevronRight className="h-6 w-6" />
          </button>
        </div>

        {/* Mobile Page Turn Buttons + Dot Scrubber */}
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => goToPage(currentIndex - 1)}
            disabled={isFirst}
            aria-label="Previous page"
            className="story-touch-target inline-flex h-9 w-9 items-center justify-center rounded-full border border-[#DFD2BE] bg-[#FFFDF9] text-[#3C3228] shadow-xs disabled:opacity-30 sm:hidden"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>

          <nav
            aria-label="Page selector"
            data-no-swipe="true"
            className="flex max-w-[70vw] items-center gap-1.5 overflow-x-auto rounded-full border border-[#E2D5C0] bg-[#FFFDF9]/90 px-3 py-1.5 shadow-xs backdrop-blur-xs"
          >
            {pages.map((p, idx) => {
              const active = idx === currentIndex;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => goToPage(idx)}
                  aria-label={`Go to page ${idx + 1}`}
                  aria-current={active ? "page" : undefined}
                  className={`story-touch-target h-2.5 rounded-full transition-all ${
                    active
                      ? "w-6 bg-amber-600"
                      : "w-2.5 bg-[#D5C7B2] hover:bg-amber-400"
                  }`}
                />
              );
            })}
          </nav>

          <button
            type="button"
            onClick={() => goToPage(currentIndex + 1)}
            disabled={isLast}
            aria-label="Next page"
            className="story-touch-target inline-flex h-9 w-9 items-center justify-center rounded-full border border-[#DFD2BE] bg-[#FFFDF9] text-[#3C3228] shadow-xs disabled:opacity-30 sm:hidden"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>
      </main>

      {/* Bottom Collapsible Story Caption Bar */}
      <footer
        data-no-swipe="true"
        className="mx-auto w-full max-w-4xl px-3 pb-3 sm:px-5 sm:pb-4"
      >
        <div className="overflow-hidden rounded-3xl border border-[#E2D5C0] bg-[#FFFDF9]/95 shadow-lg backdrop-blur-md">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
            <button
              type="button"
              onClick={() => setCaptionExpanded((v) => !v)}
              aria-expanded={captionExpanded}
              className="story-touch-target inline-flex items-center gap-2 text-xs font-extrabold tracking-wide text-[#4A3F35] uppercase hover:text-amber-800"
            >
              <span>Story Text</span>
              {captionExpanded ? (
                <ChevronDown className="h-4 w-4 text-[#8C7B66]" />
              ) : (
                <ChevronUp className="h-4 w-4 text-[#8C7B66]" />
              )}
            </button>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-full bg-[#F2EBE0] px-3 py-1 text-[11px] font-semibold text-[#7A6B5B]"
              >
                <Headphones className="h-3.5 w-3.5" />
                <span>Read Aloud</span>
                <span className="rounded-full bg-white/85 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-amber-800 uppercase">
                  Day 4
                </span>
              </button>

              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-full bg-[#F2EBE0] px-3 py-1 text-[11px] font-semibold text-[#7A6B5B]"
              >
                <Mic className="h-3.5 w-3.5" />
                <span>Voice Quest</span>
                <span className="rounded-full bg-white/85 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-amber-800 uppercase">
                  Day 5
                </span>
              </button>
            </div>
          </div>

          {captionExpanded && (
            <div className="max-h-36 space-y-2 overflow-y-auto border-t border-[#EFE7D9] px-4 py-3 text-sm leading-relaxed">
              {segments.length > 0 ? (
                segments.map((seg, idx) => (
                  <p key={idx} className="text-[#2B241E]">
                    {seg.speakerRole === "character" && (
                      <span className="mr-2 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 align-middle text-[11px] font-bold text-amber-900">
                        {seg.speakerName || "Character"}
                      </span>
                    )}
                    <span
                      className={
                        seg.speakerRole === "character" ? "font-medium" : ""
                      }
                    >
                      {seg.text}
                    </span>
                  </p>
                ))
              ) : visualSummary ? (
                <p className="italic text-[#5E5042]">{visualSummary}</p>
              ) : (
                <p className="italic text-[#8C7B66]">
                  Tap the picture to discover interactive surprises on this page.
                </p>
              )}
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}
