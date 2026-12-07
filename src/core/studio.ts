import type { Backend, ImageBytes, LayerFrame, NodeVideoSink } from "./backend.js";
import { canCompositeLayers, compileFrame, compileLayers, frameSignature, measureNode, type LayerTagger, type RgbaImage, type TNode } from "./compile.js";
import { buildLayoutReport, type LayoutReport } from "./layout.js";
import { hashValue } from "./hash.js";
import { settleTime } from "./motion.js";
import { allLayers, parseBrand, prepare, type PreparedScene } from "./prepare.js";
import { FORMATS, type Brand, type BrandInput, type Format, type Scene } from "./schema.js";
import { resolveSize, type SizeInput } from "./sizes.js";
import { BUILTIN_TEMPLATES, describeTemplate, type Template } from "./templates.js";
import { validate, type ValidationReport } from "./validate.js";
import { audioPlanFor } from "./audio.js";
import { toRgba, type SourceDefinition, type FrameSource } from "./sources.js";
import {
  baseVideoPlan,
  computeStaticAfter,
  cropRgba,
  decodeSize,
  even,
  hasMotion,
  hasTimeCss,
  openVideoReaders,
  overlayScene,
  px,
  renderFramesPipelined,
  videoLocalTime,
} from "./video.js";

export const VERSION = "0.1.0";

/** What to render: a full scene, or a template name with props. */
export type RenderInput = Scene | { template: string; props?: Record<string, unknown>; size?: SizeInput; overrides?: Partial<Scene> };

export interface RenderOptions {
  format?: Format;
  /** For stills from a timed scene: the moment to capture (seconds). Default: when every entrance has settled. */
  at?: number;
  /** Resolution multiplier. 0.5 renders a half-size preview with identical layout. */
  scale?: number;
  /** 0-100, lossy formats only. */
  quality?: number;
  /** Override the scene/template size. */
  size?: SizeInput;
  /** Override frame rate for video/animation. */
  fps?: number;
  /** Render only frames [from, to) — for splitting long videos across workers. Video formats only. */
  frames?: [number, number];
  /** Skip the cache for this render. */
  fresh?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: { frame: number; frames: number }) => void;
}

export interface RenderResult {
  data: Uint8Array;
  format: Format;
  mime: string;
  ext: string;
  width: number;
  height: number;
  /** seconds; 0 for stills */
  duration: number;
  frames: number;
  key: string;
  ms: number;
  cached: boolean;
  engine: "node" | "browser" | "remote";
  /** The scene that was rendered (templates expanded, ids assigned). Feed it back to `edit`. */
  scene: Scene;
}

export interface CacheStore {
  get(key: string): Promise<{ data: Uint8Array; meta: Omit<RenderResult, "data" | "scene" | "cached" | "ms"> } | null | undefined>;
  set(key: string, value: { data: Uint8Array; meta: Omit<RenderResult, "data" | "scene" | "cached" | "ms"> }): Promise<void>;
}

export interface StudioOptions {
  brand: BrandInput | Brand;
  templates?: Template<any>[];
  /** Include the built-in starter templates (default true). */
  builtinTemplates?: boolean;
  /** In-memory result cache size in MB (default 256, 0 disables). */
  memoryCacheMB?: number;
  /** Optional persistent cache (Blob, R2, KV, disk...). */
  store?: CacheStore;
  /** Throw on unknown $tokens instead of leaving them as-is. */
  strictTokens?: boolean;
}

export const MIME: Record<Format, [string, string]> = {
  png: ["image/png", "png"],
  jpeg: ["image/jpeg", "jpg"],
  webp: ["image/webp", "webp"],
  gif: ["image/gif", "gif"],
  apng: ["image/apng", "png"],
  "webp-animated": ["image/webp", "webp"],
  mp4: ["video/mp4", "mp4"],
  webm: ["video/webm", "webm"],
  svg: ["image/svg+xml", "svg"],
  pdf: ["application/pdf", "pdf"],
};

const isVideoFormat = (f: Format) => f === "mp4" || f === "webm";
const isAnimFormat = (f: Format) => f === "gif" || f === "apng" || f === "webp-animated";

