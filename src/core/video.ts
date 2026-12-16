import type { Backend, BaseVideo, FrameHold, ImageBytes, VideoReader } from "./backend.js";
import { compileFrame, frameSignature, type RgbaImage } from "./compile.js";
import { allLayers, type PreparedLayer, type PreparedScene } from "./prepare.js";
import type { Scene } from "./schema.js";

export const px = (n: number) => Math.max(2, Math.round(n));
export const even = (n: number) => Math.max(2, Math.floor(Math.round(n) / 2) * 2);

export function videoLocalTime(pl: PreparedLayer, t: number): number | null {
  if (t < pl.start || t >= pl.end) return null;
  const l = pl.layer as Extract<typeof pl.layer, { type: "video" }>;
  const speed = l.speed ?? 1;
  const tin = l.trim?.[0] ?? 0;
  const tout = Math.min(l.trim?.[1] ?? Infinity, pl.media?.duration ?? Infinity);
  let local = tin + (t - pl.start) * speed;
  if (local >= tout) local = l.loop ? tin + ((local - tin) % Math.max(0.001, tout - tin)) : Math.max(tin, tout - 0.04);
  return local;
}

export function hasMotion(layers: Scene["layers"]): boolean {
  return layers.some((l) => !!(l.enter || l.exit || l.keyframes?.length || l.type === "video" || l.type === "source" || (l.type === "group" && hasMotion(l.children))));
}

/** CSS that changes with time (keyframes/animations/transitions) makes every frame unique. */
export function hasTimeCss(css: string[]) {
  return css.some((c) => /@keyframes|animation|transition/.test(c));
}

/**
 * Background-video fast path. Applies when the bottom layer is a full-frame video with nothing
 * the encoder can't reproduce exactly: no geometry, radius, opacity, blur, filters, motion
 * presets, or eased keyframes (linear scale keyframes = Ken Burns are fine).
 */
export function baseVideoPlan(ps: PreparedScene, timeOffset: number): { pl: PreparedLayer; video: BaseVideo } | null {
  const pl = ps.layers[0];
  if (!pl || pl.layer.type !== "video") return null;
  const l = pl.layer;
  const geometry = l.x ?? l.y ?? l.width ?? l.height ?? l.position;
  if (geometry !== undefined || l.radius !== undefined || l.opacity !== undefined || l.blur || l.rotate || l.background || l.padding || l.shadow || l.style || l.enter || l.exit) return null;
  if (l.fit === "contain" || pl.start !== 0 || pl.end < ps.duration) return null;
  let zoom: [number, number][] | undefined;
  if (l.keyframes?.length) {
    const kf = [...l.keyframes].sort((a, b) => a.at - b.at);
    const onlyScale = kf.every((k) => k.x === undefined && k.y === undefined && k.rotate === undefined && k.opacity === undefined && k.blur === undefined);
    const linear = kf.slice(1).every((k) => k.ease === "linear");
    if (!onlyScale || !linear || kf.some((k) => k.scale === undefined || k.scale < 1)) return null;
    zoom = kf.map((k) => [pl.start + k.at, (l.scale ?? 1) * k.scale!]);
  } else if (l.scale !== undefined && l.scale !== 1) {
    if (l.scale < 1) return null;
    zoom = [[0, l.scale]];
  }
  return {
    pl,
    video: { src: l.src, trimIn: l.trim?.[0] ?? 0, trimOut: l.trim?.[1], speed: l.speed ?? 1, loop: !!l.loop, fit: l.fit === "fill" ? "fill" : "cover", zoom, timeOffset },
  };
}

/** The scene minus its base video, with a transparent root: the overlay the encoder composites. */
export function overlayScene(ps: PreparedScene, base: PreparedLayer): PreparedScene {
  return { ...ps, layers: ps.layers.filter((l) => l !== base), videos: ps.videos.filter((v) => v !== base), transparent: true };
}

/**
 * Latest scene time at which anything in `ps` changes, or `null` if frames can keep changing
 * indefinitely (inline videos, custom frame sources, or time-based CSS animations).
 */
export function computeStaticAfter(ps: PreparedScene): number | null {
  if (ps.videos.length > 0 || ps.sources.length > 0 || hasTimeCss(ps.css)) return null;
  let maxT = 0;
  for (const pl of allLayers(ps.layers)) {
    if (pl.start > 0) maxT = Math.max(maxT, pl.start);
    if (Number.isFinite(pl.end) && pl.end < ps.duration) maxT = Math.max(maxT, pl.end);
    if (pl.motion?.enter) maxT = Math.max(maxT, pl.start + pl.motion.enter.delay + pl.motion.enter.duration);
    if (pl.motion?.exit && Number.isFinite(pl.end) && pl.end <= ps.duration) maxT = Math.max(maxT, pl.end);
    if (pl.motion?.tracks) {
      for (const tr of pl.motion.tracks) {
        const last = tr.pts[tr.pts.length - 1];
        if (last) maxT = Math.max(maxT, pl.start + last.at);
      }
    }
  }
  return maxT;
}

