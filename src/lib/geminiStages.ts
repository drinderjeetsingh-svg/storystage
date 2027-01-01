// src/lib/geminiStages.ts
import {
  getGenerativeModel,
  ThinkingLevel,
  type GenerationConfig,
  type Part,
} from "firebase/ai";
import { z } from "zod";
import { ai, assertAppCheckReady, GEMINI_MODEL } from "./firebase";
import { blobToBase64 } from "./mediaPrep";
import {
  BookOrderZod,
  PageAnalysisZod,
  QuestTurnZod,
  bookOrderResponseSchema,
  pageAnalysisResponseSchema,
  questTurnResponseSchema,
  sanitizeHotspots,
  type BookOrderResult,
  type HotspotItem,
  type PageAnalysisResult,
  type QuestTurnResult,
} from "./schemas";

export const MAX_PAGES_PER_BOOK = 12;

type StageKey = "stageA" | "stageB" | "stageC";

function buildGenerationConfig(
  stage: StageKey,
  base: Omit<GenerationConfig, "temperature" | "thinkingConfig">
): GenerationConfig {
  const modelId = GEMINI_MODEL.toLowerCase();
  if (modelId.includes("helium")) {
    return {
      ...base,
      thinkingConfig: {
        thinkingLevel:
          stage === "stageA" ? ThinkingLevel.LOW : ThinkingLevel.MINIMAL,
      },
    };
  }

  if (modelId.includes("gemini-3.")) {
    // Gemini 3.x Flash defaults to medium thinking (and 3.8 rejects MINIMAL).
    // Use LOW thinking and omit low-temperature overrides to avoid reasoning stalls.
    return {
      ...base,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW,
      },
    };
  }

  const temperatureByStage: Record<StageKey, number> = {
    stageA: 0.2,
    stageB: 0.1,
    stageC: 0.6,
  };

  return {
    ...base,
    temperature: temperatureByStage[stage],
  };
}

export function normalizeAudioMimeType(rawType: string): string {
  const base = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base || "audio/webm";
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Request aborted.", "AbortError"));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Request aborted.", "AbortError"));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// A child is waiting on a Voice Quest turn, so give up quickly.
const QUICK_RETRY_DELAYS_MS = [900, 1800];
// Importing can wait out a per-minute quota window.
const PATIENT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

async function withBackoff<T>(
  fn: () => Promise<T>,
  delaysMs: number[],
  signal?: AbortSignal,
  onWait?: (delayMs: number) => void
): Promise<T> {
  const maxAttempts = delaysMs.length + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new DOMException("Request aborted.", "AbortError");
    }
    try {
      return await fn();
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryable =
        msg.includes("429") ||
        msg.includes("RESOURCE_EXHAUSTED") ||
        msg.includes("503") ||
        msg.includes("UNAVAILABLE");
      if (!isRetryable || attempt === maxAttempts - 1) throw err;
      const delayMs = delaysMs[attempt] + Math.random() * 400;
      onWait?.(delayMs);
      await sleepWithAbort(delayMs, signal);
    }
  }
  throw lastError;
}

// ---------- Stage A: Per-Page Vision Director ----------

export async function runStageAAnalyzePage(
  jpegBlob: Blob,
  options?: { signal?: AbortSignal; onRetryWait?: (delayMs: number) => void }
): Promise<PageAnalysisResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  await assertAppCheckReady(signal);
  const base64 = await blobToBase64(jpegBlob);

  const model = getGenerativeModel(ai, {
    model: GEMINI_MODEL,
    systemInstruction:
      "You are a children's picture-book director. Extract accurate verbatim OCR text, split prose into narrator vs character segments, and return up to 6 tight [ymin, xmin, ymax, xmax] bounding boxes (0-1000 integer scale) for clearly visible animals, water, weather, or interactive objects. Never invent objects not drawn on the page. Use 'none' or 'ambient_sparkle' if no SFX enum matches cleanly.",
    generationConfig: buildGenerationConfig("stageA", {
      responseMimeType: "application/json",
      responseSchema: pageAnalysisResponseSchema,
    }),
  });

  const imagePart: Part = {
    type: "inlineData",
    inlineData: {
      data: base64,
      mimeType: jpegBlob.type || "image/jpeg",
    },
  };

  const analyze = () => withBackoff(async () => {
    const result = await model.generateContent(
      [imagePart, "Analyze this single book page according to the JSON schema."],
      signal ? { signal } : undefined
    );
    const parsed = PageAnalysisZod.parse(JSON.parse(result.response.text()));
    return {
      ...parsed,
      hotspots: sanitizeHotspots(parsed.hotspots),
    };
  }, PATIENT_RETRY_DELAYS_MS, signal, options?.onRetryWait);

  try {
    return await analyze();
  } catch (err) {
    // One more request only, to keep quota use bounded.
    const unreadable = err instanceof SyntaxError || err instanceof z.ZodError;
    if (!unreadable || signal?.aborted) throw err;
    return analyze();
  }
}

// ---------- Stage B: Lightweight Multi-Page Alignment (Text-Only) ----------