export class Studio {
  readonly brand: Brand;
  readonly templates = new Map<string, Template<any>>();
  readonly sources = new Map<string, SourceDefinition>();
  /** Frames in the last video/animation render vs frames actually rasterised (the rest were reused). */
  lastStats: { frames: number; rendered: number } = { frames: 0, rendered: 0 };
  /** Use encoder-side compositing for full-frame background videos when the scene allows it. */
  fastPaths = true;
  /** Let backends that can composite cached layers (native) do so instead of rasterising whole frames. */
  compositor = true;
  private fontsReady: Promise<void> | null = null;
  private images = new Map<string, Promise<Uint8Array>>();
  private mem = new Map<string, { data: Uint8Array; meta: any }>();
  private memBytes = 0;
  private readonly memLimit: number;
  private readonly brandHash: string;

  constructor(readonly backend: Backend, private readonly opts: StudioOptions) {
    this.brand = parseBrand(opts.brand);
    this.brandHash = hashValue(this.brand);
    this.memLimit = (opts.memoryCacheMB ?? 256) * 1024 * 1024;
    for (const t of [...(opts.builtinTemplates === false ? [] : BUILTIN_TEMPLATES), ...(opts.templates ?? [])]) this.templates.set(t.name, t);
  }

  /* -------------------------------------------------------------------------------------------
   * Public API
   * -----------------------------------------------------------------------------------------*/

  /**
   * Register a frame source: code that draws a layer with Canvas 2D, WebGL, WebGPU, Three.js,
   * Lottie… Scenes reference it by name: { type: "source", source: "confetti", props: {...} }.
   */
  registerSource(name: string, source: FrameSource | SourceDefinition) {
    this.sources.set(name, typeof source === "function" ? { draw: source } : source);
    return this;
  }

  /** Expand a template (or pass a scene through) into a concrete scene. */
  scene(input: RenderInput, size?: SizeInput): Scene {
    if ("template" in input && typeof input.template === "string") {
      const t = this.templates.get(input.template);
      if (!t) throw new Error(`Unknown template "${input.template}". Available: ${[...this.templates.keys()].join(", ")}`);
      const props = t.props.parse(input.props ?? {});
      const sz = resolveSize(size ?? input.size ?? t.size);
      const scene = t.build(props, { brand: this.brand, size: sz });
      return { ...scene, ...(input.overrides ?? {}), size: sz };
    }
    const scene = input as Scene;
    return size ? { ...scene, size: resolveSize(size) } : scene;
  }

  /** Render one output. Stills, animations, video, SVG or PDF, picked by `format`. */
  async render(input: RenderInput, options: RenderOptions = {}): Promise<RenderResult> {
    const t0 = now();
    const format: Format = options.format ?? "png";
    if (!FORMATS.includes(format)) throw new Error(`Unknown format "${format}". Use one of ${FORMATS.join(", ")}`);
    const scene = this.scene(input, options.size);
    const cacheKey = hashValue({ v: VERSION, scene, brand: this.brandHash, format, at: options.at, scale: options.scale, quality: options.quality, fps: options.fps, frames: options.frames });

    if (!options.fresh) {
      const hit = await this.cacheGet(cacheKey);
      if (hit) return { ...hit.meta, data: hit.data, scene, cached: true, ms: now() - t0, key: cacheKey };
    }

    await this.ensureFonts();
    const ps = await this.prepare(scene, { defaultDuration: isVideoFormat(format) || isAnimFormat(format) ? 5 : 0, fps: options.fps ?? (isAnimFormat(format) ? 15 : undefined) });
    const images = await this.loadImages(ps);
    const scale = options.scale ?? (isAnimFormat(format) ? Math.min(1, 720 / Math.max(ps.width, ps.height)) : 1);

    let data: Uint8Array;
    let frames = 1;
    let duration = 0;
    const stopSources = await this.startSources(ps, format === "pdf" || format === "svg" ? 1 : scale);
    try {
    if (isVideoFormat(format)) {
      ({ data, frames } = await this.renderVideo(ps, format as "mp4" | "webm", images, scale, options));
      duration = frames / ps.fps;
    } else if (isAnimFormat(format)) {
      ({ data, frames } = await this.renderAnimation(ps, format, images, scale, options));
      duration = frames / ps.fps;
    } else if (format === "svg") {
      const node = await this.frameAt(ps, this.heroTime(ps, options.at), scale);
      data = new TextEncoder().encode(await this.backend.renderSvg(node, { width: ps.width, height: ps.height, images, css: ps.css }));
    } else if (format === "pdf") {
      const node = await this.frameAt(ps, this.heroTime(ps, options.at), 1);
      data = await this.backend.pdf([node], { width: ps.width, height: ps.height, images, css: ps.css, title: this.brand.name });
    } else {
      const t = this.heroTime(ps, options.at);
      const node = await this.frameAt(ps, t, scale);
      data = await this.backend.render(node, { width: ps.width, height: ps.height, format: format as "png" | "jpeg" | "webp", quality: options.quality, dpr: scale, images, css: ps.css, timeMs: Math.round(t * 1000), signal: options.signal });
    }
    } finally {
      await stopSources();
    }

    const [mime, ext] = MIME[format];
    const outScale = format === "pdf" || format === "svg" ? 1 : scale;
    const meta = { format, mime, ext, width: Math.round(ps.width * outScale), height: Math.round(ps.height * outScale), duration, frames, key: cacheKey, engine: this.backend.name };
    await this.cacheSet(cacheKey, { data, meta });
    return { ...meta, data, scene: ps.scene, cached: false, ms: now() - t0 };
  }

