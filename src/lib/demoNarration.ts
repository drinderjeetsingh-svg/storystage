// src/lib/demoNarration.ts
/**
 * Gemini performances of the demo book that ship with the site, so it is read
 * aloud without spending the day's voice requests. Keyed by audio cache key:
 * when the text, voices or direction change, the key no longer matches and the
 * page is performed afresh.
 */
const DEMO_RECORDINGS: Record<string, string> = {};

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
