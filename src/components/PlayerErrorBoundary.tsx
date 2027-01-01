// src/components/PlayerErrorBoundary.tsx
import { Component, type ErrorInfo, type ReactNode } from "react";

interface PlayerErrorBoundaryProps {
  onExit: () => void;
  children: ReactNode;
}

/**
 * Catches a player that fails to download (offline, or replaced by a newer
 * deploy) or crashes while rendering, instead of leaving a blank screen.
 */
export class PlayerErrorBoundary extends Component<
  PlayerErrorBoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[StoryStage] Player failed:", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAF6EF] px-4 text-[#2B241E]">
        <div
          role="alert"
          className="flex w-full max-w-sm flex-col items-center rounded-3xl border border-[#E8DFD1] bg-[#FFFDF9] p-8 text-center shadow-sm"
        >
          <p className="text-lg font-bold tracking-tight">
            The story couldn&apos;t open
          </p>
          <p className="mt-1 text-sm text-[#6B5D4F]">
            Check your connection, then reload. Your books are still saved on
            this device.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-full bg-amber-600 px-5 py-2 text-sm font-semibold text-white hover:bg-amber-700"
            >
              Reload
            </button>
            <button
              type="button"
              onClick={this.props.onExit}
              className="rounded-full border border-[#D8CAB3] bg-white px-5 py-2 text-sm font-semibold text-[#3C3228] hover:bg-[#FAF6EF]"
            >
              Back to Bookshelf
            </button>
          </div>
        </div>
      </div>
    );
  }
}