  /**
   * Where everything landed, without rendering pixels: each layer's box, what it draws, how far it
   * overflows its box or the canvas, and for text the rendered lines, size and whether it shrank.
   * Use it to check copy fits, catch orphans and overlaps, or let an agent reason about a layout.
   */
  async layout(input: RenderInput, options: { at?: number; size?: SizeInput } = {}): Promise<LayoutReport> {
    if (!this.backend.measureLayout) throw new Error(`The ${this.backend.name} backend can't measure layouts.`);
    const scene = this.scene(input, options.size);
    await this.ensureFonts();
    const ps = await this.prepare(scene, { defaultDuration: 0 });
    const images = await this.loadImages(ps);
    const t = this.heroTime(ps, options.at);
    const tags = new Map<TNode, { id: string; role: "box" | "text" }>();
    const node = await this.frameAt(ps, t, 1, undefined, (n, id, role) => tags.set(n, { id, role }));
    const measured = await this.backend.measureLayout(node, { width: ps.width, height: ps.height, images, css: ps.css });
    return buildLayoutReport(ps, node, measured, tags, t);
  }

  /** Same scene in many sizes/formats at once. Layout reflows: use positions and % sizes. */
  async variants(input: RenderInput, sizes: SizeInput[], options: RenderOptions = {}): Promise<(RenderResult & { size: SizeInput })[]> {
    return Promise.all(sizes.map(async (size) => ({ ...(await this.render(input, { ...options, size })), size })));
  }

