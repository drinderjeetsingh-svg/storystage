// src/lib/pdfImport.ts
// The legacy build polyfills APIs that Safari and other older browsers lack.
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { PreparedImage } from "./mediaPrep";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfRenderResult {
  pages: Array<{ filename: string; image: PreparedImage }>;
  totalPdfPages: number;
  truncated: boolean;
}

export async function renderPdfToPreparedPages(
  pdfFile: File,
  maxPages = 12,
  maxEdge = 1280,
  quality = 0.82,
  onPageRendered?: (current: number, total: number) => void,
  signal?: AbortSignal
): Promise<PdfRenderResult> {
  const data = new Uint8Array(await pdfFile.arrayBuffer());
  // Without the decoders, JPEG 2000 and JBIG2 scans render as blank pages.
  const loadingTask = getDocument({ data, wasmUrl: "/pdfjs/wasm/" });

  // Destroying the task also interrupts a slow open or page render.
  const onAbort = () => void loadingTask.destroy();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    signal?.throwIfAborted();
    const pdf = await loadingTask.promise;
    const totalPdfPages = pdf.numPages;
    const renderCount = Math.min(totalPdfPages, maxPages);
    const truncated = totalPdfPages > maxPages;
    const baseName = pdfFile.name.replace(/\.pdf$/i, "") || "storybook";
    const pages: Array<{ filename: string; image: PreparedImage }> = [];

    for (let pageNumber = 1; pageNumber <= renderCount; pageNumber++) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      const canvas = document.createElement("canvas");
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        const maxSide = Math.max(baseViewport.width, baseViewport.height);
        const scale = maxSide > 0 ? maxEdge / maxSide : 1;
        const viewport = page.getViewport({ scale });

        const width = Math.max(1, Math.round(viewport.width));
        const height = Math.max(1, Math.round(viewport.height));
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D context unavailable");

        // Fill white behind transparent PDF regions so JPEG encoding stays clean.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);

        await page.render({
          canvas,
          viewport,
        }).promise;

        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error("PDF page JPEG encoding failed"))),
            "image/jpeg",
            quality
          );
        });

        pages.push({
          filename: `${baseName}-page-${String(pageNumber).padStart(2, "0")}.jpg`,
          image: {
            blob,
            width,
            height,
            mimeType: "image/jpeg",
          },
        });

        onPageRendered?.(pageNumber, renderCount);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
        page.cleanup();
      }
    }

    return { pages, totalPdfPages, truncated };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await loadingTask.destroy();
  }
}
