// src/components/BookshelfView.tsx
import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  HardDrive,
  Library,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  deleteBookCascade,
  getBookCoverPage,
  listLocalBooks,
  type BookRecord,
  type PageRecord,
} from "../lib/db";
import { cancelRetriesForBook } from "../lib/bookPipeline";
import {
  DEMO_BOOK_ID,
  ensureDemoBookHydrated,
  isDemoBookDismissed,
  restoreDemoBook,
  setDemoBookDismissed,
} from "../lib/demoBookLoader";
import { BlobImage } from "./BlobImage";
import { ImportModalOrPanel } from "./ImportModalOrPanel";

interface BookshelfItem {
  book: BookRecord;
  coverPage: PageRecord | null;
}

interface BookshelfViewProps {
  onOpenBook: (bookId: string) => void;
  onPlayBook: (bookId: string) => void;
  refreshToken: number;
}

export function BookshelfView({
  onOpenBook,
  onPlayBook,
  refreshToken,
}: BookshelfViewProps) {
  const [items, setItems] = useState<BookshelfItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [restoringDemo, setRestoringDemo] = useState(false);
  const [demoNotice, setDemoNotice] = useState<string | null>(null);

  const hasDemoBook = items.some(({ book }) => book.id === DEMO_BOOK_ID);

  const refreshBooks = useCallback(async () => {
    setError(null);
    try {
      const books = await listLocalBooks();
      const withCovers = await Promise.all(
        books.map(async (book) => ({
          book,
          coverPage: await getBookCoverPage(book.id),
        }))
      );
      setItems(withCovers);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load local library.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let books = await listLocalBooks();
        if (books.length === 0 && !isDemoBookDismissed()) {
          const status = await ensureDemoBookHydrated();
          if (status === "hydrated") {
            books = await listLocalBooks();
          }
        }
        const withCovers = await Promise.all(
          books.map(async (book) => ({
            book,
            coverPage: await getBookCoverPage(book.id),
          }))
        );
        if (!cancelled) {
          setItems(withCovers);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load local library.");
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
  }, [refreshToken]);

  async function handleConfirmDelete(bookId: string) {
    setDeletingId(bookId);
    try {
      cancelRetriesForBook(bookId);
      await deleteBookCascade(bookId);
      if (bookId === DEMO_BOOK_ID) {
        setDemoBookDismissed(true);
      }
      setConfirmDeleteId(null);
      await refreshBooks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete book.");
    } finally {
      setDeletingId(null);
    }
  }

  async function handleRestoreDemo() {
    setRestoringDemo(true);
    setDemoNotice(null);
    setError(null);
    try {
      const status = await restoreDemoBook();
      if (status === "failed") {
        setDemoNotice("Could not load the demo book right now. Check your connection and try again.");
      } else {
        await refreshBooks();
      }
    } finally {
      setRestoringDemo(false);
    }
  }

  function handleImportComplete(bookId: string) {
    setShowImportModal(false);
    void refreshBooks();
    onOpenBook(bookId);
  }

  // The empty-shelf importer is replaced once a book appears, so a failure that
  // happened after saving has to be reported here.
  async function handlePanelImportFailed(message: string) {
    const books = await listLocalBooks().catch(() => []);
    if (books.length === 0) return;
    await refreshBooks();
    setError(message);
  }

  return (
    <div className="space-y-8">
      {/* Bookshelf Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-semibold text-[#6B5D4F] ring-1 ring-[#E5DAC7]">
            <Library className="h-3.5 w-3.5 text-amber-700" />
            <span>Local Bookshelf</span>
          </div>
          <h1 className="mt-2.5 text-3xl font-bold tracking-tight text-[#2B241E]">
            Your StoryStage Library
          </h1>
          <p className="mt-1 text-sm text-[#6B5D4F]">
            Every picture book and page stays stored privately on this device.
          </p>
        </div>

        {items.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5">
            {!hasDemoBook && (
              <button
                type="button"
                onClick={() => void handleRestoreDemo()}
                disabled={restoringDemo}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#D8CAB3] bg-white px-4 py-2.5 text-sm font-semibold text-[#3C3228] shadow-xs transition hover:bg-[#FAF6EF] disabled:opacity-60"
              >
                {restoringDemo ? (
                  <Loader2 className="h-4 w-4 animate-spin text-amber-700" />
                ) : (
                  <RotateCcw className="h-4 w-4 text-amber-700" />
                )}
                <span>{restoringDemo ? "Restoring..." : "Restore Demo Book"}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowImportModal(true)}
              className="inline-flex items-center gap-2 rounded-full bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-amber-700 active:scale-[0.99]"
            >
              <Plus className="h-4 w-4" />
              <span>Import Book</span>
            </button>
          </div>
        )}
      </div>

      {demoNotice && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {demoNotice}
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-72 animate-pulse rounded-3xl border border-[#E5DAC7] bg-white/70"
            />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="mx-auto max-w-2xl space-y-6">
          <div className="rounded-3xl border border-[#E5DAC7] bg-gradient-to-br from-amber-50 via-[#FFFDF9] to-orange-50 p-6 text-center sm:p-8">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
              <Sparkles className="h-6 w-6" />
            </div>
            <h2 className="mt-3 text-xl font-bold text-[#2B241E]">
              Create your first living picture book
            </h2>
            <p className="mx-auto mt-1 max-w-md text-sm text-[#6B5D4F]">
              Upload a handful of book page photos or a PDF below. StoryStage will
              straighten, analyze, and sort every page right in your browser.
            </p>
            <div className="mt-4">
              <button
                type="button"
                onClick={() => void handleRestoreDemo()}
                disabled={restoringDemo}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-white px-4 py-2 text-sm font-semibold text-amber-900 shadow-xs transition hover:bg-amber-50 disabled:opacity-60"
              >
                {restoringDemo ? (
                  <Loader2 className="h-4 w-4 animate-spin text-amber-700" />
                ) : (
                  <RotateCcw className="h-4 w-4 text-amber-700" />
                )}
                <span>{restoringDemo ? "Restoring Demo..." : "Restore Demo Book"}</span>
              </button>
            </div>
          </div>

          <ImportModalOrPanel
            mode="panel"
            onImportComplete={handleImportComplete}
            onImportFailed={(message) => void handlePanelImportFailed(message)}
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {items.map(({ book, coverPage }) => {
            const pageCount = book.orderedPageIds.length;
            const isConfirming = confirmDeleteId === book.id;
            const isDeleting = deletingId === book.id;

            return (
              <article
                key={book.id}
                className="group flex flex-col overflow-hidden rounded-3xl border border-[#E5DAC7] bg-[#FFFDF9] shadow-xs transition hover:-translate-y-0.5 hover:shadow-md"
              >
                <button
                  type="button"
                  onClick={() => onOpenBook(book.id)}
                  className="relative aspect-[4/3] w-full overflow-hidden bg-[#F1E9DC] text-left"
                >
                  <BlobImage
                    blob={coverPage?.imageBlob}
                    alt={book.title}
                    className="h-full w-full object-contain p-2 transition duration-300 group-hover:scale-[1.02]"
                    fallback={
                      <div className="flex h-full w-full items-center justify-center text-[#9E8E7A]">
                        <BookOpen className="h-12 w-12" />
                      </div>
                    }
                  />
                  <span className="absolute top-3 left-3 inline-flex items-center gap-1 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-[#5E5042] shadow-xs backdrop-blur-xs">
                    <HardDrive className="h-3 w-3 text-emerald-700" />
                    On this device
                  </span>
                  {book.sourceType === "demo" && (
                    <span className="absolute top-3 right-3 inline-flex items-center gap-1 rounded-full bg-amber-600/95 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs backdrop-blur-xs">
                      <Sparkles className="h-3 w-3" />
                      Demo Book
                    </span>
                  )}
                </button>

                <div className="flex flex-1 flex-col p-5">
                  <h2 className="line-clamp-2 text-lg font-bold text-[#2B241E]">
                    {book.title}
                  </h2>

                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#6B5D4F]">
                    <span className="rounded-full bg-[#F3ECE0] px-2.5 py-0.5 font-medium">
                      {pageCount} {pageCount === 1 ? "page" : "pages"}
                    </span>
                    {book.orderingConfidence > 0 && (
                      <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-medium text-emerald-800">
                        {Math.round(book.orderingConfidence * 100)}% sort confidence
                      </span>
                    )}
                  </div>

                  <div className="mt-auto pt-5">
                    {isConfirming ? (
                      <div className="flex items-center justify-between gap-2 rounded-2xl border border-rose-200 bg-rose-50 p-2.5">
                        <span className="pl-1 text-xs font-semibold text-rose-900">
                          Delete from device?
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={isDeleting}
                            className="rounded-full px-2.5 py-1 text-xs font-semibold text-[#5E5042] hover:bg-white"
                          >
                            Keep
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleConfirmDelete(book.id)}
                            disabled={isDeleting}
                            className="rounded-full bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                          >
                            {isDeleting ? "Deleting..." : "Delete"}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onPlayBook(book.id)}
                          disabled={pageCount === 0}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-full bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
                        >
                          <Play className="h-4 w-4 fill-current" />
                          <span>Play</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenBook(book.id)}
                          className="inline-flex items-center justify-center gap-1.5 rounded-full border border-[#D8CAB3] bg-white px-3.5 py-2 text-sm font-semibold text-[#3C3228] transition hover:bg-[#FAF6EF]"
                        >
                          <BookOpen className="h-4 w-4 text-amber-700" />
                          <span>Review</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(book.id)}
                          aria-label={`Delete ${book.title}`}
                          className="inline-flex items-center justify-center rounded-full border border-[#E5DAC7] p-2 text-[#7A6B5B] transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {showImportModal && (
        <ImportModalOrPanel
          mode="modal"
          // A failed or cancelled import may still have saved a book.
          onClose={() => {
            setShowImportModal(false);
            void refreshBooks();
          }}
          onImportComplete={handleImportComplete}
        />
      )}
    </div>
  );
}