  /**
   * One PNG an agent can look at to judge a whole video: a grid of frames with timestamps.
   * Renders at low resolution, so it's fast enough to call after every edit.
   */
  async preview(input: RenderInput, opts: { frames?: number; width?: number; columns?: number; size?: SizeInput; duration?: number } = {}): Promise<RenderResult & { times: number[] }> {
    const t0 = now();
    const scene = this.scene(input, opts.size);
    await this.ensureFonts();
    // Scenes with motion but no duration preview as the 5 s clip a video render would produce.
    const ps = await this.prepare(scene, { defaultDuration: opts.duration ?? (hasMotion(scene.layers) ? 5 : 0) });
    const images = await this.loadImages(ps);
    const count = ps.duration > 0 ? Math.max(1, opts.frames ?? 9) : 1;
    const thumbW = opts.width ?? 360;
    const scale = Math.min(1, thumbW / ps.width);
    const tw = Math.round(ps.width * scale), th = Math.round(ps.height * scale);
    const times = count === 1 ? [this.heroTime(ps)] : Array.from({ length: count }, (_, i) => Math.min(ps.duration - 1 / ps.fps, (i / (count - 1)) * ps.duration));
    // One decode pass per video layer for all sampled times, instead of one seek per thumbnail.
    const prefetched = new Map<string, RgbaImage | null>();
    if (this.backend.videoFramesAt && times.length > 1) {
      await Promise.all(
        ps.videos.map(async (pl) => {
          const l = pl.layer as Extract<typeof pl.layer, { type: "video" }>;
          const locals = times.map((t) => videoLocalTime(pl, t));
          const want = locals.map((x, i) => [x, i] as const).filter(([x]) => x !== null) as [number, number][];
          const d = decodeSize(pl, scale);
          const got = await this.backend.videoFramesAt!(l.src, want.map(([x]) => x), { width: d.w, height: d.h, fit: l.fit ?? "cover" });
          want.forEach(([, i], k) => prefetched.set(`${pl.id}@${times[i]}`, got[k] ?? null));
          locals.forEach((x, i) => x === null && prefetched.set(`${pl.id}@${times[i]}`, null));
        }),
      );
    }
    const stopSources = await this.startSources(ps, scale);
    const nodes: TNode[] = [];
    try {
      for (const t of times) nodes.push(await this.frameAt(ps, t, scale, prefetched)); // sources run in time order
    } finally {
      await stopSources();
    }
    const timeCss = hasTimeCss(ps.css);
    const shotBySig = new Map<string, Promise<RgbaImage>>();
    const shots = await Promise.all(
      nodes.map((node, i) => {
        const timeMs = Math.round(times[i]! * 1000);
        const sig = frameSignature(node, timeCss ? timeMs : 0);
        let p = shotBySig.get(sig);
        if (!p) {
          p = this.backend
            .render(node, { width: ps.width, height: ps.height, format: "raw", dpr: scale, images, css: ps.css, timeMs })
            .then((raw) => ({ width: tw, height: th, data: raw }) satisfies RgbaImage);
          shotBySig.set(sig, p);
        }
        return p;
      }),
    );
    const cols = Math.min(count, opts.columns ?? Math.ceil(Math.sqrt(count)));
    const rows = Math.ceil(count / cols);
    const gap = 8, label = count > 1 ? 22 : 0;
    const W = cols * tw + (cols + 1) * gap, H = rows * (th + label) + (rows + 1) * gap;
    const grid: TNode = {
      type: "container",
      style: { width: W, height: H, backgroundColor: "#111", display: "flex", flexWrap: "wrap", padding: gap / 2, gap: 0 },
      children: shots.map((img, i) => ({
        type: "container",
        style: { width: tw + gap, height: th + label + gap, padding: gap / 2, display: "flex", flexDirection: "column" },
        children: [
          { type: "image", src: img, style: { width: tw, height: th } },
          ...(label ? [{ type: "text" as const, text: `${times[i]!.toFixed(2)}s`, style: { fontSize: 13, color: "#bbb", height: label, paddingTop: 4 } }] : []),
        ],
      })),
    };
    const data = await this.backend.render(grid, { width: W, height: H, format: "png" });
    return { data, format: "png", mime: "image/png", ext: "png", width: W, height: H, duration: ps.duration, frames: count, key: ps.key, ms: now() - t0, cached: false, engine: this.backend.name, scene: ps.scene, times };
  }

  /** Multi-page PDF. Each page is a scene (or template input); pages may differ in size. */
  async document(pages: RenderInput[], opts: { size?: SizeInput; title?: string } = {}): Promise<RenderResult> {
    const t0 = now();
    await this.ensureFonts();
    const prepared = await Promise.all(pages.map((p) => this.prepare(this.scene(p, opts.size), { defaultDuration: 0 })));
    const imgs = (await Promise.all(prepared.map((ps) => this.loadImages(ps)))).flat();
    const hasSources = prepared.some((ps) => ps.sources.length > 0);
    let nodes: TNode[];
    if (hasSources) {
      nodes = [];
      for (const ps of prepared) {
        const stop = await this.startSources(ps, 1);
        try {
          nodes.push(await this.frameAt(ps, this.heroTime(ps), 1));
        } finally {
          await stop();
        }
      }
    } else {
      nodes = await Promise.all(prepared.map((ps) => this.frameAt(ps, this.heroTime(ps), 1)));
    }
    const { width, height } = prepared[0]!;
    const data = await this.backend.pdf(nodes, { width, height, images: dedupe(imgs), css: [...new Set(prepared.flatMap((p) => p.css))], title: opts.title ?? this.brand.name });
    return { data, format: "pdf", mime: "application/pdf", ext: "pdf", width, height, duration: 0, frames: pages.length, key: hashValue(prepared.map((p) => p.key)), ms: now() - t0, cached: false, engine: this.backend.name, scene: prepared[0]!.scene };
  }