/**
 * Keep both boundaries of every interval that can change the picture. Round outwards
 * so fractional starts, visibility tolerances and the first settled pose are retained.
 * Always send the final frame so a constant-rate encoder can infer the last duration.
 */
export function planHolds(ps: PreparedScene, from: number, stop: number, variableFrameRate: boolean): FrameHold[] {
  if (ps.videos.length || ps.sources.length || hasTimeCss(ps.css) || stop - from < 3) return [];
  const windows: [number, number][] = [];
  const mark = (start: number, end = start) => {
    const left = Math.floor(start * ps.fps), right = Math.ceil(end * ps.fps);
    if (right >= from && left < stop) windows.push([left, right]);
  };
  for (const pl of allLayers(ps.layers)) {
    mark(pl.start);
    mark(pl.end);
    const { enter, exit, tracks } = pl.motion ?? {};
    if (enter) mark(pl.start + enter.delay, pl.start + enter.delay + enter.duration);
    if (exit) mark(pl.end - exit.delay - exit.duration, pl.end - exit.delay);
    for (const { pts } of tracks ?? []) mark(pl.start + pts[0]!.at, pl.start + pts[pts.length - 1]!.at);
  }
  // Some transcoders infer the final sample duration from the preceding gap.
  windows.push([stop - (variableFrameRate ? 2 : 1), stop - 1]);
  windows.sort((a, b) => a[0] - b[0]);
  const holds: FrameHold[] = [];
  let last = from;
  for (const [left, right] of windows) {
    const skip = left - last - 1;
    if (skip > 0) holds.push({ after: last - from, skip });
    last = Math.max(last, right);
    // Bound the size and evaluation cost of the encoder's timestamp expression.
    if (holds.length === 64) break;
  }
  return holds;
}

/**
 * Decode size for a video layer: the box size, but never more pixels than the source can give.
 * Takumi upscales while compositing, which is far cheaper than piping oversized frames.
 */
export function decodeSize(pl: PreparedLayer, scale: number) {
  const tw = pl.box!.w * scale, th = pl.box!.h * scale;
  const mw = pl.media?.width || tw, mh = pl.media?.height || th;
  const l = pl.layer as Extract<typeof pl.layer, { type: "video" }>;
  let k = 1;
  if ((l.fit ?? "cover") === "cover") {
    const cw = Math.min(mw, (mh * tw) / th);
    k = Math.min(1, cw / tw);
  } else if (l.fit === "contain") {
    k = Math.min(1, 1 / Math.min(tw / mw, th / mh));
  }
  return { w: even(tw * k), h: even(th * k) };
}

export function cropRgba(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < Math.min(sh, dh); y++) out.set(src.subarray(y * sw * 4, y * sw * 4 + Math.min(sw, dw) * 4), y * dw * 4);
  return out;
}

/** Sequential video readers for every video layer, opened lazily on first visible frame. */
export function openVideoReaders<T = RgbaImage>(backend: { openVideo(src: string, options: import("./backend.js").VideoReadOptions): Promise<VideoReader<T>> }, ps: PreparedScene, scale: number) {
  const readers = new Map<string, { reader: VideoReader<T> | null; consumed: number; last: T | null; pl: PreparedLayer }>();
  for (const pl of ps.videos) readers.set(pl.id, { reader: null, consumed: 0, last: null, pl });
  const fetch = async (id: string, frameIndex: number): Promise<T | null> => {
    const r = readers.get(id)!;
    const l = r.pl.layer as Extract<typeof r.pl.layer, { type: "video" }>;
    const t = frameIndex / ps.fps;
    if (t < r.pl.start || t >= r.pl.end) return null;
    const localIndex = Math.floor((t - r.pl.start) * ps.fps + 1e-6);
    if (!r.reader) {
      const startLocal = Math.max(0, localIndex);
      const trimIn = (l.trim?.[0] ?? 0) + (startLocal / ps.fps) * (l.speed ?? 1);
      const d = decodeSize(r.pl, scale);
      r.reader = await backend.openVideo(l.src, {
        width: d.w, height: d.h, fit: l.fit ?? "cover", fps: ps.fps,
        trimIn, trimOut: l.trim?.[1], speed: l.speed ?? 1, loop: !!l.loop,
      });
      r.consumed = startLocal;
    }
    while (r.consumed <= localIndex) {
      const f = await r.reader.next();
      if (f) r.last = f;
      r.consumed++;
      if (!f) { r.consumed = Infinity; break; }
    }
    return r.last;
  };
  return {
    fetch,
    close: () => readers.forEach((r) => r.reader?.close()),
  };
}

