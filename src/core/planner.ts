import { hash } from "./hash.js";
import type { LayerFrame, SurfaceBox } from "./backend.js";
import { canCompositeLayers, compileFrame, compileLayers, frameSignature } from "./compile.js";
import { defaultMargin, toPx, type PreparedLayer, type PreparedScene } from "./prepare.js";
import type { Scene } from "./schema.js";
import { hasTimeCss } from "./video.js";

export interface CompositionPlan {
  ps: PreparedScene;
  surfaces: Map<string, SurfaceBox>;
  timed: Set<string>;
}

// Only bypass layout for independent, rectangular media with unambiguous geometry.
function surfaceBox(ps: PreparedScene, pl: PreparedLayer): SurfaceBox | undefined {
  const l = pl.layer;
  if (!pl.box || !ps.layers.includes(pl) || l.radius || l.padding || l.shadow || l.background || l.style || l.blur ||
      l.keyframes?.some(k => k.blur) || [pl.motion?.enter, pl.motion?.exit].some(m => m && ["blur", "wipe"].includes(m.preset))) return;
  const { width: w, height: h } = ps;
  if ((l.width === undefined || l.height === undefined) && (l.width !== undefined || l.height !== undefined || l.x !== undefined || l.y !== undefined || l.position)) return;
  const { w: width, h: height } = pl.box;
  const m = l.position ? l.margin ?? defaultMargin(ps.brand, w, h) : 0;
  if (width <= 0 || height <= 0 || (l.position && (width > w - 2 * m || height > h - 2 * m || typeof l.width === "string" || typeof l.height === "string"))) return;
  const xy = !l.position && (l.x !== undefined || l.y !== undefined);
  const left = xy ? toPx(l.x, w) ?? 0 : l.position?.includes("left") ? m : l.position?.includes("right") ? w - m - width : (w - width) / 2;
  const top = xy ? toPx(l.y, h) ?? 0 : l.position?.includes("top") ? m : l.position?.includes("bottom") ? h - m - height : (h - height) / 2;
  return { id: pl.id, left, top, width, height };
}

export function planComposition(ps: PreparedScene, from: number, to: number, backend: "browser" | "node"): CompositionPlan | undefined {
  if (to - from < 2 || !canCompositeLayers(ps)) return;
  const timed = new Set<string>();
  const timeCss = hasTimeCss(ps.css);
  if (timeCss) for (const pl of ps.layers) if (hasHtml(pl.layer)) timed.add(pl.id);
  const surfaces = new Map<string, SurfaceBox>();
  for (const pl of [...ps.videos, ...ps.sources]) {
    const box = surfaceBox(ps, pl);
    if (!box) return;
    surfaces.set(pl.id, box);
  }
  // Uploading a full changing raster just to draw it once costs more than the CPU path.
  if (backend === "browser" && (timed.size || ps.layers.some(p => p.layer.style?.overflow === "visible"))) return;
  if (!mostlyMoving(ps, from, to, timeCss)) return;
  return { ps, surfaces, timed };
}

/**
 * Does most of the clip change frame to frame? Samples adjacent-frame pairs. The compositor pays
 * off when nearly every frame is new (continuous motion: Ken Burns, CSS animation, bobbing
 * characters); when motion settles quickly, held frames already cost nothing and whole-frame
 * rendering uses less memory.
 */
function mostlyMoving(ps: PreparedScene, from: number, to: number, timeCss: boolean): boolean {
  if (ps.videos.length || ps.sources.length) return true;
  const n = Math.min(12, Math.max(1, to - from - 1));
  const none = { video: () => null, source: () => null };
  let moving = 0;
  for (let i = 0; i < n; i++) {
    const f = from + Math.floor(((i + 0.5) * (to - from - 1)) / n);
    const a = frameSignature(compileFrame(ps, f / ps.fps, none), timeCss ? Math.round((f / ps.fps) * 1000) : 0);
    const b = frameSignature(compileFrame(ps, (f + 1) / ps.fps, none), timeCss ? Math.round(((f + 1) / ps.fps) * 1000) : 0);
    if (a !== b) moving++;
  }
  return moving / n > 0.6;
}

/** A frame as cached layers + poses. HTML layers are keyed by time when scene CSS animates. */
export function layerFrame(plan: CompositionPlan, f: number, media: Parameters<typeof compileFrame>[2], timeMs: number): LayerFrame {
  const { ps, surfaces, timed } = plan;
  const { base, layers } = compileLayers(ps, f / ps.fps, media);
  return {
    baseKey: hash(frameSignature(base, 0)),
    base,
    layers: layers.map((l) => {
      const box = surfaces.get(l.id);
      const pixels = box && (media.video(l.id) ?? media.source?.(l.id));
      const surface = pixels ? { ...box!, pixels } : box;
      const key = surface ? `surface:${l.id}:${f}` : hash(frameSignature(l.node, timed.has(l.id) ? timeMs : 0));
      return { key, surface, node: l.node, path: l.path, ...l.pose };
    }),
  };
}

function hasHtml(l: Scene["layers"][number]): boolean {
  return l.type === "node" || (l.type === "group" && l.children.some(hasHtml));
}
