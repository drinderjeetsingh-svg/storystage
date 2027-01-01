// src/lib/bookPipeline.ts
import {
  applyBookOrder,
  createLocalBook,
  getBookWithOrderedPages,
  savePageAnalysis,
  updatePageStatus,
  type BookRecord,
  type PageRecord,
} from "./db";
import {
  MAX_PAGES_PER_BOOK,
  runStageAAnalyzePage,
  runStageBOrderPages,
} from "./geminiStages";
import {
  compressImageForGemini,
  isLikelyHeicFile,
  rotateImageBlob,
  type PreparedImage,
} from "./mediaPrep";
import type { BookOrderResult, PageAnalysisResult } from "./schemas";

export interface ImportProgress {
  phase:
    | "preparing"
    | "saving"
    | "analyzing"
    | "rotating"
    | "ordering"
    | "done"
    | "cancelled"
    | "error";
  bookId?: string;
  current: number;
  total: number;
  message: string;
  warnings: string[];
}

function isPdfFile(file: File): boolean {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

function isSupportedImageFile(file: File): boolean {
  return (
    file.type.startsWith("image/") ||
    /\.(heic|heif|jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name)
  );
}

function deriveInitialTitle(files: File[], isPdf: boolean): string {
  const today = new Date().toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  if (isPdf && files[0]) {
    const cleaned = files[0].name
      .replace(/\.pdf$/i, "")
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return cleaned;
  }
  return `My Story (${today})`;
}

async function analyzePageWithSingleRotationPass(
  pageId: string,
  imageBlob: Blob,
  onRotating?: () => void,
  signal?: AbortSignal,
  onRetryWait?: (delayMs: number) => void
): Promise<{
  analysis: PageAnalysisResult;
  rotatedImage?: PreparedImage;
}> {
  const initialAnalysis = await runStageAAnalyzePage(imageBlob, {
    signal,
    onRetryWait,
  });

  if (initialAnalysis.rotationFixDegrees === 0) {
    return { analysis: initialAnalysis };
  }
  // Don't save boxes for a sideways image; the page stays unread instead.
  signal?.throwIfAborted();

  onRotating?.();
  const rotatedImage = await rotateImageBlob(
    imageBlob,
    initialAnalysis.rotationFixDegrees
  );

  // Re-run Stage A exactly once so bounding boxes match the upright image.
  const uprightRaw = await runStageAAnalyzePage(rotatedImage.blob, {
    signal,
    onRetryWait,
  });
  const uprightAnalysis: PageAnalysisResult = {
    ...uprightRaw,
    rotationFixDegrees: 0,
  };

  await savePageAnalysis(pageId, uprightAnalysis, rotatedImage);
  return { analysis: uprightAnalysis, rotatedImage };
}

/** Failures that would repeat on the next page: quota, network or access. */
function isServiceError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AppCheckTokenError") return true;
  return /429|RESOURCE_EXHAUSTED|503|UNAVAILABLE|PERMISSION_DENIED|failed to fetch|load failed|network|error fetching/i.test(
    err.message
  );
}

const MAX_SERVICE_FAILURES_IN_A_ROW = 2;

function buildFinalOrder(
  order: BookOrderResult,
  allPages: PageRecord[],
  readyPageIds: Set<string>
): BookOrderResult {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const id of order.orderedPageIds) {
    if (readyPageIds.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }

  // Ensure every ready page appears once, then append non-ready pages safely at the end.
  for (const p of allPages) {
    if (readyPageIds.has(p.id) && !seen.has(p.id)) {
      seen.add(p.id);
      ordered.push(p.id);
    }
  }
  for (const p of allPages) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      ordered.push(p.id);
    }
  }

  return {
    ...order,
    orderedPageIds: ordered,
  };
}