export interface PipelineOptions {
  holds?: FrameHold[];
  from: number;
  /** Exclusive upper bound of frames to actually compile & pipe (<= totalTo when staticTail is active). */
  stopFrame: number;
  /** Exclusive upper bound of the full requested frame range (for progress reporting). */
  totalTo: number;
  scale: number;
  images: ImageBytes[];
  signal?: AbortSignal;
  onProgress?: (p: { frame: number; frames: number }) => void;
  sourceFrames: (t: number, f: number) => Promise<Map<string, RgbaImage | null>>;
  onFrame: (data: Uint8Array, frameIndex: number) => Promise<void>;
}

/**
 * Sliding-window pipelined frame renderer: keeps up to `backend.concurrency` frames rendering in
 * parallel while streaming completed head frames straight to the encoder without batch barriers.
 * Uses O(1) signature deduplication and passes `{ json }` to Rust off-main-thread when possible.
 */
export async function renderFramesPipelined(backend: Backend, ps: PreparedScene, o: PipelineOptions): Promise<{ rendered: number }> {
  const readers = ps.videos.length ? openVideoReaders(backend, ps, o.scale) : null;
  const maxInFlight = Math.max(1, backend.concurrency);
  const timeCss = hasTimeCss(ps.css);
  const hasVideos = ps.videos.length > 0;
  const hasSources = ps.sources.length > 0;
  const totalFrames = o.totalTo - o.from;

  // A 32-picture cache retains ~1 GiB at 4K. Keep the dispatch window plus
  // at most 32 MiB of history, and refresh held pictures on reuse.
  const frameBytes = Math.max(1, Math.round(ps.width * o.scale) * Math.round(ps.height * o.scale) * 4);
  const history = Math.min(32, Math.floor(32 * 1024 * 1024 / frameBytes));
  const recent = new Map<string, Promise<Uint8Array>>();
  const queue: { frameIndex: number; promise: Promise<Uint8Array> }[] = [];
  let rendered = 0;
  let nextFrame = o.from;

  let holdIndex = 0;
  const dispatch = async () => {
    const f = nextFrame++;
    const hold = o.holds?.[holdIndex];
    if (hold && hold.after === f - o.from) {
      nextFrame += hold.skip;
      holdIndex++;
    }
    const t = f / ps.fps;
    let vf: Map<string, RgbaImage | null> | null = null;
    if (hasVideos) {
      vf = new Map();
      for (const pl of ps.videos) vf.set(pl.id, await readers!.fetch(pl.id, f));
    }
    const sf = hasSources ? await o.sourceFrames(t, f) : null;
    const node = compileFrame(ps, t, { video: (id) => vf?.get(id), source: (id) => sf?.get(id) });
    const timeMs = Math.round(t * 1000);
    const sig = frameSignature(node, timeCss ? timeMs : 0);

    let promise = recent.get(sig);
    if (!promise) {
      rendered++;
      promise = backend.render(node, {
        width: ps.width,
        height: ps.height,
        format: "raw",
        dpr: o.scale,
        images: o.images.length ? o.images : undefined,
        css: ps.css.length ? ps.css : undefined,
        timeMs,
        signal: o.signal,
      });
    } else {
      recent.delete(sig);
    }
    recent.set(sig, promise);
    if (recent.size > maxInFlight + history) recent.delete(recent.keys().next().value!);
    queue.push({ frameIndex: f, promise });
  };

  try {
    // Prime the pipeline up to `maxInFlight`
    while (nextFrame < o.stopFrame && queue.length < maxInFlight) {
      o.signal?.throwIfAborted();
      await dispatch();
    }

    while (queue.length > 0) {
      o.signal?.throwIfAborted();
      const head = queue.shift()!;
      const data = await head.promise;
      // Dispatch the next frame before awaiting pipe drain so Takumi stays busy during I/O
      if (nextFrame < o.stopFrame) {
        await dispatch();
      }
      await o.onFrame(data, head.frameIndex);
      if (o.onProgress && (head.frameIndex === o.stopFrame - 1 || (head.frameIndex - o.from + 1) % maxInFlight === 0)) {
        o.onProgress({ frame: head.frameIndex === o.stopFrame - 1 ? totalFrames : head.frameIndex - o.from + 1, frames: totalFrames });
      }
    }
  } finally {
    readers?.close();
  }

  return { rendered };
}
