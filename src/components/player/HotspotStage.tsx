// src/components/player/HotspotStage.tsx
import { useEffect, useRef, useState } from "react";
import { Sparkles, Volume2 } from "lucide-react";
import { playSfx, unlockAudio } from "../../lib/audioEngine";
import type { PageRecord } from "../../lib/db";
import type { HotspotItem } from "../../lib/schemas";
import { BlobImage } from "../BlobImage";

interface HotspotStageProps {
  page: PageRecord;
  pageNumber: number;
  showHints: boolean;
  highlightedHotspotId?: string;
  maxHeightClassName?: string;
}

interface TapAnimationState {
  pageId: string;
  hotspotId: string;
  count: number;
}

interface BubbleState {
  pageId: string;
  hotspot: HotspotItem;
  count: number;
}

export function HotspotStage({
  page,
  pageNumber,
  showHints,
  highlightedHotspotId,
  maxHeightClassName = "max-h-[60vh] sm:max-h-[66vh]",
}: HotspotStageProps) {
  const [tapState, setTapState] = useState<TapAnimationState | null>(null);
  const [bubbleState, setBubbleState] = useState<BubbleState | null>(null);

  const animTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const tapCounterRef = useRef(0);

  useEffect(() => {
    return () => {
      if (animTimerRef.current !== null) {
        window.clearTimeout(animTimerRef.current);
      }
      if (bubbleTimerRef.current !== null) {
        window.clearTimeout(bubbleTimerRef.current);
      }
    };
  }, []);

  const activeAnim = tapState?.pageId === page.id ? tapState : null;
  const activeBubble = bubbleState?.pageId === page.id ? bubbleState : null;

  function handleHotspotTap(hotspot: HotspotItem) {
    void unlockAudio();
    void playSfx(hotspot.sfxTag);

    tapCounterRef.current += 1;
    const count = tapCounterRef.current;

    if (animTimerRef.current !== null) {
      window.clearTimeout(animTimerRef.current);
    }
    if (bubbleTimerRef.current !== null) {
      window.clearTimeout(bubbleTimerRef.current);
    }

    setTapState({ pageId: page.id, hotspotId: hotspot.id, count });
    setBubbleState({ pageId: page.id, hotspot, count });

    animTimerRef.current = window.setTimeout(() => {
      animTimerRef.current = null;
      setTapState((prev) => (prev?.count === count ? null : prev));
    }, 740);

    bubbleTimerRef.current = window.setTimeout(() => {
      bubbleTimerRef.current = null;
      setBubbleState((prev) => (prev?.count === count ? null : prev));
    }, 2400);
  }

  function getBubblePositionStyle(hotspot: HotspotItem): React.CSSProperties {
    const [ymin, xmin, ymax, xmax] = hotspot.box2d;
    const centerX = Math.max(24, Math.min(76, (xmin + xmax) / 20));
    const topPct = ymin / 10;
    const bottomPct = ymax / 10;

    if (topPct >= 24) {
      return {
        left: `${centerX}%`,
        bottom: `${Math.min(88, 100 - topPct + 2)}%`,
      };
    }

    return {
      left: `${centerX}%`,
      top: `${Math.min(78, bottomPct + 2)}%`,
    };
  }

  const hotspots = page.analysis?.hotspots ?? [];
  const spotlight = hotspots.find(
    (h) => h.id === highlightedHotspotId && h.id !== activeAnim?.hotspotId
  );

  // Positioned against the page, not the hotspot, so edges cannot clip it.
  function getSpotlightLabelStyle(hotspot: HotspotItem): React.CSSProperties {
    const [ymin, xmin, , xmax] = hotspot.box2d;
    // Half of the label's max width, so its centre never gets closer to a side.
    const half = "min(5.75rem, 47%)";
    return {
      left: `clamp(${half}, ${(xmin + xmax) / 20}%, calc(100% - ${half}))`,
      top: `max(0.5rem, calc(${ymin / 10}% - 1.75rem))`,
    };
  }

  return (
    <div className="relative flex max-w-full items-center justify-center">
      {/* Aspect-ratio-locked wrapper — never use object-cover so 0–1000 boxes stay 1:1 */}
      <div className="relative inline-block max-w-full overflow-hidden rounded-2xl border border-[#DFD2BE] bg-white shadow-[0_22px_54px_-22px_rgba(43,36,30,0.34)]">
        <BlobImage
          blob={page.imageBlob}
          alt={`Story page ${pageNumber}`}
          className={`block w-auto max-w-full select-none ${maxHeightClassName}`}
          fallback={
            <div className="flex h-[50vh] w-[min(75vw,420px)] items-center justify-center bg-[#F3ECE0] text-sm font-medium text-[#7A6B5B]">
              Page artwork unavailable
            </div>
          }
        />

        {hotspots.map((hotspot) => {
          const [ymin, xmin, ymax, xmax] = hotspot.box2d;
          const isAnimating = activeAnim?.hotspotId === hotspot.id;
          const isHighlighted = highlightedHotspotId === hotspot.id;
          const animClass = isAnimating ? `story-anim-${hotspot.tapAnimation}` : "";

          return (
            <button
              key={hotspot.id}
              type="button"
              data-hotspot="true"
              onClick={() => handleHotspotTap(hotspot)}
              aria-label={`Tap ${hotspot.label}`}
              style={{
                top: `${ymin / 10}%`,
                left: `${xmin / 10}%`,
                height: `${(ymax - ymin) / 10}%`,
                width: `${(xmax - xmin) / 10}%`,
              }}
              className={`story-touch-target group absolute cursor-pointer rounded-2xl bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500 ${
                isHighlighted
                  ? "story-hotspot-highlight z-10 border-2 border-amber-400"
                  : ""
              }`}
            >
              <span
                key={isAnimating ? activeAnim.count : "idle"}
                className={`pointer-events-none relative flex h-full w-full items-center justify-center rounded-2xl border transition-colors ${
                  isAnimating
                    ? `${animClass} border-amber-300/90 bg-amber-200/20`
                    : isHighlighted
                      ? "border-transparent"
                      : showHints
                        ? "story-hotspot-hint border-amber-200/75 bg-amber-100/10 group-hover:bg-amber-200/20"
                        : "border-transparent group-hover:border-amber-200/60 group-hover:bg-amber-100/10"
                }`}
              >
                {showHints && !isAnimating && !isHighlighted && (
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 rounded-full bg-amber-300/90 shadow-[0_0_8px_rgba(251,191,36,0.95)] ring-2 ring-white/85"
                  />
                )}
              </span>
            </button>
          );
        })}

        {spotlight && (
          <span
            key={spotlight.id}
            role="status"
            aria-live="polite"
            style={getSpotlightLabelStyle(spotlight)}
            className="story-bubble-pop pointer-events-none absolute z-20 inline-flex w-max max-w-[min(11rem,92%)] items-center gap-1 rounded-full border border-amber-300 bg-[#FFFDF9]/95 px-2.5 py-0.5 text-[11px] font-extrabold whitespace-nowrap text-amber-900 shadow-md"
          >
            <Sparkles
              className="h-3 w-3 shrink-0 text-amber-500"
              aria-hidden="true"
            />
            <span className="truncate">{spotlight.label}</span>
          </span>
        )}

        {/* Floating Reaction Bubble (clamped inside page bounds) */}
        {activeBubble && (
          <div
            key={activeBubble.count}
            role="status"
            aria-live="polite"
            style={getBubblePositionStyle(activeBubble.hotspot)}
            className="story-bubble-pop pointer-events-none absolute z-20 w-max max-w-[min(15.5rem,88%)] rounded-2xl border border-amber-200/90 bg-[#FFFDF9]/95 px-3.5 py-2 text-center shadow-lg backdrop-blur-xs"
          >
            <div className="flex items-center justify-center gap-1.5 text-xs font-extrabold text-amber-800">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              <span className="truncate">{activeBubble.hotspot.label}</span>
              {activeBubble.hotspot.sfxTag !== "none" && (
                <Volume2 className="h-3 w-3 shrink-0 text-amber-600/80" />
              )}
            </div>
            {activeBubble.hotspot.spokenReaction && (
              <p className="mt-0.5 text-xs leading-snug font-medium text-[#3C3228]">
                &ldquo;{activeBubble.hotspot.spokenReaction}&rdquo;
              </p>
            )}
          </div>
        )}

        {/* Graceful notice when page has not been analyzed yet */}
        {!page.analysis && (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center">
            <span className="rounded-full bg-[#2B241E]/75 px-3.5 py-1.5 text-xs font-medium text-[#FAF6EF] shadow-sm backdrop-blur-xs">
              This page hasn&apos;t been analyzed for interactive hotspots yet.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
