// src/components/BookReviewView.tsx
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  Volume2,
  Wand2,
} from "lucide-react";
import {
  getActiveRetry,
  rerunAutoOrderForBook,
  retrySinglePageAnalysis,
} from "../lib/bookPipeline";
import {
  getBookWithOrderedPages,
  updateManualBookOrder,
  type BookRecord,
  type PageRecord,
} from "../lib/db";
import type { HotspotItem } from "../lib/schemas";
import { BlobImage } from "./BlobImage";

interface BookReviewViewProps {
  bookId: string;
  onBack: () => void;
  onPlayStory: (pageIndex: number) => void;
}

const NOTE_LABELS: Record<
  BookRecord["notesForParent"][number]["issue"],
  string
> = {
  missing_neighbor: "Missing page",
  possible_duplicate: "Possible duplicate",
  low_confidence: "Low confidence",
  unnumbered: "Unnumbered page",
};

const MOOD_COLORS: Record<string, string> = {
  calm: "bg-sky-50 text-sky-800 border-sky-200",
  warm: "bg-amber-50 text-amber-800 border-amber-200",
  playful: "bg-emerald-50 text-emerald-800 border-emerald-200",
  excited: "bg-orange-50 text-orange-800 border-orange-200",
  suspenseful: "bg-indigo-50 text-indigo-800 border-indigo-200",
  gentle: "bg-rose-50 text-rose-800 border-rose-200",
};

