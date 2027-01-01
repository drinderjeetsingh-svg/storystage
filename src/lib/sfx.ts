// src/lib/sfx.ts
export const SFX_TAGS = [
  "none",
  "ambient_sparkle",
  "water_splash",
  "rain_soft",
  "wind_breeze",
  "thunder_distant",
  "door_creak",
  "footsteps_grass",
  "bird_chirp",
  "duck_quack",
  "frog_croak",
  "rabbit_rustle",
  "dog_bark",
  "cat_meow",
  "lion_roar",
  "elephant_trumpet",
  "owl_hoot",
  "horse_neigh",
  "bell_chime",
] as const;

export type SfxTag = (typeof SFX_TAGS)[number];

export function getSfxPath(tag: SfxTag): string | null {
  if (tag === "none") return null;
  return `/sfx/${tag}.mp3`;
}
