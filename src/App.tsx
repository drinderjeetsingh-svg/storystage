// src/App.tsx
import { useState } from "react";
import { BookHeart, HardDrive } from "lucide-react";
import { BookReviewView } from "./components/BookReviewView";
import { BookshelfView } from "./components/BookshelfView";
import { StoryPlayerView } from "./components/player/StoryPlayerView";

type AppView = "bookshelf" | "review" | "player";

export default function App() {
  const [view, setView] = useState<AppView>("bookshelf");
  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [playerStartPageIndex, setPlayerStartPageIndex] = useState(0);
  const [playerReturnView, setPlayerReturnView] = useState<"bookshelf" | "review">("review");
  const [refreshToken, setRefreshToken] = useState(0);

  function handleBackToShelf() {
    setView("bookshelf");
    setActiveBookId(null);
    setPlayerStartPageIndex(0);
    setRefreshToken((n) => n + 1);
  }

  function handleOpenBook(bookId: string) {
    setActiveBookId(bookId);
    setView("review");
  }

  function handlePlayFromShelf(bookId: string) {
    setActiveBookId(bookId);
    setPlayerStartPageIndex(0);
    setPlayerReturnView("bookshelf");
    setView("player");
  }

  function handlePlayFromReview(pageIndex: number) {
    if (!activeBookId) return;
    setPlayerStartPageIndex(Math.max(0, pageIndex));
    setPlayerReturnView("review");
    setView("player");
  }

  function handleExitPlayerToReview() {
    if (!activeBookId) {
      handleBackToShelf();
      return;
    }
    setView("review");
  }

  if (view === "player" && activeBookId) {
    return (
      <StoryPlayerView
        bookId={activeBookId}
        initialPageIndex={playerStartPageIndex}
        backTarget={playerReturnView}
        onExitToReview={handleExitPlayerToReview}
        onExitToBookshelf={handleBackToShelf}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#FAF6EF] text-[#2B241E]">
      <nav className="sticky top-0 z-30 border-b border-[#E8DFD1] bg-[#FFFDF9]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <button
            type="button"
            onClick={handleBackToShelf}
            className="inline-flex items-center gap-2.5 text-left"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-2xl bg-amber-600 text-white shadow-xs">
              <BookHeart className="h-5 w-5" />
            </span>
            <span className="flex flex-col leading-tight">
              <span className="text-base font-extrabold tracking-tight text-[#2B241E]">
                StoryStage
              </span>
              <span className="text-[11px] font-medium text-[#7A6B5B]">
                Living Picture Books
              </span>
            </span>
          </button>

          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-900 ring-1 ring-emerald-200/80">
            <HardDrive className="h-3.5 w-3.5 text-emerald-700" />
            <span className="hidden sm:inline">Private &amp; Local-First</span>
            <span className="sm:hidden">Local-First</span>
          </span>
        </div>
      </nav>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
        {view === "review" && activeBookId ? (
          <BookReviewView
            bookId={activeBookId}
            onBack={handleBackToShelf}
            onPlayStory={handlePlayFromReview}
          />
        ) : (
          <BookshelfView
            onOpenBook={handleOpenBook}
            onPlayBook={handlePlayFromShelf}
            refreshToken={refreshToken}
          />
        )}
      </main>
    </div>
  );
}