  /** Long-form documents with Typst (Node only). Brand colors and fonts are exposed as sys.inputs. */
  async typst(source: string, inputs: Record<string, string | number> = {}): Promise<RenderResult> {
    if (!this.backend.typst) throw new Error("Typst is only available on the server backend.");
    const t0 = now();
    const key = hashValue({ v: VERSION, brand: this.brandHash, typst: source, inputs });
    const hit = await this.cacheGet(key);
    if (hit) return { ...hit.meta, data: hit.data, scene: { layers: [] }, cached: true, ms: now() - t0, key };
    await this.ensureFonts();
    const brandInputs: Record<string, string> = { brand: JSON.stringify({ name: this.brand.name, colors: this.brand.colors, fonts: this.brand.fonts }) };
    for (const [k, v] of Object.entries(inputs)) brandInputs[k] = typeof v === "string" ? v : JSON.stringify(v);
    const data = await this.backend.typst(source, { inputs: brandInputs });
    const meta = { format: "pdf" as const, mime: "application/pdf", ext: "pdf", width: 0, height: 0, duration: 0, frames: 1, key, engine: this.backend.name };
    await this.cacheSet(key, { data, meta });
    return { ...meta, data, cached: false, ms: now() - t0, scene: { layers: [] } };
  }

  /** Check a scene before rendering: schema, tokens, timing, media, contrast. */
  async validate(input: RenderInput): Promise<ValidationReport> {
    let scene: Scene;
    try {
      scene = this.scene(input);
    } catch (e) {
      return { ok: false, errors: [{ path: "", message: (e as Error).message }], warnings: [] };
    }
    return validate(scene, this.brand, this.backend, [...this.sources.keys()]);
  }

  listTemplates() {
    return [...this.templates.values()].map(describeTemplate);
  }

  /** Warm fonts, wasm and caches so the first real render is fast. */
  async warm() {
    await this.ensureFonts();
    await this.backend.render({ type: "container", style: { width: 8, height: 8 } }, { width: 8, height: 8, format: "raw" });
  }

  /* -------------------------------------------------------------------------------------------
   * Internals
   * -----------------------------------------------------------------------------------------*/

  private ensureFonts() {
    return (this.fontsReady ??= this.backend.registerFonts(this.brand.fontFaces));
  }

  protected prepare(scene: Scene, o: { defaultDuration: number; fps?: number }) {
    const s = o.fps ? { ...scene, fps: scene.fps ?? o.fps } : scene;
    return prepare(s, this.brand, {
      probe: (src) => this.backend.probe(src),
      measureText: (spec) => this.backend.measure(measureNode(spec)),
    }, { strictTokens: this.opts.strictTokens, defaultDuration: o.defaultDuration, brandHash: this.brandHash });
  }

  private async loadImages(ps: PreparedScene): Promise<ImageBytes[]> {
    if (ps.images.size === 0) return [];
    return Promise.all(
      [...ps.images].map(async (src) => {
        let p = this.images.get(src);
        if (p) {
          this.images.delete(src);
          this.images.set(src, p);
        } else {
          p = this.backend.loadBytes(src);
          this.images.set(src, p);
          if (this.images.size > 256) this.images.delete(this.images.keys().next().value!);
          p.catch(() => this.images.delete(src));
        }
        return { src, data: await p };
      }),
    );
  }

  private heroTime(ps: PreparedScene, at?: number) {
    if (at !== undefined) return at;
    if (ps.duration <= 0) return 0;
    const settled = settleTime(allLayers(ps.layers), this.brand);
    return Math.min(Math.max(settled, 0), Math.max(0, ps.duration - 1 / ps.fps));
  }

  /** Run setup for every source a scene uses; returns teardown. */
  private async startSources(ps: PreparedScene, scale: number) {
    const used = new Set<SourceDefinition>();
    for (const pl of ps.sources) {
      const l = pl.layer as Extract<typeof pl.layer, { type: "source" }>;
      const def = this.sources.get(l.source);
      if (!def) throw new Error(`Unknown source "${l.source}". Registered: ${[...this.sources.keys()].join(", ") || "(none)"}`);
      if (!used.has(def)) {
        used.add(def);
        await def.setup?.({ width: px(pl.box!.w * scale), height: px(pl.box!.h * scale), props: l.props ?? {}, brand: this.brand });
      }
    }
    return async () => {
      for (const d of used) await d.teardown?.();
    };
  }