export async function importAndProcessBook(
  files: File[],
  options?: {
    onProgress?: (p: ImportProgress) => void;
    signal?: AbortSignal;
  }
): Promise<{ bookId: string; readyCount: number; errorCount: number }> {
  const onProgress = options?.onProgress;
  const signal = options?.signal;
  const warnings: string[] = [];

  if (files.length === 0) {
    throw new Error("Please select a PDF or at least one page image.");
  }

  const pdfFiles = files.filter(isPdfFile);
  const imageFiles = files.filter(isSupportedImageFile);
  const usePdf = pdfFiles.length > 0;

  let selectedPdf: File | null = null;
  let selectedImages: File[] = [];

  if (usePdf) {
    selectedPdf = pdfFiles[0];
    if (pdfFiles.length > 1) {
      warnings.push(
        `Multiple PDFs selected — importing "${selectedPdf.name}" only.`
      );
    }
    if (imageFiles.length > 0) {
      warnings.push(
        `Mixed PDF and image files selected — importing "${selectedPdf.name}" and skipping ${imageFiles.length} image(s).`
      );
    }
  } else {
    if (imageFiles.length === 0) {
      throw new Error("Unsupported file type. Please choose a PDF or image files.");
    }
    const skippedCount = files.length - imageFiles.length;
    if (skippedCount > 0) {
      warnings.push(`Skipped ${skippedCount} unsupported file(s).`);
    }
    const sorted = [...imageFiles].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, {
        numeric: true,
        sensitivity: "base",
      })
    );
    if (sorted.length > MAX_PAGES_PER_BOOK) {
      warnings.push(
        `Imported the first ${MAX_PAGES_PER_BOOK} of ${sorted.length} images (MVP limit).`
      );
    }
    selectedImages = sorted.slice(0, MAX_PAGES_PER_BOOK);
  }

  const emit = (partial: Omit<ImportProgress, "warnings">) => {
    onProgress?.({ ...partial, warnings: [...warnings] });
  };

  // Phase 1: Prepare media locally
  const preparedItems: Array<{ filename: string; image: PreparedImage }> = [];

  if (usePdf && selectedPdf) {
    emit({
      phase: "preparing",
      current: 0,
      total: MAX_PAGES_PER_BOOK,
      message: `Opening "${selectedPdf.name}"...`,
    });

    const { renderPdfToPreparedPages } = await import("./pdfImport");
    try {
      const pdfResult = await renderPdfToPreparedPages(
        selectedPdf,
        MAX_PAGES_PER_BOOK,
        1280,
        0.82,
        (current, total) => {
          emit({
            phase: "preparing",
            current,
            total,
            message: `Rendering PDF page ${current} of ${total}...`,
          });
        },
        signal
      );

      if (pdfResult.truncated) {
        warnings.push(
          `This PDF has ${pdfResult.totalPdfPages} pages. Imported the first ${MAX_PAGES_PER_BOOK} pages (MVP limit).`
        );
      }

      preparedItems.push(...pdfResult.pages);
    } catch (err) {
      // A cancelled render falls through to the "cancelled" exit below.
      if (!signal?.aborted) throw err;
    }
  } else {
    for (let i = 0; i < selectedImages.length; i++) {
      if (signal?.aborted) {
        emit({
          phase: "cancelled",
          current: i,
          total: selectedImages.length,
          message: "Import cancelled before saving.",
        });
        return { bookId: "", readyCount: 0, errorCount: 0 };
      }

      const file = selectedImages[i];
      emit({
        phase: "preparing",
        current: i + 1,
        total: selectedImages.length,
        message: isLikelyHeicFile(file)
          ? `Converting iPhone HEIC photo ${i + 1} of ${selectedImages.length}...`
          : `Preparing image ${i + 1} of ${selectedImages.length}...`,
      });

      try {
        const image = await compressImageForGemini(file, 1280, 0.82);
        preparedItems.push({ filename: file.name, image });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Unreadable image";
        warnings.push(`Skipped "${file.name}": ${msg}`);
      }
    }
  }

  if (preparedItems.length === 0 && !signal?.aborted) {
    throw new Error(
      ["No pages could be prepared from the selected file(s).", warnings.at(-1)]
        .filter(Boolean)
        .join(" ")
    );
  }

  if (signal?.aborted) {
    emit({
      phase: "cancelled",
      current: 0,
      total: preparedItems.length,
      message: "Import cancelled before saving.",
    });
    return { bookId: "", readyCount: 0, errorCount: 0 };
  }

  // Phase 2: Save-first to IndexedDB
  const now = Date.now();
  const bookId = crypto.randomUUID();
  const pages: PageRecord[] = preparedItems.map((item) => ({
    id: crypto.randomUUID(),
    bookId,
    originalFilename: item.filename,
    imageBlob: item.image.blob,
    width: item.image.width,
    height: item.image.height,
    mimeType: item.image.mimeType,
    analysis: null,
    status: "pending",
  }));

  const bookRecord: BookRecord = {
    id: bookId,
    title: deriveInitialTitle(usePdf && selectedPdf ? [selectedPdf] : selectedImages, usePdf),
    sourceType: "local_upload",
    orderedPageIds: pages.map((p) => p.id),
    orderingConfidence: 0,
    notesForParent: [],
    createdAt: now,
    updatedAt: now,
  };

  emit({
    phase: "saving",
    bookId,
    current: pages.length,
    total: pages.length,
    message: `Saving ${pages.length} page${pages.length === 1 ? "" : "s"} to your device...`,
  });

  await createLocalBook(bookRecord, pages);

  // Phase 3: Sequential Stage A (concurrency = 1 for Spark RPM hygiene)
  let readyCount = 0;
  let errorCount = 0;
  const readyMap = new Map<string, PageAnalysisResult>();
  let aborted = false;
  let serviceFailuresInARow = 0;
  let halted = false;

  for (let i = 0; i < pages.length; i++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const page = pages[i];
    await updatePageStatus(page.id, "analyzing");
    emit({
      phase: "analyzing",
      bookId,
      current: i + 1,
      total: pages.length,
      message: `Reading page ${i + 1} of ${pages.length} with Gemini...`,
    });

    try {
      const { analysis, rotatedImage } = await analyzePageWithSingleRotationPass(
        page.id,
        page.imageBlob,
        () => {
          emit({
            phase: "rotating",
            bookId,
            current: i + 1,
            total: pages.length,
            message: `Rotating page ${i + 1} upright and re-scanning...`,
          });
        },
        signal,
        (delayMs) => {
          emit({
            phase: "analyzing",
            bookId,
            current: i + 1,
            total: pages.length,
            message: `Gemini is busy. Retrying page ${i + 1} in ${Math.round(delayMs / 1000)}s...`,
          });
        }
      );

      if (!rotatedImage) {
        await savePageAnalysis(page.id, analysis);
      }
      serviceFailuresInARow = 0;

      readyMap.set(page.id, analysis);
      readyCount++;
    } catch (err) {
      if (signal?.aborted) {
        await updatePageStatus(page.id, "pending");
        aborted = true;
        break;
      }
      const msg = err instanceof Error ? err.message : "Page analysis failed";
      await updatePageStatus(page.id, "error", msg);
      warnings.push(`Page ${i + 1} (${page.originalFilename}): ${msg}`);
      errorCount++;

      serviceFailuresInARow = isServiceError(err) ? serviceFailuresInARow + 1 : 0;
      if (
        serviceFailuresInARow >= MAX_SERVICE_FAILURES_IN_A_ROW &&
        i < pages.length - 1
      ) {
        // Leave the rest "pending" so they can be read later from Review.
        halted = true;
        warnings.push(
          `Stopped reading after repeated errors. ${pages.length - i - 1} page(s) are saved but not read yet.`
        );
        break;
      }
    }
  }

  if (aborted) {
    emit({
      phase: "cancelled",
      bookId,
      current: readyCount + errorCount,
      total: pages.length,
      message: `Stopped early. ${readyCount} page${readyCount === 1 ? "" : "s"} saved locally on your bookshelf.`,
    });
    return { bookId, readyCount, errorCount };
  }

  // Phase 4: Stage B Auto-Ordering
  const readyPages = pages.filter((p) => readyMap.has(p.id));
  if (readyPages.length >= 2 && !halted && !signal?.aborted) {
    emit({
      phase: "ordering",
      bookId,
      current: readyPages.length,
      total: pages.length,
      message: "Sorting pages into story order...",
    });

    try {
      const orderInput = readyPages.map((p) => {
        const analysis = readyMap.get(p.id)!;
        return {
          tempPageId: p.id,
          detectedPageNumber: analysis.detectedPageNumber,
          pageRole: analysis.pageRole,
          firstSentence: analysis.firstSentence,
          lastSentence: analysis.lastSentence,
          visualSummary: analysis.visualSummary,
        };
      });

      const rawOrder = await runStageBOrderPages(orderInput, { signal });
      const finalOrder = buildFinalOrder(
        rawOrder,
        pages,
        new Set(readyPages.map((p) => p.id))
      );
      await applyBookOrder(bookId, finalOrder);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Auto-ordering failed";
      warnings.push(
        signal?.aborted
          ? "Sorting was cancelled. Upload order kept."
          : `Could not auto-sort pages (${msg}). Upload order kept.`
      );
    }
  }

  emit({
    phase: "done",
    bookId,
    current: pages.length,
    total: pages.length,
    message: halted
      ? `Saved ${pages.length} pages. Read the rest from Review when Gemini is available.`
      : errorCount > 0
        ? `Ready with ${readyCount} analyzed page(s) and ${errorCount} to retry.`
        : `All ${readyCount} page${readyCount === 1 ? "" : "s"} ready to review!`,
  });

  return { bookId, readyCount, errorCount };
}

