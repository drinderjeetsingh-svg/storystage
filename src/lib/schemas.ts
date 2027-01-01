// src/lib/schemas.ts
import { Schema } from "firebase/ai";
import { z } from "zod";
import { SFX_TAGS } from "./sfx";

const sfxEnum = z.enum(SFX_TAGS);
const sfxMutableList = [...SFX_TAGS];

// ---------- Stage A: Per-Page Analysis ----------

export const SegmentZod = z.object({
  speakerRole: z.enum(["narrator", "character"]),
  speakerName: z.string(),
  text: z.string(),
  mood: z
    .enum(["calm", "warm", "playful", "excited", "suspenseful", "gentle"])
    .catch("warm"),
  ambientSfxTag: sfxEnum.catch("none"),
});

export const HotspotZod = z.object({
  id: z.string(),
  label: z.string(),
  category: z.enum(["animal", "water", "weather", "nature", "object", "character"]),
  box2d: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  sfxTag: sfxEnum.catch("none"),
  tapAnimation: z.enum(["wobble", "ripple", "bounce", "sparkle", "sway"]).catch("wobble"),
  spokenReaction: z.string(),
  confidence: z.number(),
});

/** Accepts -90 or 360; any other unexpected angle leaves the image as it is. */
const rotationZod = z.preprocess(
  (v) => (typeof v === "number" ? ((v % 360) + 360) % 360 : v),
  z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).catch(0)
);

/** Drops malformed hotspots (such as a three-number box) and keeps the rest. */
const hotspotListZod = z.array(z.unknown()).transform((items) =>
  items.flatMap((item) => {
    const parsed = HotspotZod.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  })
);

export const PageAnalysisZod = z.object({
  detectedPageNumber: z.number().int().catch(-1),
  pageRole: z
    .enum(["cover", "title", "story", "endpage", "copyright", "unknown"])
    .catch("unknown"),
  rotationFixDegrees: rotationZod,
  isTwoPageSpread: z.boolean().catch(false),
  spineSplitX: z.number().int().catch(-1),
  ocrFullText: z.string(),
  firstSentence: z.string(),
  lastSentence: z.string(),
  visualSummary: z.string(),
  segments: z.array(SegmentZod),
  hotspots: hotspotListZod,
});

export type PageAnalysisResult = z.infer<typeof PageAnalysisZod>;
export type HotspotItem = z.infer<typeof HotspotZod>;

export const pageAnalysisResponseSchema = Schema.object({
  properties: {
    detectedPageNumber: Schema.integer({
      description: "Printed page number visible on the page, or -1 if absent.",
    }),
    pageRole: Schema.enumString({
      enum: ["cover", "title", "story", "endpage", "copyright", "unknown"],
    }),
    rotationFixDegrees: Schema.integer({
      description: "Clockwise rotation degrees needed to make text upright: 0, 90, 180, or 270.",
    }),
    isTwoPageSpread: Schema.boolean({
      description: "True if the photo captures two facing book pages side by side.",
    }),
    spineSplitX: Schema.integer({
      description: "Normalized 0-1000 x-coordinate of the center fold when isTwoPageSpread is true, else -1.",
    }),
    ocrFullText: Schema.string({
      description: "Verbatim reading text in natural order. Empty string if wordless illustration.",
    }),
    firstSentence: Schema.string(),
    lastSentence: Schema.string(),
    visualSummary: Schema.string({
      description: "One concise sentence describing characters, action, and setting.",
    }),
    segments: Schema.array({
      items: Schema.object({
        properties: {
          speakerRole: Schema.enumString({ enum: ["narrator", "character"] }),
          speakerName: Schema.string(),
          text: Schema.string(),
          mood: Schema.enumString({
            enum: ["calm", "warm", "playful", "excited", "suspenseful", "gentle"],
          }),
          ambientSfxTag: Schema.enumString({ enum: sfxMutableList }),
        },
      }),
    }),
    hotspots: Schema.array({
      description: "Up to 6 clearly visible interactive elements (animals, water, weather, doors).",
      items: Schema.object({
        properties: {
          id: Schema.string(),
          label: Schema.string({ description: "1-3 word kid-friendly name." }),
          category: Schema.enumString({
            enum: ["animal", "water", "weather", "nature", "object", "character"],
          }),
          box2d: Schema.array({
            description: "[ymin, xmin, ymax, xmax] normalized 0-1000 integers.",
            items: Schema.integer(),
          }),
          sfxTag: Schema.enumString({ enum: sfxMutableList }),
          tapAnimation: Schema.enumString({
            enum: ["wobble", "ripple", "bounce", "sparkle", "sway"],
          }),
          spokenReaction: Schema.string({
            description: "2-5 word playful cue if sfxTag is none or ambient_sparkle.",
          }),
          confidence: Schema.number({ description: "0.0 to 1.0 confidence." }),
        },
      }),
    }),
  },
});

