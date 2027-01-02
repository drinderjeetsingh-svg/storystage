// src/lib/demoNarration.ts
/**
 * Gemini performances of the demo book that ship with the site, so it is read
 * aloud without spending the day's voice requests. Keyed by audio cache key:
 * when the text, voices or direction change, the key no longer matches and the
 * page is performed afresh.
 */
const DEMO_RECORDINGS: Record<string, string> = {
  "demo-peter-rabbit:demo-peter-rabbit-page-1:take-0:gemini:384047c1":
    "/demo-book/narration/page-1-384047c1.mp3",
  "demo-peter-rabbit:demo-peter-rabbit-page-2:take-0:gemini:cd407255":
    "/demo-book/narration/page-2-cd407255.mp3",
  "demo-peter-rabbit:demo-peter-rabbit-page-3:take-0:gemini:e731879f":
    "/demo-book/narration/page-3-e731879f.mp3",
  "demo-peter-rabbit:demo-peter-rabbit-page-4:take-0:gemini:fe203a93":
    "/demo-book/narration/page-4-fe203a93.mp3",
  "demo-peter-rabbit:demo-peter-rabbit-page-5:take-0:gemini:b63b6ecb":
    "/demo-book/narration/page-5-b63b6ecb.mp3",
  "demo-peter-rabbit:demo-peter-rabbit-page-6:take-0:gemini:d05d0283":
    "/demo-book/narration/page-6-d05d0283.mp3",
};

export async function getDemoRecording(
  cacheKey: string,
  signal?: AbortSignal
): Promise<Blob | null> {
  const url = DEMO_RECORDINGS[cacheKey];
  if (!url) return null;
  const res = await fetch(url, { signal });
  // Hosting answers a missing file with the app's own HTML page.
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || !contentType.startsWith("audio/")) return null;
  const blob = await res.blob();
  return blob.size > 0 ? blob : null;
}
