// src/lib/db.ts
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { BookOrderResult, PageAnalysisResult } from "./schemas";

export interface BookRecord {
  id: string;
  title: string;
  sourceType: "demo" | "local_upload";
  orderedPageIds: string[];
  orderingConfidence: number;
  notesForParent: BookOrderResult["notesForParent"];
  createdAt: number;
  updatedAt: number;
}

export interface PageRecord {
  id: string;
  bookId: string;
  originalFilename: string;
  imageBlob: Blob;
  width: number;
  height: number;
  mimeType: string;
  analysis: PageAnalysisResult | null;
  status: "pending" | "analyzing" | "ready" | "error";
  errorMessage?: string;
}

export interface AudioCacheRecord {
  cacheKey: string; // `${bookId}:${pageId}:${segmentIndex}:${voiceProfile}`
  bookId: string;
  pageId: string;
  audioBlob: Blob;
  mimeType: string;
  createdAt: number;
}

interface StoryStageDB extends DBSchema {
  books: {
    key: string;
    value: BookRecord;
    indexes: { "by-updated": number };
  };
  pages: {
    key: string;
    value: PageRecord;
    indexes: { "by-book": string };
  };
  audioCache: {
    key: string;
    value: AudioCacheRecord;
    indexes: { "by-book": string };
  };
}

const DB_NAME = "storystage-local-v1";
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<StoryStageDB>> | null = null;