  /** Pixels from every visible source layer at frame `f`. Sources run in order, one at a time. */
  private async sourceFrames(ps: PreparedScene, t: number, f: number, scale: number) {
    const out = new Map<string, RgbaImage | null>();
    for (const pl of ps.sources) {
      if (ps.duration > 0 && (t < pl.start || t >= pl.end)) continue;
      const l = pl.layer as Extract<typeof pl.layer, { type: "source" }>;
      const def = this.sources.get(l.source)!;
      const raw = await def.draw({ t, frame: f, fps: ps.fps, local: t - pl.start, width: px(pl.box!.w * scale), height: px(pl.box!.h * scale), props: l.props ?? {}, brand: this.brand });
      out.set(pl.id, toRgba(raw as any));
    }
    return out;
  }

  /** Frame node at time t, fetching single video frames on demand (for stills). */
  private async frameAt(ps: PreparedScene, t: number, scale: number, prefetched?: Map<string, RgbaImage | null>, tag?: LayerTagger): Promise<TNode> {
    const frames = new Map<string, RgbaImage | null>();
    await Promise.all(
      ps.videos.map(async (pl) => {
        const key = `${pl.id}@${t}`;
        if (prefetched?.has(key)) return frames.set(pl.id, prefetched.get(key)!);
        const local = videoLocalTime(pl, t);
        if (local === null) return frames.set(pl.id, null);
        const l = pl.layer as Extract<typeof pl.layer, { type: "video" }>;
        const d = decodeSize(pl, scale);
        frames.set(pl.id, await this.backend.videoFrameAt(l.src, local, { width: d.w, height: d.h, fit: l.fit ?? "cover" }));
      }),
    );
    const srcs = ps.sources.length ? await this.sourceFrames(ps, t, Math.round(t * ps.fps), scale) : null;
    return compileFrame(ps, t, { video: (id) => frames.get(id), source: (id) => srcs?.get(id) }, tag);
  }

  private frameRange(ps: PreparedScene, o: RenderOptions): [number, number] {
    const [from, to] = o.frames ?? [0, ps.frames];
    return [Math.max(0, from), Math.min(ps.frames, to)];
  }

  private async renderVideo(ps: PreparedScene, format: "mp4" | "webm", images: ImageBytes[], scale: number, o: RenderOptions) {
    const w = even(ps.width * scale), h = even(ps.height * scale);
    const [from, to] = this.frameRange(ps, o);
    const partial = from !== 0 || to !== ps.frames;
    if (this.backend.encodeNodeVideo) {
      const nb = this.backend.supportsBaseVideo && this.fastPaths ? baseVideoPlan(ps, from / ps.fps) : null;
      const sink = await this.backend.encodeNodeVideo({
        width: w, height: h, fps: ps.fps, format, quality: o.quality ?? 75, duration: (to - from) / ps.fps,
        audio: partial ? [] : audioPlanFor(ps), base: nb?.video, signal: o.signal,
        renderWidth: Math.round(ps.width * scale), renderHeight: Math.round(ps.height * scale), dpr: scale, css: ps.css, images,
      });
      if (sink) return this.renderNodeVideo(nb ? overlayScene(ps, nb.pl) : ps, sink, scale, o, from, to);
    }
    const base = this.backend.supportsBaseVideo && this.fastPaths ? baseVideoPlan(ps, from / ps.fps) : null;
    const framePs = base ? overlayScene(ps, base.pl) : ps;
    const staticAfter = this.backend.supportsStaticTail && this.fastPaths ? computeStaticAfter(framePs) : null;
    const stopFrame = staticAfter !== null ? Math.min(to, Math.max(from + 1, Math.ceil(staticAfter * ps.fps) + 1)) : to;
    const staticTail = stopFrame < to;
    const sink = await this.backend.encodeVideo({
      width: w, height: h, fps: ps.fps, format, quality: o.quality ?? 75, duration: (to - from) / ps.fps,
      audio: partial ? [] : audioPlanFor(ps), base: base?.video, staticTail, draft: scale <= 0.5, partial, signal: o.signal,
    });
    const srcW = Math.round(ps.width * scale), srcH = Math.round(ps.height * scale);
    const exactSize = srcW === w && srcH === h;
    try {
      const { rendered } = await renderFramesPipelined(this.backend, framePs, {
        from,
        stopFrame,
        totalTo: to,
        scale,
        images,
        signal: o.signal,
        onProgress: o.onProgress,
        sourceFrames: (t, f) => this.sourceFrames(framePs, t, f, scale),
        onFrame: (data) => sink.add(exactSize ? data : cropRgba(data, srcW, srcH, w, h)),
      });
      this.lastStats = { frames: to - from, rendered };
      return { data: await sink.finish(), frames: to - from };
    } catch (e) {
      sink.abort();
      throw e;
    }
  }

