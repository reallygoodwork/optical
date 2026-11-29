/**
 * Benchmark corpus. Every case runs unchanged on both engines:
 *   legacy: createNodeStudio  (Takumi napi + ffmpeg/x264 subprocess, raw RGBA piped)
 *   native: createNativeStudio (Takumi + libx264 + MP4 muxer in-process, Rust)
 */
import { readFile } from "node:fs/promises";
import type { NodeStudio } from "../src/node/index.js";

export type Engine = "legacy" | "native";
type Out = { data: Uint8Array; ext?: string };
export interface Case {
  name: string;
  /** what it is, for the results table */
  label: string;
  brand: "lumen" | "demons";
  kind: "still" | "anim" | "video" | "pdf" | "preview";
  run: (s: NodeStudio) => Promise<Out | Out[]>;
}

const CLIP = "examples/media/clip.mp4";
const demons = async (name: string) => JSON.parse(await readFile(`examples/demons/scenes/${name}.json`, "utf8"));
const html = {
  size: "og", duration: 3,
  css: ".c{display:grid;grid-template-columns:120px 1fr;gap:24px;padding:60px;background:color-mix(in oklch,$colors.accent 15%,white)} .b{height:120px;border-radius:24px;background:conic-gradient($colors.accent,$colors.primary);animation:s 3s linear both} @keyframes s{to{rotate:180deg}} .t{font-size:56px;font-weight:700}",
  layers: [{ type: "node", html: `<div class="c"><div class="b"></div><div class="t">HTML layer</div></div>` }],
} as const;
const story = { template: "announcement", props: { headline: "Launch day", eyebrow: "New", subline: "Everything is 20% off", cta: "Shop now" } };
const storyVideo = { template: "announcement", props: { headline: "Launch day", media: CLIP } };

export const CASES: Case[] = [
  { name: "og-png", label: "OG card PNG 1200×630", brand: "lumen", kind: "still", run: (s) => s.render({ template: "title-card", props: { title: "Design systems for agents", kicker: "Notes" } }) },
  { name: "quote-jpeg", label: "Quote JPEG 1080²", brand: "lumen", kind: "still", run: (s) => s.render({ template: "quote-card", props: { quote: "The brand makes the assets now.", author: "Scout" } }, { format: "jpeg" }) },
  { name: "variants-png", label: "Three sizes, PNG", brand: "lumen", kind: "still", run: (s) => s.variants({ template: "announcement", props: { headline: "Launch day", eyebrow: "New" } }, ["og", "square", "instagram-story"]) },
  { name: "pdf", label: "PDF page", brand: "lumen", kind: "pdf", run: (s) => s.render({ template: "title-card", props: { title: "Print me" } }, { format: "pdf" }) },
  { name: "stat-gif", label: "Stat GIF 2 s → 720²", brand: "lumen", kind: "anim", run: (s) => s.render({ template: "stat", props: { value: 12840, label: "assets this week" } }, { format: "gif" }) },
  { name: "quote-mp4", label: "Quote MP4 5 s 1080²", brand: "lumen", kind: "video", run: (s) => s.render({ template: "quote-card", props: { quote: "Motion, too.", author: "Scout" } }, { format: "mp4" }) },
  { name: "story-mp4", label: "Story MP4 6 s 1080×1920, text motion", brand: "lumen", kind: "video", run: (s) => s.render(story, { format: "mp4" }) },
  { name: "story-audio-mp4", label: "Story MP4 6 s + music track", brand: "lumen", kind: "video", run: (s) => s.render({ ...story, overrides: { audio: [{ src: "examples/media/music.mp3", fadeOut: 1 }] } } as any, { format: "mp4" }) },
  { name: "story-video-mp4", label: "Story MP4 6 s 1080×1920, video background", brand: "lumen", kind: "video", run: (s) => s.render(storyVideo, { format: "mp4" }) },
  { name: "draft-video-mp4", label: "Same, half-res draft (scale 0.5)", brand: "lumen", kind: "video", run: (s) => s.render(storyVideo, { format: "mp4", scale: 0.5 }) },
  { name: "html-mp4", label: "HTML/CSS layer MP4 3 s, @keyframes", brand: "lumen", kind: "video", run: (s) => s.render(html as any, { format: "mp4" }) },
  { name: "preview-video", label: "Contact sheet of a video scene", brand: "lumen", kind: "preview", run: (s) => s.preview(storyVideo) },
  { name: "demons-keeper-mp4", label: "Demons Keeper 10 s 1080², HTML conveyor", brand: "demons", kind: "video", run: async (s) => s.render(await demons("demons-keeper-square"), { format: "mp4" }) },
  { name: "demons-summon-mp4", label: "Demons Summon 12 s 1080×1920, 49 layers", brand: "demons", kind: "video", run: async (s) => s.render(await demons("demons-summon-reel"), { format: "mp4" }) },
];

export async function makeStudio(engine: Engine, brand: Case["brand"], opts: Record<string, unknown> = {}): Promise<NodeStudio> {
  const { loadBrand, createNodeStudio } = await import("../src/node/index.js");
  const b = await loadBrand(brand === "demons" ? "examples/demons/brand.json" : "examples/brand/brand.json");
  if (engine === "native") {
    const { createNativeStudio } = await import("../src/native/index.js");
    return createNativeStudio({ brand: b, memoryCacheMB: 0, ...opts });
  }
  return createNodeStudio({ brand: b, memoryCacheMB: 0, ...opts });
}
