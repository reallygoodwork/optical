import { EASE, clamp } from "./easing.js";
import type { Brand, Easing, Keyframe, Layer, Motion } from "./schema.js";

export interface Pose {
  x: number;
  y: number;
  scale: number;
  rotate: number;
  opacity: number;
  blur: number;
  /** 0..1 portion of the box revealed left-to-right (wipe) */
  reveal: number;
  /** 0..1 portion of characters shown (typewriter) */
  chars: number;
}

export interface NormalizedMotion {
  preset: string;
  duration: number;
  delay: number;
  ease: Easing;
  distance: number;
}

export interface KeyframeTrack {
  prop: (typeof PROPS)[number];
  pts: { at: number; value: number; ease: Easing }[];
}

export interface MotionPlan {
  enter?: NormalizedMotion;
  exit?: NormalizedMotion;
  tracks?: KeyframeTrack[];
}

const identity = (): Pose => ({ x: 0, y: 0, scale: 1, rotate: 0, opacity: 1, blur: 0, reveal: 1, chars: 1 });

export function normalizeMotion(m: Motion, brand: Brand, frameSize: number): NormalizedMotion {
  const o = typeof m === "string" ? { preset: m } : m;
  const preset = o.preset;
  const defaultEase: Easing = preset === "pop" ? "outBack" : preset === "typewriter" || preset === "wipe" ? "inOutCubic" : brand.motion.ease ?? "outCubic";
  return {
    preset,
    duration: ("duration" in o && o.duration) || brand.motion.duration || (preset === "typewriter" ? 1.2 : 0.6),
    delay: ("delay" in o && o.delay) || 0,
    ease: ("ease" in o && o.ease) || defaultEase,
    distance: ("distance" in o && o.distance) || Math.round(frameSize * 0.08),
  };
}

export function buildKeyframeTracks(kfs: Keyframe[]): KeyframeTrack[] {
  const sorted = [...kfs].sort((a, b) => a.at - b.at);
  const tracks: KeyframeTrack[] = [];
  for (const prop of PROPS) {
    const pts: { at: number; value: number; ease: Easing }[] = [];
    for (const k of sorted) {
      const val = k[prop];
      if (val !== undefined) pts.push({ at: k.at, value: val, ease: k.ease ?? "inOutCubic" });
    }
    if (pts.length) tracks.push({ prop, pts });
  }
  return tracks;
}

export function buildMotionPlan(layer: Layer, brand: Brand, frameSize: number): MotionPlan | undefined {
  if (!layer.enter && !layer.exit && !layer.keyframes?.length) return undefined;
  const plan: MotionPlan = {};
  if (layer.enter) plan.enter = normalizeMotion(layer.enter, brand, frameSize);
  if (layer.exit) plan.exit = normalizeMotion(layer.exit, brand, frameSize);
  if (layer.keyframes?.length) plan.tracks = buildKeyframeTracks(layer.keyframes);
  return plan;
}

/** Apply a preset at visibility `e` (0 hidden → 1 settled). */
function applyPreset(p: Pose, preset: string, e: number, d: number) {
  const inv = 1 - e;
  switch (preset) {
    case "fade": p.opacity *= e; break;
    case "rise": p.y += inv * d; p.opacity *= e; break;
    case "drop": p.y -= inv * d; p.opacity *= e; break;
    case "slide-left": p.x += inv * d; p.opacity *= e; break;
    case "slide-right": p.x -= inv * d; p.opacity *= e; break;
    case "zoom": p.scale *= 1.15 - 0.15 * e; p.opacity *= e; break;
    case "pop": p.scale *= Math.max(0, e); p.opacity *= clamp(e * 3); break;
    case "blur": p.blur += inv * 24; p.opacity *= e; break;
    case "wipe": p.reveal *= clamp(e); break;
    case "typewriter": p.chars *= clamp(e); break;
  }
}

/** Pose of a layer at absolute scene time `t`. */
export function poseAt(layer: Layer, start: number, end: number, t: number, brand: Brand, frameSize: number, plan?: MotionPlan): Pose {
  const p = identity();
  if (layer.opacity !== undefined) p.opacity = layer.opacity;
  if (layer.scale !== undefined) p.scale = layer.scale;
  if (layer.rotate !== undefined) p.rotate = layer.rotate;
  if (layer.blur !== undefined) p.blur = layer.blur;
  const local = t - start;

  const tracks = plan ? plan.tracks : layer.keyframes?.length ? buildKeyframeTracks(layer.keyframes) : undefined;
  if (tracks?.length) applyTracks(p, tracks, local);

  const enter = plan ? plan.enter : layer.enter ? normalizeMotion(layer.enter, brand, frameSize) : undefined;
  if (enter) {
    const raw = clamp((local - enter.delay) / enter.duration);
    applyPreset(p, enter.preset, raw >= 1 ? 1 : EASE[enter.ease](raw), enter.distance);
  }
  const exit = plan ? plan.exit : layer.exit ? normalizeMotion(layer.exit, brand, frameSize) : undefined;
  if (exit && Number.isFinite(end)) {
    const exitStart = end - exit.duration - exit.delay;
    const raw = clamp((t - exitStart) / exit.duration);
    if (raw > 0) applyPreset(p, exit.preset, 1 - EASE[exit.ease === "outBack" ? "inCubic" : exit.ease](raw), exit.distance);
  }
  return p;
}

const PROPS = ["x", "y", "scale", "rotate", "opacity", "blur"] as const;

function applyTracks(p: Pose, tracks: KeyframeTrack[], local: number) {
  for (const { prop, pts } of tracks) {
    let v: number;
    const last = pts.length - 1;
    if (local <= pts[0]!.at) v = pts[0]!.value;
    else if (local >= pts[last]!.at) v = pts[last]!.value;
    else {
      let i = 1;
      while (local > pts[i]!.at) i++;
      const a = pts[i - 1]!, b = pts[i]!;
      const e = EASE[b.ease]((local - a.at) / (b.at - a.at));
      v = a.value + (b.value - a.value) * e;
    }
    if (prop === "scale" || prop === "opacity") p[prop] *= v;
    else p[prop] += v;
  }
}

/** Time at which every enter animation has settled: the default "hero" frame for stills. */
export function settleTime(layers: { layer: Layer; start: number }[], brand: Brand): number {
  let t = 0;
  for (const { layer, start } of layers) {
    if (layer.enter) {
      const m = normalizeMotion(layer.enter, brand, 1000);
      t = Math.max(t, start + m.delay + m.duration);
    }
    for (const k of layer.keyframes ?? []) t = Math.max(t, start + k.at);
  }
  return t;
}