export function getDb(): Promise<IDBPDatabase<StoryStageDB>> {
  if (!dbPromise) {
    dbPromise = openDB<StoryStageDB>(DB_NAME, DB_VERSION, {
      // Safari can drop the connection; open a new one on the next call.
      terminated() {
        dbPromise = null;
      },
      upgrade(db) {
        const bookStore = db.createObjectStore("books", { keyPath: "id" });
        bookStore.createIndex("by-updated", "updatedAt");

        const pageStore = db.createObjectStore("pages", { keyPath: "id" });
        pageStore.createIndex("by-book", "bookId");

        const audioStore = db.createObjectStore("audioCache", {
          keyPath: "cacheKey",
        });
        audioStore.createIndex("by-book", "bookId");
      },
    }).catch((err) => {
      // Don't cache a failed open.
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

const STORAGE_FULL_MESSAGE =
  "This device is out of storage space. Delete a book from your bookshelf, then try again.";

async function explainQuota<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if ((err as { name?: string } | null)?.name === "QuotaExceededError") {
      throw new Error(STORAGE_FULL_MESSAGE, { cause: err });
    }
    throw err;
  }
}

/**
 * Read-modify-write in one transaction, so a concurrent edit or delete cannot
 * slip in between. Refuses to write a page whose book is gone.
 */
async function updatePage(
  pageId: string,
  change: (page: PageRecord) => PageRecord
): Promise<void> {
  const db = await getDb();
  await explainQuota(async () => {
    const tx = db.transaction(["books", "pages"], "readwrite");
    const pages = tx.objectStore("pages");
    const existing = await pages.get(pageId);
    if (!existing || !(await tx.objectStore("books").getKey(existing.bookId))) {
      throw new Error(`Page not found: ${pageId}`);
    }
    await Promise.all([pages.put(change(existing)), tx.done]);
  });
}

async function updateBook(
  bookId: string,
  change: (book: BookRecord) => BookRecord
): Promise<void> {
  const db = await getDb();
  await explainQuota(async () => {
    const tx = db.transaction("books", "readwrite");
    const existing = await tx.store.get(bookId);
    if (!existing) throw new Error(`Book not found: ${bookId}`);
    await Promise.all([tx.store.put(change(existing)), tx.done]);
  });
}

export async function createLocalBook(
  book: BookRecord,
  pages: PageRecord[]
): Promise<void> {
  const db = await getDb();
  await explainQuota(async () => {
    const tx = db.transaction(["books", "pages"], "readwrite");
    await Promise.all([
      tx.objectStore("books").put(book),
      ...pages.map((page) => tx.objectStore("pages").put(page)),
      tx.done,
    ]);
  });
}

export async function savePageAnalysis(
  pageId: string,
  analysis: PageAnalysisResult,
  updatedBlob?: { blob: Blob; width: number; height: number }
): Promise<void> {
  await updatePage(pageId, (existing) => ({
    ...existing,
    ...(updatedBlob
      ? {
          imageBlob: updatedBlob.blob,
          width: updatedBlob.width,
          height: updatedBlob.height,
        }
      : {}),
    analysis,
    status: "ready",
    errorMessage: undefined,
  }));
}

export async function applyBookOrder(
  bookId: string,
  order: BookOrderResult,
  options?: { keepTitle?: boolean }
): Promise<void> {
  await updateBook(bookId, (book) => ({
    ...book,
    // A re-sort must not replace a title the parent may have chosen.
    title: options?.keepTitle ? book.title : order.suggestedTitle || book.title,
    orderedPageIds: order.orderedPageIds,
    orderingConfidence: order.orderingConfidence,
    notesForParent: order.notesForParent,
    updatedAt: Date.now(),
  }));
}

export async function getBookWithOrderedPages(bookId: string): Promise<{
  book: BookRecord;
  pages: PageRecord[];
} | null> {
  const db = await getDb();
  const book = await db.get("books", bookId);
  if (!book) return null;

  const allPages = await db.getAllFromIndex("pages", "by-book", bookId);
  const byId = new Map(allPages.map((p) => [p.id, p]));

  const ordered = book.orderedPageIds
    .map((id) => byId.get(id))
    .filter((p): p is PageRecord => Boolean(p));

  // Include any unranked pages safely at the end
  const seen = new Set(ordered.map((p) => p.id));
  for (const p of allPages) {
    if (!seen.has(p.id)) ordered.push(p);
  }

  return { book, pages: ordered };
}

export async function listLocalBooks(): Promise<BookRecord[]> {
  const db = await getDb();
  const books = await db.getAllFromIndex("books", "by-updated");
  return books.reverse();
}

export async function getCachedAudio(cacheKey: string): Promise<Blob | null> {
  const db = await getDb();
  const row = await db.get("audioCache", cacheKey);
  return row?.audioBlob ?? null;
}

export async function putCachedAudio(record: AudioCacheRecord): Promise<void> {
  const db = await getDb();
  await db.put("audioCache", record);
}

/** Removes the book, all local page blobs, and all cached narration audio from the device. */
export async function deleteBookCascade(bookId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(["books", "pages", "audioCache"], "readwrite");
  await tx.objectStore("books").delete(bookId);

  const pageKeys = await tx.objectStore("pages").index("by-book").getAllKeys(bookId);
  for (const key of pageKeys) {
    await tx.objectStore("pages").delete(key);
  }

  const audioKeys = await tx
    .objectStore("audioCache")
    .index("by-book")
    .getAllKeys(bookId);
  for (const key of audioKeys) {
    await tx.objectStore("audioCache").delete(key);
  }

  await tx.done;
}

export async function updatePageStatus(
  pageId: string,
  status: PageRecord["status"],
  errorMessage?: string
): Promise<void> {
  await updatePage(pageId, (existing) => ({
    ...existing,
    status,
    errorMessage: status === "error" ? errorMessage : undefined,
  }));
}

/** Pass `null` for the order to change only the title. */
export async function updateManualBookOrder(
  bookId: string,
  orderedPageIds: string[] | null,
  title?: string
): Promise<void> {
  const trimmedTitle = title?.trim();
  await updateBook(bookId, (book) => {
    const nextIds = orderedPageIds ?? book.orderedPageIds;
    const reordered = nextIds.join() !== book.orderedPageIds.join();
    return {
      ...book,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      // Gemini's sort confidence no longer describes a hand-arranged order.
      ...(reordered ? { orderingConfidence: 0 } : {}),
      orderedPageIds: nextIds,
      updatedAt: Date.now(),
    };
  });
}

export async function getBookCoverPage(bookId: string): Promise<PageRecord | null> {
  const db = await getDb();
  const book = await db.get("books", bookId);
  if (!book) return null;

  const firstId = book.orderedPageIds[0];
  if (firstId) {
    const cover = await db.get("pages", firstId);
    if (cover) return cover;
  }

  const allPages = await db.getAllFromIndex("pages", "by-book", bookId);
  return allPages[0] ?? null;
}

/**
 * Pages left "analyzing" by a closed or reloaded tab are not being read by
 * anyone. Call once at startup, before an import can begin.
 */
export async function resetInterruptedPages(): Promise<void> {
  const db = await getDb();
  const tx = db.transaction("pages", "readwrite");
  let cursor = await tx.store.openCursor();
  while (cursor) {
    if (cursor.value.status === "analyzing") {
      // An interrupted re-analysis leaves the earlier reading in place.
      const status = cursor.value.analysis ? "ready" : "pending";
      await cursor.update({ ...cursor.value, status });
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}