export interface PageOrderInput {
  tempPageId: string;
  detectedPageNumber: number;
  pageRole: PageAnalysisResult["pageRole"];
  firstSentence: string;
  lastSentence: string;
  visualSummary: string;
}

export async function runStageBOrderPages(
  pages: PageOrderInput[],
  options?: { signal?: AbortSignal }
): Promise<BookOrderResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (pages.length > MAX_PAGES_PER_BOOK) {
    throw new Error(`MVP supports up to ${MAX_PAGES_PER_BOOK} pages per book.`);
  }
  await assertAppCheckReady(signal);

  const model = getGenerativeModel(ai, {
    model: GEMINI_MODEL,
    systemInstruction:
      "You sort scrambled children's picture-book pages into canonical reading order using cover/title cues, printed page numbers, sentence continuity, and visual progression. Return every input tempPageId exactly once in orderedPageIds.",
    generationConfig: buildGenerationConfig("stageB", {
      responseMimeType: "application/json",
      responseSchema: bookOrderResponseSchema,
    }),
  });

  return withBackoff(async () => {
    const result = await model.generateContent(
      [
        `Sort these ${pages.length} book pages from cover to endpage:\n${JSON.stringify(
          pages,
          null,
          2
        )}`,
      ],
      signal ? { signal } : undefined
    );
    const parsed = BookOrderZod.parse(JSON.parse(result.response.text()));

    // Guarantee every input tempPageId appears once even if the model omits one
    const validIds = new Set(pages.map((p) => p.tempPageId));
    const deduped = parsed.orderedPageIds.filter((id) => validIds.has(id));
    const seen = new Set(deduped);
    for (const p of pages) {
      if (!seen.has(p.tempPageId)) deduped.push(p.tempPageId);
    }

    return { ...parsed, orderedPageIds: deduped };
  }, QUICK_RETRY_DELAYS_MS, signal);
}

// ---------- Stage C: Voice Quest (Audio or Text Turn) ----------

export interface QuestContext {
  bookTitle: string;
  activePageIndex: number;
  activePageHotspots: Pick<HotspotItem, "id" | "label" | "sfxTag">[];
  storyPagesSummary: {
    pageIndex: number;
    ocrText: string;
    visualSummary: string;
  }[];
}

export async function runStageCVoiceQuest(
  context: QuestContext,
  userTurn: { audioBlob: Blob } | { textPrompt: string },
  options?: { signal?: AbortSignal }
): Promise<QuestTurnResult> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new DOMException("Request aborted.", "AbortError");
  }
  await assertAppCheckReady(signal);
  if (signal?.aborted) {
    throw new DOMException("Request aborted.", "AbortError");
  }

  const model = getGenerativeModel(ai, {
    model: GEMINI_MODEL,
    systemInstruction:
      "You are the friendly story guide inside a child's picture book. Reply in 1-2 warm, playful sentences grounded strictly in the provided story pages. You may pulse one existing highlightHotspotId from the active page, trigger one matching SFX tag, or set jumpToPageIndex if the child asks to see another page (otherwise -1). Always provide 2 short followUpChoices.",
    generationConfig: buildGenerationConfig("stageC", {
      responseMimeType: "application/json",
      responseSchema: questTurnResponseSchema,
    }),
  });

  const parts: (string | Part)[] = [
    `Story context (JSON):\n${JSON.stringify(context)}`,
  ];

  if ("audioBlob" in userTurn) {
    const audioBase64 = await blobToBase64(userTurn.audioBlob);
    if (signal?.aborted) {
      throw new DOMException("Request aborted.", "AbortError");
    }
    parts.push({
      type: "inlineData",
      inlineData: {
        data: audioBase64,
        mimeType: normalizeAudioMimeType(userTurn.audioBlob.type),
      },
    });
    parts.push("Listen to the child's question and respond using the JSON schema.");
  } else {
    parts.push(`Child asks: "${userTurn.textPrompt}"`);
  }

  return withBackoff(
    async () => {
      const result = await model.generateContent(
        parts,
        signal ? { signal } : undefined
      );
      if (signal?.aborted) {
        throw new DOMException("Request aborted.", "AbortError");
      }
      const parsed = QuestTurnZod.parse(JSON.parse(result.response.text()));

      // Keep hotspot IDs and page jumps strictly within valid bounds
      const validHotspotIds = new Set(context.activePageHotspots.map((h) => h.id));
      const safeHotspotId = validHotspotIds.has(parsed.highlightHotspotId)
        ? parsed.highlightHotspotId
        : "";
      const safeJump =
        parsed.jumpToPageIndex >= 0 &&
        parsed.jumpToPageIndex < context.storyPagesSummary.length
          ? parsed.jumpToPageIndex
          : -1;

      return {
        ...parsed,
        highlightHotspotId: safeHotspotId,
        jumpToPageIndex: safeJump,
        followUpChoices: parsed.followUpChoices.slice(0, 2),
      };
    },
    QUICK_RETRY_DELAYS_MS,
    signal
  );
}