  /** Native path: compiled frames go straight to the backend; duplicates become holds. */
  private async renderNodeVideo(ps: PreparedScene, sink: NodeVideoSink, scale: number, o: RenderOptions, from: number, to: number) {
    const readers = ps.videos.length ? openVideoReaders(this.backend, ps, scale) : null;
    const timeCss = hasTimeCss(ps.css);
    const inflight: Promise<void>[] = [];
    let prevSig: string | null = null;
    let rendered = 0, lastCoded = from;
    const composite = !!sink.layers && this.compositor && canCompositeLayers(ps) && mostlyMoving(ps, from, to, timeCss);
    const staticAfter = this.fastPaths ? computeStaticAfter(ps) : null;
    const stopFrame = staticAfter !== null ? Math.min(to, Math.max(from + 1, Math.ceil(staticAfter * ps.fps) + 1)) : to;
    try {
      for (let f = from; f < to; f++) {
        o.signal?.throwIfAborted();
        if (f >= stopFrame && prevSig !== null) {
          const code = f >= to - 2 || f - lastCoded >= ps.fps;
          const p = sink.hold(f - from, code);
          if (code) lastCoded = f;
          p.catch(() => {});
          inflight.push(p);
          if (inflight.length >= sink.window) await inflight.shift();
          if ((f - from) % 30 === 0) o.onProgress?.({ frame: f - from, frames: to - from });
          continue;
        }
        let vf: Map<string, RgbaImage | null> | null = null;
        if (ps.videos.length) {
          vf = new Map();
          for (const pl of ps.videos) vf.set(pl.id, await readers!.fetch(pl.id, f));
        }
        const sf = ps.sources.length ? await this.sourceFrames(ps, f / ps.fps, f, scale) : null;
        const media = { video: (id: string) => vf?.get(id), source: (id: string) => sf?.get(id) };
        const timeMs = Math.round((f / ps.fps) * 1000);
        let node: TNode | null = null, lf: LayerFrame | null = null, sig: string;
        if (composite) {
          lf = layerFrame(ps, f / ps.fps, media, timeCss ? timeMs : 0);
          sig = lf.baseKey + "|" + lf.layers.map((l) => `${l.key}@${l.x},${l.y},${l.scale},${l.rotate},${l.opacity}`).join("|");
        } else {
          node = compileFrame(ps, f / ps.fps, media);
          sig = frameSignature(node, timeCss ? timeMs : 0);
        }
        let p: Promise<void>;
        if (sig === prevSig) {
          // Held frames cost nothing, but code one per second and the last two: tools that
          // re-encode (ffmpeg, upload pipelines) ignore a final sample's duration and extend the
          // last frame by the gap before it, so the clip must end on two consecutive frames.
          const code = f >= to - 2 || f - lastCoded >= ps.fps;
          p = sink.hold(f - from, code);
          if (code) lastCoded = f;
        } else {
          rendered++;
          prevSig = sig;
          lastCoded = f;
          p = lf ? sink.layers!(lf, f - from, timeMs) : sink.frame(node!, f - from, timeMs);
        }
        p.catch(() => {});
        inflight.push(p);
        if (inflight.length >= sink.window) await inflight.shift();
        if ((f - from) % 30 === 0) o.onProgress?.({ frame: f - from, frames: to - from });
      }
      await Promise.all(inflight);
      const data = await sink.finish(to - from);
      this.lastStats = { frames: to - from, rendered };
      return { data, frames: to - from };
    } catch (e) {
      await Promise.allSettled(inflight);
      sink.abort();
      throw e;
    } finally {
      readers?.close();
    }
  }

