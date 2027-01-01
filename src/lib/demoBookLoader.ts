// src/lib/demoBookLoader.ts
import { z } from "zod";
import {
  createLocalBook,
  getDb,
  type BookRecord,
  type PageRecord,
} from "./db";
import { PageAnalysisZod, sanitizeHotspots } from "./schemas";

export const DEMO_BOOK_ID = "demo-peter-rabbit";
const DEMO_MANIFEST_URL = "/demo-book/manifest.json";
const DEMO_DISMISSED_KEY = "storystage:demo-book-dismissed";

const DemoPageManifestZod = z.object({
  id: z.string(),
  imageUrl: z.string(),
  originalFilename: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mimeType: z.string(),
  ocrText: z.string(),
  analysis: PageAnalysisZod,
});

const DemoBookManifestZod = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string(),
  isDemo: z.boolean(),
  pageCount: z.number().int().positive(),
  source: z.string().optional(),
  pages: z.array(DemoPageManifestZod).min(1),
});

type DemoBookManifest = z.infer<typeof DemoBookManifestZod>;

export type DemoHydrationStatus = "hydrated" | "exists" | "failed";

let inFlightHydration: Promise<DemoHydrationStatus> | null = null;

export function isDemoBookDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DEMO_DISMISSED_KEY) === "true";
  } catch {
    return false;
  }
}

export function setDemoBookDismissed(dismissed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (dismissed) {
      window.localStorage.setItem(DEMO_DISMISSED_KEY, "true");
    } else {
      window.localStorage.removeItem(DEMO_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors in private browsing or restricted contexts
  }
}

async function fetchJsonManifest(): Promise<DemoBookManifest> {
  const res = await fetch(DEMO_MANIFEST_URL, { cache: "no-cache" });
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || contentType.includes("text/html")) {
    throw new Error("Demo book manifest could not be loaded.");
  }
  const raw: unknown = await res.json();
  return DemoBookManifestZod.parse(raw);
}

async function fetchPageBlob(url: string, fallbackMime: string): Promise<Blob> {
  const res = await fetch(url);
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || contentType.includes("text/html")) {
    throw new Error(`Demo page image unavailable: ${url}`);
  }
  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error(`Demo page image was empty: ${url}`);
  }
  if (!blob.type || blob.type === "application/octet-stream") {
    return new Blob([blob], { type: fallbackMime });
  }
  return blob;
}

async function hydrateDemoBookInternal(options?: {
  force?: boolean;
}): Promise<DemoHydrationStatus> {
  const force = options?.force ?? false;

  try {
    const db = await getDb();
    const existing = await db.get("books", DEMO_BOOK_ID);
    if (existing && !force) {
      return "exists";
    }

    const manifest = await fetchJsonManifest();
    const pageBlobs = await Promise.all(
      manifest.pages.map((page) => fetchPageBlob(page.imageUrl, page.mimeType))
    );

    const now = Date.now();
    const pages: PageRecord[] = manifest.pages.map((page, index) => ({
      id: page.id,
      bookId: manifest.id,
      originalFilename: page.originalFilename,
      imageBlob: pageBlobs[index],
      width: page.width,
      height: page.height,
      mimeType: pageBlobs[index].type || page.mimeType,
      analysis: {
        ...page.analysis,
        hotspots: sanitizeHotspots(page.analysis.hotspots),
      },
      status: "ready",
    }));

    const book: BookRecord = {
      id: manifest.id,
      title: manifest.title,
      sourceType: "demo",
      orderedPageIds: pages.map((p) => p.id),
      orderingConfidence: 1,
      notesForParent: [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    await createLocalBook(book, pages);
    setDemoBookDismissed(false);
    return "hydrated";
  } catch (err) {
    console.warn("[StoryStage] Demo book hydration skipped:", err);
    return "failed";
  }
}

/**
 * Idempotently hydrates the pre-indexed public-domain demo book into local
 * IndexedDB (`storystage-local-v1`). Never throws, so offline or fetch errors
 * cannot block the bookshelf.
 */
export function ensureDemoBookHydrated(options?: {
  force?: boolean;
}): Promise<DemoHydrationStatus> {
  if (inFlightHydration) return inFlightHydration;

  inFlightHydration = hydrateDemoBookInternal(options).finally(() => {
    inFlightHydration = null;
  });
  return inFlightHydration;
}

/**
 * Restores the demo book on explicit user request (clears dismissal flag and
 * re-hydrates into IndexedDB).
 */
export function restoreDemoBook(): Promise<DemoHydrationStatus> {
  setDemoBookDismissed(false);
  return ensureDemoBookHydrated({ force: true });
}