interface ActiveRetry {
  bookId: string;
  controller: AbortController;
  promise: Promise<PageRecord>;
}

const activeRetries = new Map<string, ActiveRetry>();

/** A retry that is still running, even if the view that started it has closed. */
export function getActiveRetry(pageId: string): Promise<PageRecord> | undefined {
  return activeRetries.get(pageId)?.promise;
}

/** Call before deleting a book, so its retries stop spending Gemini quota. */
export function cancelRetriesForBook(bookId: string): void {
  for (const retry of activeRetries.values()) {
    if (retry.bookId === bookId) retry.controller.abort();
  }
}

export function retrySinglePageAnalysis(
  bookId: string,
  pageId: string
): Promise<PageRecord> {
  const running = activeRetries.get(pageId);
  if (running) return running.promise;

  const controller = new AbortController();
  const promise = analyzeSavedPage(bookId, pageId, controller.signal).finally(
    () => {
      activeRetries.delete(pageId);
    }
  );
  activeRetries.set(pageId, { bookId, controller, promise });
  return promise;
}

async function analyzeSavedPage(
  bookId: string,
  pageId: string,
  signal: AbortSignal
): Promise<PageRecord> {
  const bundle = await getBookWithOrderedPages(bookId);
  if (!bundle) throw new Error(`Book not found: ${bookId}`);

  const page = bundle.pages.find((p) => p.id === pageId);
  if (!page) throw new Error(`Page not found: ${pageId}`);

  await updatePageStatus(pageId, "analyzing");
  try {
    signal.throwIfAborted();
    const { analysis, rotatedImage } = await analyzePageWithSingleRotationPass(
      pageId,
      page.imageBlob,
      undefined,
      signal
    );
    signal.throwIfAborted();
    if (!rotatedImage) {
      await savePageAnalysis(pageId, analysis);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Retry failed";
    // A page that was already read keeps that reading and stays usable.
    const statusUpdate = page.analysis
      ? updatePageStatus(pageId, "ready")
      : signal.aborted
        ? updatePageStatus(pageId, "pending")
        : updatePageStatus(pageId, "error", msg);
    // Keep the original abort/error if the book was deleted while retrying.
    await statusUpdate.catch(() => {});
    throw err;
  }

  const updated = await getBookWithOrderedPages(bookId);
  const refreshed = updated?.pages.find((p) => p.id === pageId);
  if (!refreshed) throw new Error(`Page missing after update: ${pageId}`);
  return refreshed;
}

export async function rerunAutoOrderForBook(
  bookId: string
): Promise<BookOrderResult | null> {
  const bundle = await getBookWithOrderedPages(bookId);
  if (!bundle) throw new Error(`Book not found: ${bookId}`);

  const readyPages = bundle.pages.filter(
    (p): p is PageRecord & { analysis: PageAnalysisResult } => p.analysis !== null
  );

  if (readyPages.length < 2) return null;

  const rawOrder = await runStageBOrderPages(
    readyPages.map((p) => ({
      tempPageId: p.id,
      detectedPageNumber: p.analysis.detectedPageNumber,
      pageRole: p.analysis.pageRole,
      firstSentence: p.analysis.firstSentence,
      lastSentence: p.analysis.lastSentence,
      visualSummary: p.analysis.visualSummary,
    }))
  );

  const finalOrder = buildFinalOrder(
    rawOrder,
    bundle.pages,
    new Set(readyPages.map((p) => p.id))
  );
  await applyBookOrder(bookId, finalOrder, { keepTitle: true });
  return finalOrder;
}