export function BookReviewView({ bookId, onBack, onPlayStory }: BookReviewViewProps) {
  const [book, setBook] = useState<BookRecord | null>(null);
  const [pages, setPages] = useState<PageRecord[]>([]);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [selectedHotspotState, setSelectedHotspotState] = useState<{
    pageId: string;
    hotspot: HotspotItem;
  } | null>(null);
  const [showHotspots, setShowHotspots] = useState(true);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleSavedRef = useRef(false);
  const [isResorting, setIsResorting] = useState(false);
  const [retryingPageId, setRetryingPageId] = useState<string | null>(null);
  const [draggedPageId, setDraggedPageId] = useState<string | null>(null);
  const [dragOverPageId, setDragOverPageId] = useState<string | null>(null);

  const refreshBook = useCallback(async () => {
    setError(null);
    try {
      const bundle = await getBookWithOrderedPages(bookId);
      if (!bundle) {
        setError("This book could not be found in local storage.");
        setBook(null);
        setPages([]);
        return;
      }
      setBook(bundle.book);
      setTitleDraft(bundle.book.title);
      setPages(bundle.pages);
      setActivePageId((prev) =>
        prev && bundle.pages.some((p) => p.id === prev)
          ? prev
          : bundle.pages[0]?.id ?? null
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load book.");
    } finally {
      setLoading(false);
    }
  }, [bookId]);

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
        setBook(bundle.book);
        setTitleDraft(bundle.book.title);
        setPages(bundle.pages);
        setActivePageId((prev) =>
          prev && bundle.pages.some((p) => p.id === prev)
            ? prev
            : bundle.pages[0]?.id ?? null
        );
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
  }, [bookId]);

  // A retry started before this view was reopened is still running: reload
  // when it settles.
  const analyzingIds = pages
    .filter((p) => p.status === "analyzing")
    .map((p) => p.id)
    .join();
  useEffect(() => {
    // The view that started a retry refreshes by itself.
    if (!analyzingIds || retryingPageId) return;
    const running = analyzingIds
      .split(",")
      .flatMap((id) => getActiveRetry(id) ?? []);
    if (running.length === 0) return;

    let cancelled = false;
    void Promise.allSettled(running).then(() => {
      if (!cancelled) void refreshBook();
    });
    return () => {
      cancelled = true;
    };
  }, [analyzingIds, retryingPageId, refreshBook]);

  const activePage = pages.find((p) => p.id === activePageId) ?? pages[0] ?? null;
  const selectedHotspot =
    activePage && selectedHotspotState?.pageId === activePage.id
      ? selectedHotspotState.hotspot
      : null;
  const activeIndex = activePage
    ? pages.findIndex((p) => p.id === activePage.id)
    : -1;
  const readyCount = pages.filter((p) => p.status === "ready").length;

  async function saveTitle() {
    if (!book || titleSavedRef.current) return;
    titleSavedRef.current = true;
    const trimmed = titleDraft.trim();
    setIsEditingTitle(false);
    if (!trimmed || trimmed === book.title) {
      setTitleDraft(book.title);
      return;
    }

    try {
      await updateManualBookOrder(book.id, null, trimmed);
      setBook((prev) =>
        prev ? { ...prev, title: trimmed, updatedAt: Date.now() } : prev
      );
      setStatusMessage("Title saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save title.");
    }
  }

  async function persistPageOrder(nextPages: PageRecord[]) {
    if (!book) return;
    setPages(nextPages);
    const nextIds = nextPages.map((p) => p.id);
    setBook((prev) =>
      prev
        ? { ...prev, orderedPageIds: nextIds, orderingConfidence: 0, updatedAt: Date.now() }
        : prev
    );
    try {
      await updateManualBookOrder(book.id, nextIds);
      setStatusMessage("Page order saved locally.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save page order.");
      await refreshBook();
    }
  }

  async function movePageByOffset(pageId: string, delta: -1 | 1) {
    const idx = pages.findIndex((p) => p.id === pageId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= pages.length) return;
    const next = [...pages];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    await persistPageOrder(next);
  }

  async function handleDropPage(targetPageId: string) {
    setDragOverPageId(null);
    if (!draggedPageId || draggedPageId === targetPageId) {
      setDraggedPageId(null);
      return;
    }
    const fromIdx = pages.findIndex((p) => p.id === draggedPageId);
    const toIdx = pages.findIndex((p) => p.id === targetPageId);
    setDraggedPageId(null);
    if (fromIdx < 0 || toIdx < 0) return;

    const next = [...pages];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await persistPageOrder(next);
  }

  async function handleResort() {
    if (!book || isResorting) return;
    setIsResorting(true);
    setError(null);
    setStatusMessage(null);
    try {
      const result = await rerunAutoOrderForBook(book.id);
      if (!result) {
        setStatusMessage("Need at least 2 analyzed pages to auto-sort.");
        return;
      }
      await refreshBook();
      setStatusMessage(
        `Pages re-sorted (${Math.round(result.orderingConfidence * 100)}% confidence).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Auto-sort failed.");
    } finally {
      setIsResorting(false);
    }
  }

  async function handleRetryPage(pageId: string) {
    if (!book || retryingPageId) return;
    setRetryingPageId(pageId);
    setError(null);
    setStatusMessage(null);
    setPages((prev) =>
      prev.map((p) =>
        p.id === pageId ? { ...p, status: "analyzing", errorMessage: undefined } : p
      )
    );
    try {
      await retrySinglePageAnalysis(book.id, pageId);
      await refreshBook();
      setSelectedHotspotState(null);
      setStatusMessage("Page analysis refreshed.");
    } catch (err) {
      await refreshBook();
      setError(err instanceof Error ? err.message : "Could not analyze this page.");
    } finally {
      setRetryingPageId(null);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[45vh] items-center justify-center">
        <div className="inline-flex items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-medium text-[#6B5D4F] shadow-xs ring-1 ring-[#E5DAC7]">
          <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
          <span>Opening book from this device...</span>
        </div>
      </div>
    );
  }

  if (!book) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-2 text-sm font-semibold text-[#4A3F35] ring-1 ring-[#E5DAC7] hover:bg-[#F3ECE0]"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Back to Bookshelf</span>
        </button>
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          {error ?? "Book not found."}
        </div>
      </div>
    );
  }

  const confidencePct = Math.round(book.orderingConfidence * 100);

  return (
    <div className="space-y-6">
      {/* Top Bar */}
      <header className="rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-4 shadow-xs sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#E5DAC7] bg-[#FAF6EF] px-3.5 py-2 text-xs font-semibold text-[#4A3F35] transition hover:bg-[#F1E9DC]"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Bookshelf</span>
            </button>

            <div className="min-w-0 flex-1">
              {isEditingTitle ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveTitle();
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={() => void saveTitle()}
                    autoFocus
                    className="w-full max-w-md rounded-xl border border-amber-400 bg-white px-3 py-1.5 text-lg font-bold text-[#2B241E] outline-none ring-2 ring-amber-200"
                  />
                  <button
                    type="submit"
                    aria-label="Save title"
                    className="rounded-full bg-amber-600 p-1.5 text-white hover:bg-amber-700"
                  >
                    <Check className="h-4 w-4" />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    titleSavedRef.current = false;
                    setTitleDraft(book.title);
                    setIsEditingTitle(true);
                  }}
                  className="group inline-flex max-w-full items-center gap-2 rounded-xl px-1 py-0.5 text-left hover:bg-[#FAF6EF]"
                >
                  <h1 className="truncate text-xl font-bold text-[#2B241E] sm:text-2xl">
                    {book.title}
                  </h1>
                  <Pencil className="h-4 w-4 shrink-0 text-[#9B8B77] opacity-70 transition group-hover:opacity-100" />
                </button>
              )}

              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#6B5D4F]">
                <span>
                  {pages.length} {pages.length === 1 ? "page" : "pages"} ({readyCount} ready)
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 font-semibold text-amber-900 ring-1 ring-amber-200/80">
                  <Sparkles className="h-3 w-3" />
                  {book.orderingConfidence > 0
                    ? `Order confidence: ${confidencePct}%`
                    : "Manual order"}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleResort()}
              disabled={isResorting || readyCount < 2}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#D8CAB3] bg-white px-4 py-2 text-xs font-semibold text-[#3C3228] transition hover:bg-[#FAF6EF] disabled:opacity-50"
            >
              {isResorting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5 text-amber-700" />
              )}
              <span>Re-sort with Gemini</span>
            </button>

            <button
              type="button"
              onClick={() => onPlayStory(Math.max(0, activeIndex))}
              disabled={pages.length === 0}
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-amber-700 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>Play Story</span>
            </button>
          </div>
        </div>

        {(error || statusMessage) && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {error && (
              <p className="inline-flex items-center gap-1.5 rounded-xl bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-800">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                {error}
              </p>
            )}
            {statusMessage && (
              <p className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800">
                <Check className="h-3.5 w-3.5 shrink-0" />
                {statusMessage}
              </p>
            )}
          </div>
        )}
      </header>

      {/* Parent Notes Banner */}
      {book.notesForParent.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50/90 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-950">
            <AlertTriangle className="h-4 w-4 text-amber-700" />
            <span>Notes for Parent</span>
          </div>
          <ul className="mt-2 space-y-1.5 text-xs text-amber-900">
            {book.notesForParent.map((note, idx) => (
              <li key={`${note.tempPageId}-${idx}`} className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-amber-200/70 px-2 py-0.5 font-semibold text-amber-950">
                  {NOTE_LABELS[note.issue]}
                </span>
                <span>{note.message}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Reorderable Page Strip */}
      <section className="rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-4 shadow-xs sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-[#2B241E]">
            Page Order ({pages.length})
          </h2>
          <p className="text-xs text-[#6B5D4F]">
            Drag pages or use arrow buttons to adjust order. Changes save automatically.
          </p>
        </div>

        <div className="flex gap-3 overflow-x-auto pb-2">
          {pages.map((page, index) => {
            const isSelected = activePage?.id === page.id;
            const isDragTarget = dragOverPageId === page.id;
            const isBusy = retryingPageId === page.id || page.status === "analyzing";
            const hotspotCount = page.analysis?.hotspots.length ?? 0;

            return (
              <div
                key={page.id}
                draggable
                onDragStart={() => setDraggedPageId(page.id)}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (draggedPageId && draggedPageId !== page.id) {
                    setDragOverPageId(page.id);
                  }
                }}
                onDragLeave={() => setDragOverPageId((prev) => (prev === page.id ? null : prev))}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropPage(page.id);
                }}
                onDragEnd={() => {
                  setDraggedPageId(null);
                  setDragOverPageId(null);
                }}
                className={`flex w-36 shrink-0 flex-col rounded-2xl border p-2 transition ${
                  isSelected
                    ? "border-amber-500 bg-amber-50/70 ring-2 ring-amber-200"
                    : isDragTarget
                      ? "border-dashed border-amber-500 bg-amber-50/50"
                      : "border-[#E5DAC7] bg-white hover:border-amber-300"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActivePageId(page.id)}
                  className="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-[#F3ECE0]"
                >
                  <BlobImage
                    blob={page.imageBlob}
                    alt={`Page ${index + 1}`}
                    className="h-full w-full object-contain"
                  />
                  <span className="absolute top-1.5 left-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[#2B241E]/85 px-1.5 text-[11px] font-bold text-white">
                    {index + 1}
                  </span>
                </button>

                <div className="mt-2 flex items-center justify-between gap-1 text-[11px]">
                  <span className="truncate font-semibold capitalize text-[#4A3F35]">
                    {page.analysis?.pageRole ?? "page"}
                  </span>
                  {isBusy ? (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-800">
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      Reading
                    </span>
                  ) : page.status === "error" ? (
                    <span className="rounded-full bg-rose-100 px-1.5 py-0.5 font-semibold text-rose-800">
                      Error
                    </span>
                  ) : page.status === "pending" ? (
                    <span className="whitespace-nowrap rounded-full bg-stone-100 px-1.5 py-0.5 font-semibold text-stone-700">
                      Not read
                    </span>
                  ) : (
                    <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 font-semibold text-emerald-800">
                      Ready
                    </span>
                  )}
                </div>

                <div className="mt-1 flex items-center justify-between text-[11px] text-[#6B5D4F]">
                  <span>{hotspotCount} hotspot{hotspotCount === 1 ? "" : "s"}</span>
                  {page.analysis && page.analysis.detectedPageNumber >= 0 && (
                    <span>p.{page.analysis.detectedPageNumber}</span>
                  )}
                </div>

                {(page.status === "error" || page.status === "pending") && !isBusy && (
                  <button
                    type="button"
                    onClick={() => void handleRetryPage(page.id)}
                    disabled={Boolean(retryingPageId)}
                    className={`mt-2 inline-flex items-center justify-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold text-white disabled:opacity-50 ${
                      page.status === "error"
                        ? "bg-rose-600 hover:bg-rose-700"
                        : "bg-amber-600 hover:bg-amber-700"
                    }`}
                  >
                    <RefreshCw className="h-3 w-3" />
                    {page.status === "error" ? "Retry" : "Read page"}
                  </button>
                )}

                <div className="mt-2 flex items-center justify-between gap-1 border-t border-[#F1E9DC] pt-1.5">
                  <button
                    type="button"
                    onClick={() => void movePageByOffset(page.id, -1)}
                    disabled={index === 0}
                    aria-label={`Move page ${index + 1} left`}
                    className="inline-flex flex-1 items-center justify-center rounded-lg bg-[#FAF6EF] py-1 text-[#4A3F35] transition hover:bg-[#EDE3D2] disabled:opacity-35"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void movePageByOffset(page.id, 1)}
                    disabled={index === pages.length - 1}
                    aria-label={`Move page ${index + 1} right`}
                    className="inline-flex flex-1 items-center justify-center rounded-lg bg-[#FAF6EF] py-1 text-[#4A3F35] transition hover:bg-[#EDE3D2] disabled:opacity-35"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Active Page Inspector */}
      {activePage && (
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Aspect-Ratio-Locked Image & Hotspot Overlays */}
          <div className="rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-4 shadow-xs sm:p-5 lg:col-span-7">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-[#2B241E]">
                  Page {activeIndex + 1} Preview
                </h2>
                <p className="text-xs text-[#6B5D4F]">
                  {activePage.originalFilename} · {activePage.width}×{activePage.height}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowHotspots((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#D8CAB3] bg-white px-3 py-1.5 text-xs font-semibold text-[#3C3228] hover:bg-[#FAF6EF]"
                >
                  {showHotspots ? (
                    <Eye className="h-3.5 w-3.5 text-amber-700" />
                  ) : (
                    <EyeOff className="h-3.5 w-3.5 text-[#7A6B5B]" />
                  )}
                  <span>Show Hotspots</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleRetryPage(activePage.id)}
                  disabled={Boolean(retryingPageId) || activePage.status === "analyzing"}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#D8CAB3] bg-white px-3 py-1.5 text-xs font-semibold text-[#3C3228] hover:bg-[#FAF6EF] disabled:opacity-50"
                >
                  {retryingPageId === activePage.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 text-amber-700" />
                  )}
                  <span>Re-analyze Page</span>
                </button>
              </div>
            </div>

            <div className="flex justify-center rounded-2xl bg-[#F3ECE0]/70 p-3">
              {/* Lock container to exact image aspect ratio (no object-cover) */}
              <div className="relative inline-block overflow-hidden rounded-xl border border-[#DFD2BE] bg-white shadow-sm">
                <BlobImage
                  blob={activePage.imageBlob}
                  alt={`Book page ${activeIndex + 1}`}
                  className="block max-h-[65vh] w-auto"
                />

                {showHotspots &&
                  activePage.analysis?.hotspots.map((h) => {
                    const [ymin, xmin, ymax, xmax] = h.box2d;
                    const isActive = selectedHotspot?.id === h.id;
                    return (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() =>
                          setSelectedHotspotState({ pageId: activePage.id, hotspot: h })
                        }
                        style={{
                          top: `${ymin / 10}%`,
                          left: `${xmin / 10}%`,
                          height: `${(ymax - ymin) / 10}%`,
                          width: `${(xmax - xmin) / 10}%`,
                        }}
                        className={`absolute rounded-lg border-2 text-left transition ${
                          isActive
                            ? "border-amber-600 bg-amber-400/30 ring-2 ring-white"
                            : "border-amber-400 bg-amber-300/20 hover:bg-amber-300/35"
                        }`}
                      >
                        <span className="inline-block max-w-full truncate rounded-br-md bg-amber-600/95 px-1.5 py-0.5 text-[10px] font-bold text-white shadow-xs">
                          {h.label}
                        </span>
                      </button>
                    );
                  })}
              </div>
            </div>

            {/* Inline Hotspot Detail Pill (no window.alert) */}
            {selectedHotspot && (
              <div className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl border border-amber-200 bg-amber-50/90 px-4 py-3 text-xs text-[#3C3228]">
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-600 px-2.5 py-1 font-bold text-white">
                  <Wand2 className="h-3 w-3" />
                  {selectedHotspot.label}
                </span>
                <span className="rounded-full bg-white px-2.5 py-1 font-medium capitalize ring-1 ring-amber-200">
                  {selectedHotspot.category}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 font-medium ring-1 ring-amber-200">
                  <Volume2 className="h-3 w-3 text-amber-700" />
                  {selectedHotspot.sfxTag}
                </span>
                <span className="rounded-full bg-white px-2.5 py-1 font-medium ring-1 ring-amber-200">
                  {selectedHotspot.tapAnimation}
                </span>
                <span className="rounded-full bg-white px-2.5 py-1 font-medium ring-1 ring-amber-200">
                  {Math.round(selectedHotspot.confidence * 100)}% conf
                </span>
                <span className="italic text-[#4A3F35]">
                  &ldquo;{selectedHotspot.spokenReaction}&rdquo;
                </span>
              </div>
            )}
          </div>

          {/* Right Panel: Analysis & Story Segments */}
          <div className="space-y-4 rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-4 shadow-xs sm:p-5 lg:col-span-5">
            {activePage.status === "error" && (
              <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
                <p className="font-semibold">Analysis failed on this page</p>
                <p className="mt-1 text-xs">{activePage.errorMessage}</p>
              </div>
            )}

            {activePage.analysis ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-[#F3ECE0] px-2.5 py-1 text-xs font-semibold capitalize text-[#4A3F35]">
                    {activePage.analysis.pageRole}
                  </span>
                  {activePage.analysis.isTwoPageSpread && (
                    <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-800 ring-1 ring-indigo-200">
                      Two-page spread
                    </span>
                  )}
                  {activePage.analysis.detectedPageNumber >= 0 && (
                    <span className="rounded-full bg-white px-2.5 py-1 text-xs font-medium text-[#5E5042] ring-1 ring-[#E5DAC7]">
                      Printed p.{activePage.analysis.detectedPageNumber}
                    </span>
                  )}
                </div>

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#8C7B66]">
                    Visual Summary
                  </h3>
                  <p className="mt-1 text-sm leading-relaxed text-[#3C3228]">
                    {activePage.analysis.visualSummary}
                  </p>
                </div>

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#8C7B66]">
                    OCR Reading Text
                  </h3>
                  <div className="mt-1 max-h-40 overflow-y-auto rounded-2xl border border-[#EFE7D9] bg-[#FAF6EF] p-3 text-sm leading-relaxed text-[#2B241E]">
                    {activePage.analysis.ocrFullText || (
                      <span className="italic text-[#8C7B66]">
                        Wordless illustration
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#8C7B66]">
                    Narration Segments ({activePage.analysis.segments.length})
                  </h3>
                  {activePage.analysis.segments.length === 0 ? (
                    <p className="mt-1 text-xs italic text-[#8C7B66]">
                      No spoken segments on this page.
                    </p>
                  ) : (
                    <ol className="mt-2 max-h-72 space-y-2 overflow-y-auto pr-1">
                      {activePage.analysis.segments.map((seg, idx) => (
                        <li
                          key={idx}
                          className="rounded-2xl border border-[#EAE0D0] bg-white p-3"
                        >
                          <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span
                              className={`rounded-full px-2 py-0.5 font-semibold capitalize ${
                                seg.speakerRole === "character"
                                  ? "bg-amber-100 text-amber-900"
                                  : "bg-[#F3ECE0] text-[#4A3F35]"
                              }`}
                            >
                              {seg.speakerRole}
                              {seg.speakerName ? ` · ${seg.speakerName}` : ""}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 font-medium capitalize ${
                                MOOD_COLORS[seg.mood] ??
                                "bg-slate-50 text-slate-700 border-slate-200"
                              }`}
                            >
                              {seg.mood}
                            </span>
                            {seg.ambientSfxTag !== "none" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-800">
                                <Volume2 className="h-3 w-3" />
                                {seg.ambientSfxTag}
                              </span>
                            )}
                          </div>
                          <p className="text-sm leading-relaxed text-[#2B241E]">
                            {seg.text}
                          </p>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </>
            ) : (
              <div className="rounded-2xl bg-[#FAF6EF] p-4 text-sm text-[#6B5D4F]">
                No analysis saved yet. Click &ldquo;Re-analyze Page&rdquo; to scan this
                page with Gemini.
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