  private async renderAnimation(ps: PreparedScene, format: Format, images: ImageBytes[], scale: number, o: RenderOptions) {
    const [from, to] = this.frameRange(ps, o);
    const staticAfter = this.fastPaths ? computeStaticAfter(ps) : null;
    const stopFrame = staticAfter !== null ? Math.min(to, Math.max(from + 1, Math.ceil(staticAfter * ps.fps) + 1)) : to;
    const readers = ps.videos.length ? openVideoReaders(this.backend, ps, scale) : null;
    const timeCss = hasTimeCss(ps.css);
    const ms = (i: number) => Math.round(((i + 1) * 1000) / ps.fps) - Math.round((i * 1000) / ps.fps);
    const unique: TNode[] = [];
    const durations: number[] = [];
    let prev: string | null = null;
    try {
      for (let f = from; f < stopFrame; f++) {
        let vf: Map<string, RgbaImage | null> | null = null;
        if (ps.videos.length) {
          vf = new Map();
          for (const pl of ps.videos) vf.set(pl.id, await readers!.fetch(pl.id, f));
        }
        const t = f / ps.fps;
        const sf = ps.sources.length ? await this.sourceFrames(ps, t, f, scale) : null;
        const node = compileFrame(ps, t, { video: (id) => vf?.get(id), source: (id) => sf?.get(id) });
        const sig = frameSignature(node, timeCss ? Math.round(t * 1000) : 0);
        if (sig === prev) durations[durations.length - 1]! += ms(f);
        else {
          unique.push(node);
          durations.push(ms(f));
          prev = sig;
        }
      }
    } finally {
      readers?.close();
    }
    if (stopFrame < to && durations.length > 0) {
      durations[durations.length - 1]! += Math.round((to * 1000) / ps.fps) - Math.round((stopFrame * 1000) / ps.fps);
    }
    this.lastStats = { frames: to - from, rendered: unique.length };
    const data = await this.backend.renderAnimation(unique, { width: ps.width, height: ps.height, fps: ps.fps, durations, format: format === "webp-animated" ? "webp" : (format as "gif" | "apng"), dpr: scale, quality: o.quality, images, css: ps.css });
    return { data, frames: to - from };
  }

  private async cacheGet(key: string) {
    const m = this.mem.get(key);
    if (m) {
      this.mem.delete(key);
      this.mem.set(key, m);
      return m;
    }
    const s = await this.opts.store?.get(key);
    if (s) this.memPut(key, s);
    return s ?? null;
  }

  private async cacheSet(key: string, v: { data: Uint8Array; meta: any }) {
    this.memPut(key, v);
    await this.opts.store?.set(key, v);
  }

  private memPut(key: string, v: { data: Uint8Array; meta: any }) {
    if (!this.memLimit || v.data.byteLength > this.memLimit / 4) return;
    this.mem.set(key, v);
    this.memBytes += v.data.byteLength;
    for (const [k, old] of this.mem) {
      if (this.memBytes <= this.memLimit) break;
      this.mem.delete(k);
      this.memBytes -= old.data.byteLength;
    }
  }
}

/* ---------------------------------------------------------------------------------------------
 * helpers
 * -------------------------------------------------------------------------------------------*/

/**
 * Does most of the clip change frame to frame? Samples adjacent-frame pairs. The compositor pays
 * off when nearly every frame is new (continuous motion: Ken Burns, CSS animation, bobbing
 * characters); when motion settles quickly, held frames already cost nothing and whole-frame
 * rendering uses less memory.
 */
function mostlyMoving(ps: PreparedScene, from: number, to: number, timeCss: boolean): boolean {
  if (ps.videos.length || ps.sources.length) return false; // pixels come from outside; keep it simple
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

/** 53-bit string hash (cyrb53): content keys for layer rasters. */
function hash53(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" + str.length.toString(36);
}

/** A frame as cached layers + poses. HTML layers are keyed by time when scene CSS animates. */
function layerFrame(ps: PreparedScene, t: number, media: Parameters<typeof compileFrame>[2], timeMs: number): LayerFrame {
  const { base, layers } = compileLayers(ps, t, media);
  const byId = new Map(ps.layers.map((pl) => [pl.id, pl]));
  return {
    baseKey: hash53(frameSignature(base, 0)),
    base,
    layers: layers.map((l) => {
      const timed = timeMs && hasHtml(byId.get(l.id)!.layer);
      return { key: hash53(frameSignature(l.node, timed ? timeMs : 0)), node: l.node, path: l.path, ...l.pose };
    }),
  };
}

function hasHtml(l: Scene["layers"][number]): boolean {
  return l.type === "node" || (l.type === "group" && l.children.some(hasHtml));
}
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function dedupe(imgs: ImageBytes[]) {
  const m = new Map<string, ImageBytes>();
  for (const i of imgs) m.set(i.src, i);
  return [...m.values()];
}

export function createStudio(backend: Backend, opts: StudioOptions) {
  return new Studio(backend, opts);
}
