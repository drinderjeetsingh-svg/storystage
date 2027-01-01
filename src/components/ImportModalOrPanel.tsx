// src/components/ImportModalOrPanel.tsx
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  FileText,
  Images,
  Loader2,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { importAndProcessBook, type ImportProgress } from "../lib/bookPipeline";
import { MAX_PAGES_PER_BOOK } from "../lib/geminiStages";

interface ImportModalOrPanelProps {
  mode?: "panel" | "modal";
  onClose?: () => void;
  onImportComplete: (bookId: string) => void;
  onImportFailed?: (message: string) => void;
}

const PHASE_LABELS: Record<ImportProgress["phase"], string> = {
  preparing: "Preparing pages",
  saving: "Saving locally",
  analyzing: "Reading with Gemini",
  rotating: "Straightening page",
  ordering: "Sorting story order",
  done: "Complete",
  cancelled: "Cancelled",
  error: "Error",
};

export function ImportModalOrPanel({
  mode = "panel",
  onClose,
  onImportComplete,
  onImportFailed,
}: ImportModalOrPanelProps) {
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);

  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  // A finished import whose warnings are still waiting to be read.
  const [savedBookId, setSavedBookId] = useState<string | null>(null);
  const isLocked = isRunning || savedBookId !== null;

  // Without the importer on screen there is no way to follow or cancel an
  // import, so stop it. Pages already saved stay on the bookshelf.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      abortRef.current?.abort();
    };
  }, []);

  // A file dropped outside the dropzone, or while busy, would otherwise make the
  // browser open it and abandon the import.
  useEffect(() => {
    function blockFileDrop(e: DragEvent) {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    }
    window.addEventListener("dragover", blockFileDrop);
    window.addEventListener("drop", blockFileDrop);
    return () => {
      window.removeEventListener("dragover", blockFileDrop);
      window.removeEventListener("drop", blockFileDrop);
    };
  }, []);

  async function startImport(fileList: FileList | File[] | null) {
    if (!fileList || fileList.length === 0 || isLocked) return;

    const files = Array.isArray(fileList) ? fileList : Array.from(fileList);
    const controller = new AbortController();
    abortRef.current = controller;

    setIsRunning(true);
    setIsCancelling(false);
    setErrorMessage(null);
    setProgress({
      phase: "preparing",
      current: 0,
      total: Math.min(files.length, MAX_PAGES_PER_BOOK),
      message: "Starting local import...",
      warnings: [],
    });

    let warningCount = 0;
    try {
      const result = await importAndProcessBook(files, {
        signal: controller.signal,
        onProgress: (p) => {
          warningCount = p.warnings.length;
          setProgress(p);
        },
      });

      if (result.bookId && !unmountedRef.current) {
        // Leaving now would unmount the importer before warnings, or the
        // result of a cancel, can be read.
        if (warningCount > 0 || controller.signal.aborted) {
          setSavedBookId(result.bookId);
        } else {
          onImportComplete(result.bookId);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not import this book.";
      setErrorMessage(msg);
      onImportFailed?.(msg);
      setProgress((prev) => ({
        phase: "error",
        current: prev?.current ?? 0,
        total: prev?.total ?? 1,
        message: msg,
        warnings: prev?.warnings ?? [],
      }));
    } finally {
      abortRef.current = null;
      setIsRunning(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
      if (pdfInputRef.current) pdfInputRef.current.value = "";
    }
  }

  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (selected.length === 0) return;
    void startImport(selected);
  }

  function handleCancel() {
    setIsCancelling(true);
    abortRef.current?.abort();
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (isLocked) return;
    void startImport(e.dataTransfer.files);
  }

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  const content = (
    <div
      className={
        mode === "modal"
          ? "relative w-full max-w-2xl rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-6 shadow-2xl sm:p-8"
          : "rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] p-6 shadow-sm sm:p-8"
      }
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-100/90 px-3 py-1 text-xs font-semibold text-amber-900">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Up to {MAX_PAGES_PER_BOOK} pages per book</span>
          </div>
          <h2 className="mt-3 text-xl font-bold tracking-tight text-[#2B241E] sm:text-2xl">
            Import a picture book
          </h2>
          <p className="mt-1 text-sm text-[#6B5D4F]">
            Drop page photos (in any order) or one PDF. Gemini reads each page,
            fixes rotated photos, and puts the story in order automatically.
          </p>
        </div>

        {onClose && !savedBookId && (
          <button
            type="button"
            onClick={onClose}
            disabled={isRunning}
            aria-label="Close importer"
            className="rounded-full p-2 text-[#6B5D4F] transition hover:bg-[#F3ECE0] hover:text-[#2B241E] disabled:opacity-40"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Private & Local-first banner */}
      <div className="mt-5 flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/75 px-4 py-3 text-sm text-emerald-950">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
        <p className="leading-relaxed">
          Private &amp; local-first: import books you own for personal family
          reading, public-domain classics, or your child&apos;s own drawings.
          Nothing is stored in the cloud.
        </p>
      </div>

      {/* Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isLocked) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={`mt-5 rounded-2xl border-2 border-dashed p-6 text-center transition sm:p-8 ${
          isDragging
            ? "border-amber-500 bg-amber-50/80"
            : "border-[#D8CAB3] bg-[#FAF6EF]/80 hover:border-amber-400"
        } ${isLocked ? "pointer-events-none opacity-80" : ""}`}
      >
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          disabled={isLocked}
          onChange={handleFileInputChange}
          className="sr-only"
        />
        <input
          ref={pdfInputRef}
          type="file"
          accept="application/pdf,.pdf"
          disabled={isLocked}
          onChange={handleFileInputChange}
          className="sr-only"
        />

        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-100 text-amber-800 shadow-inner">
          {isRunning ? (
            <Loader2 className="h-7 w-7 animate-spin" />
          ) : (
            <Upload className="h-7 w-7" />
          )}
        </div>

        <p className="mt-4 text-base font-semibold text-[#2B241E]">
          {isRunning ? "Bringing your story to life..." : "Drop photos or a PDF here"}
        </p>
        <p className="mt-1 text-sm text-[#6B5D4F]">
          {isRunning
            ? "Keep this tab open while pages are saved and read locally."
            : `JPG, PNG, WebP, iPhone HEIC photos (up to ${MAX_PAGES_PER_BOOK}) or 1 PDF`}
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            disabled={isLocked}
            onClick={(e) => {
              e.stopPropagation();
              photoInputRef.current?.click();
            }}
            className="inline-flex items-center gap-2 rounded-full bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-amber-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 disabled:opacity-50"
          >
            <Images className="h-4 w-4" />
            <span>Choose Photos</span>
          </button>
          <button
            type="button"
            disabled={isLocked}
            onClick={(e) => {
              e.stopPropagation();
              pdfInputRef.current?.click();
            }}
            className="inline-flex items-center gap-2 rounded-full border border-[#D8CAB3] bg-white px-5 py-2.5 text-sm font-semibold text-[#2B241E] shadow-xs transition hover:border-amber-400 hover:bg-amber-50/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 disabled:opacity-50"
          >
            <FileText className="h-4 w-4 text-amber-700" />
            <span>Import PDF</span>
          </button>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-xs font-medium text-[#6B5D4F]">
          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 ring-1 ring-[#E5DAC7]">
            <Images className="h-3.5 w-3.5 text-amber-700" />
            1–{MAX_PAGES_PER_BOOK} photos
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 ring-1 ring-[#E5DAC7]">
            <FileText className="h-3.5 w-3.5 text-amber-700" />
            1 PDF (first {MAX_PAGES_PER_BOOK} pages)
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 ring-1 ring-[#E5DAC7]">
            <BookOpen className="h-3.5 w-3.5 text-amber-700" />
            Auto-rotates &amp; sorts
          </span>
        </div>
      </div>

      {/* Live Progress */}
      {progress && (
        <div className="mt-5 rounded-2xl border border-[#E5DAC7] bg-white p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#2B241E]">
              {progress.phase === "done" ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : progress.phase === "error" ? (
                <AlertTriangle className="h-4 w-4 text-rose-600" />
              ) : isRunning ? (
                <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
              ) : (
                <AlertTriangle className="h-4 w-4 text-amber-600" />
              )}
              <span>{PHASE_LABELS[progress.phase]}</span>
            </div>

            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-[#6B5D4F]">
                {progress.current}/{progress.total} ({pct}%)
              </span>
              {isRunning && (
                <button
                  type="button"
                  onClick={handleCancel}
                  disabled={isCancelling}
                  className="disabled:opacity-60 rounded-full border border-rose-200 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-700 transition hover:bg-rose-100"
                >
                  {isCancelling ? "Cancelling..." : "Cancel"}
                </button>
              )}
            </div>
          </div>

          <div className="mt-2.5 h-2.5 overflow-hidden rounded-full bg-[#F1E9DC]">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                progress.phase === "error"
                  ? "bg-rose-500"
                  : progress.phase === "done"
                    ? "bg-emerald-500"
                    : "bg-amber-500"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>

          <p className="mt-2 text-xs text-[#5E5042]">{progress.message}</p>

          {errorMessage && (
            <p className="mt-2 rounded-xl bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800">
              {errorMessage}
            </p>
          )}

          {progress.warnings.length > 0 && (
            <ul className="mt-3 space-y-1.5 rounded-xl bg-amber-50/90 p-3 text-xs text-amber-950">
              {progress.warnings.map((w, idx) => (
                <li key={idx} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          )}

          {savedBookId && (
            <button
              type="button"
              // Bring the button into view on short screens.
              ref={(el) => el?.scrollIntoView({ block: "nearest" })}
              onClick={() => onImportComplete(savedBookId)}
              className="mt-3 w-full rounded-full bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-amber-700"
            >
              Continue to book
            </button>
          )}
        </div>
      )}
    </div>
  );

  if (mode === "modal") {
    return (
      // The overlay scrolls; the inner wrapper centers the card only when it
      // fits, so the top of a tall card is never pushed out of reach.
      <div
        className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-[#2B241E]/45 backdrop-blur-xs"
        role="dialog"
        aria-modal="true"
        aria-label="Import a picture book"
      >
        <div className="flex min-h-full items-center justify-center p-4">
          {content}
        </div>
      </div>
    );
  }

  return content;
}