/** Clamp boxes to 0..1000, drop low-confidence or tiny artifacts, cap at 6. */
export function sanitizeHotspots(hotspots: HotspotItem[]): HotspotItem[] {
  const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));
  const usedIds = new Set<string>();

  return hotspots
    .filter((h) => h.confidence >= 0.55)
    .map((h, idx) => {
      const [ymin, xmin, ymax, xmax] = h.box2d.map(clamp) as [
        number,
        number,
        number,
        number,
      ];
      return {
        ...h,
        id: h.id?.trim() || `hs_${idx + 1}`,
        box2d: [ymin, xmin, ymax, xmax] as [number, number, number, number],
      };
    })
    .filter((h) => {
      const [ymin, xmin, ymax, xmax] = h.box2d;
      const height = ymax - ymin;
      const width = xmax - xmin;
      const areaFraction = (height * width) / 1_000_000;
      return height > 20 && width > 20 && areaFraction >= 0.015;
    })
    .slice(0, 6)
    .map((h) => {
      // Taps and spotlights look hotspots up by id, so ids must be unique.
      let id = h.id;
      for (let n = 2; usedIds.has(id); n++) id = `${h.id}_${n}`;
      usedIds.add(id);
      return { ...h, id };
    });
}

// ---------- Stage B: Multi-Page Ordering ----------

export const BookOrderZod = z.object({
  suggestedTitle: z.string(),
  orderedPageIds: z.array(z.string()),
  orderingConfidence: z.number(),
  notesForParent: z.array(
    z.object({
      tempPageId: z.string(),
      issue: z.enum(["missing_neighbor", "possible_duplicate", "low_confidence", "unnumbered"]),
      message: z.string(),
    })
  ),
});

export type BookOrderResult = z.infer<typeof BookOrderZod>;

export const bookOrderResponseSchema = Schema.object({
  properties: {
    suggestedTitle: Schema.string(),
    orderedPageIds: Schema.array({
      description: "Input tempPageIds sorted from cover to endpage.",
      items: Schema.string(),
    }),
    orderingConfidence: Schema.number({ description: "0.0 to 1.0 confidence." }),
    notesForParent: Schema.array({
      items: Schema.object({
        properties: {
          tempPageId: Schema.string(),
          issue: Schema.enumString({
            enum: ["missing_neighbor", "possible_duplicate", "low_confidence", "unnumbered"],
          }),
          message: Schema.string(),
        },
      }),
    }),
  },
});

// ---------- Stage C: Voice Quest Turn ----------

export const QuestTurnZod = z.object({
  replyText: z.string(),
  speakerName: z.string(),
  mood: z.enum(["calm", "warm", "playful", "excited", "gentle"]).catch("warm"),
  triggerSfxTag: sfxEnum.catch("none"),
  highlightHotspotId: z.string(),
  jumpToPageIndex: z.number().int(),
  followUpChoices: z.array(z.string()),
});

export type QuestTurnResult = z.infer<typeof QuestTurnZod>;

export const questTurnResponseSchema = Schema.object({
  properties: {
    replyText: Schema.string({
      description: "1-2 warm, age-appropriate sentences grounded strictly in the book.",
    }),
    speakerName: Schema.string(),
    mood: Schema.enumString({
      enum: ["calm", "warm", "playful", "excited", "gentle"],
    }),
    triggerSfxTag: Schema.enumString({ enum: sfxMutableList }),
    highlightHotspotId: Schema.string({
      description: "Existing hotspot id on the active page to pulse, or empty string.",
    }),
    jumpToPageIndex: Schema.integer({
      description: "0-based page index if revisiting another page, else -1.",
    }),
    followUpChoices: Schema.array({
      description: "2 short tappable story prompts for the child.",
      items: Schema.string(),
    }),
  },
});
