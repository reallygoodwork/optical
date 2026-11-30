/**
 * Native backend: rasterises with Takumi and encodes H.264 in-process (Rust, libx264), so video
 * frames never cross into JS or through an ffmpeg pipe. Everything else (measure, SVG, GIF/APNG,
 * PDF, media decode, audio) is inherited from NodeBackend.
 */
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { ImageBytes, LayerFrame, NodeVideoEncodeOptions, NodeVideoSink, RenderFrameOptions } from "../core/backend.js";
import type { TNode } from "../core/compile.js";
import type { StudioOptions } from "../core/studio.js";
import { NodeBackend, NodeStudio, baseDecodeArgs, type NodeBackendOptions } from "../node/index.js";

interface FrameIn { key: string; width: number; height: number; data: Buffer }
interface NativeVideoJob {
  addFrame(seq: number, pts: number, nodeJson: string | null, timeMs?: number, frames?: FrameIn[]): Promise<void>;
  addLayers(seq: number, pts: number, payload: string, timeMs?: number, frames?: FrameIn[]): Promise<void>;
  layerStats(): number[];
  finish(endFrame: number): Promise<Buffer>;
  abort(): void;
}
interface Reservation { release(): void }
export interface NativeEngine {
  tryReserve(bytes: number, job: boolean): Reservation | null;
  estimateVideoBytes(opts: Parameters<NativeEngine["openVideo"]>[0]): number;
  setMaxJobs(n: number): void;
  /** H.264 encoders usable here, best first. */
  encoders(): string[];
  joinMp4(chunks: Buffer[]): Buffer;
  registerFont(name: string, data: Buffer, weight?: number, italic?: boolean): void;
  putImage(src: string, data: Buffer): void;
  hasImage(src: string): boolean;
  render(nodeJson: string, opts: { width: number; height: number; dpr?: number; format: string; quality?: number; css?: string[]; timeMs?: number }, frames?: FrameIn[]): Promise<Buffer>;
  openVideo(opts: { width: number; height: number; renderWidth: number; renderHeight: number; dpr?: number; fps: number; crf?: number; preset?: string; threads?: number; lookahead?: number; bframes?: number; keyint?: number; css?: string[]; inFlight?: number; baseArgs?: string[]; ffmpeg?: string; encoder?: string }, reservation?: Reservation): Promise<NativeVideoJob>;
  setMemoryBudget(mb: number): void;
  memory(): { reservedMb: number; budgetMb: number; jobs: number; maxJobs: number };
}

let cached: NativeEngine | null | undefined;
let mod: any;
const loadEngineModule = () => mod;
let loadedFrom: string | null = null;

/** npm package holding the prebuilt engine for this machine, or null where none is published. */
export function enginePackage(): string | null {
  const { platform, arch } = process;
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return `@reallygoodwork/optical-engine-darwin-${arch}`;
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    // prebuilt engines are glibc; musl (Alpine) builds from source
    const glibc = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime;
    return glibc ? `@reallygoodwork/optical-engine-linux-${arch}-gnu` : null;
  }
  return null;
}

/**
 * Load the engine, or null when there's none for this machine. Looks in order at
 * $OPTICAL_ENGINE_PATH, a local build (`npm run build:engine` → engine/optical-engine.node), then
 * the prebuilt optional dependency npm installed for this platform.
 */
export function loadEngine(): NativeEngine | null {
  if (cached !== undefined) return cached;
  const require = createRequire(import.meta.url);
  const candidates: string[] = [];
  if (process.env.OPTICAL_ENGINE_PATH) candidates.push(process.env.OPTICAL_ENGINE_PATH);
  candidates.push(fileURLToPath(new URL("../../engine/optical-engine.node", import.meta.url)));
  const pkg = enginePackage();
  if (pkg) candidates.push(pkg);
  cached = null;
  for (const c of candidates) {
    try {
      mod = require(c);
      cached = new mod.Engine() as NativeEngine;
      loadedFrom = c;
      break;
    } catch {
      // not built / not installed here: try the next
    }
  }
  return cached;
}

/** Where the engine was loaded from (a path or package name), for diagnostics. */
export const engineSource = () => (loadEngine(), loadedFrom);

/*
 * Admission: every job reserves its memory (and video jobs an encoder slot) before starting.
 * When the budget is spent, callers wait here, asynchronously, so a burst of requests queues
 * instead of piling frames into RAM. Waiting never occupies a worker thread.
 */
const waiters = new Set<() => void>();
const wake = () => [...waiters].forEach((w) => w());
async function admit(engine: NativeEngine, bytes: number, job: boolean, signal?: AbortSignal): Promise<Reservation> {
  for (;;) {
    signal?.throwIfAborted();
    const r = engine.tryReserve(bytes, job);
    if (r) return r;
    // woken when a job in this process finishes; the timeout covers releases from other threads
    await new Promise<void>((res) => {
      const done = () => (waiters.delete(done), clearTimeout(t), res());
      const t = setTimeout(done, 25);
      waiters.add(done);
    });
  }
}

export interface NativeBackendOptions extends NodeBackendOptions {
  /** Encode every frame instead of holding repeated ones (constant frame rate). Default false. */
  constantFrameRate?: boolean;
  /**
   * H.264 encoder: "auto" (default) uses x264 when the engine was built with it and libx264 is
   * installed, otherwise OpenH264 (BSD, always built in). Env OPTICAL_ENCODER overrides.
   */
  encoder?: "auto" | "x264" | "openh264";
  /** Encoder threads per job. Default min(4, cores). */
  encoderThreads?: number;
  /**
   * x264 B-frames. Default: 3 (as x264 veryfast) for constant-frame-rate output, 0 for variable
   * frame rate, where B-frames across held frames make ffmpeg-based re-encoders (upload
   * pipelines) mistime the clip's end.
   */
  bframes?: number;
  /**
   * Composite cached layer rasters with per-frame transforms instead of rasterising every frame
   * whole (default true; env OPTICAL_COMPOSITOR=0 turns it off).
   */
  compositor?: boolean;
  /** Process-wide memory budget for native jobs in MB (default: half of RAM / cgroup limit; env OPTICAL_MEMORY_MB). */
  memoryBudgetMB?: number;
  /** Video encoders running at once, process-wide (default: cores / 2; env OPTICAL_MAX_JOBS). Others queue. */
  maxJobs?: number;
}

export class NativeBackend extends NodeBackend {
  readonly engine: NativeEngine;
  private putImages = new Map<string, Uint8Array>();
  private bytesKeys = new WeakMap<Uint8Array, string>();
  private readonly n: NativeBackendOptions;

  constructor(o: NativeBackendOptions = {}) {
    super({ concurrency: availableParallelism(), ...o });
    const e = loadEngine();
    if (!e) throw new Error(`Optical native engine not available for ${process.platform}-${process.arch}: no prebuilt package installed${enginePackage() ? ` (${enginePackage()})` : ""}. Build one with \`npm run build:engine\` (Rust), or use createNodeStudio.`);
    this.engine = e;
    this.n = o;
    if (o.memoryBudgetMB) e.setMemoryBudget(o.memoryBudgetMB);
    if (o.maxJobs) e.setMaxJobs(o.maxJobs);
  }

  override async registerFonts(faces: Parameters<NodeBackend["registerFonts"]>[0]) {
    const before = this.fontBytes.length;
    await super.registerFonts(faces);
    for (const f of this.fontBytes.slice(before)) this.engine.registerFont(f.family, buf(f.data), f.weight, f.style === "italic");
  }

  /** Node tree → JSON for the engine; pixel buffers travel beside it, encoded images are decoded once. */
  private serialize(node: TNode, images?: ImageBytes[]) {
    for (const i of images ?? []) {
      if (this.putImages.get(i.src) !== i.data) {
        this.engine.putImage(i.src, buf(i.data));
        this.putImages.set(i.src, i.data);
      }
    }
    const frames: FrameIn[] = [];
    const json = JSON.stringify(node, (_k, v) => {
      if (v && typeof v === "object") {
        if (v.data instanceof Uint8Array && typeof v.width === "number" && typeof v.height === "number") {
          const key = `optical-px://${frames.length}`;
          frames.push({ key, width: v.width, height: v.height, data: buf(v.data) });
          return key;
        }
        if (v instanceof Uint8Array) {
          let key = this.bytesKeys.get(v);
          if (!key) {
            key = `optical-bytes://${createHash("sha1").update(v).digest("hex")}`;
            if (!this.engine.hasImage(key)) this.engine.putImage(key, buf(v));
            this.bytesKeys.set(v, key);
          }
          return key;
        }
      }
      return v;
    });
    return { json, frames };
  }

  /** Join chunks natively (no ffmpeg concat); audio, if any, is laid under afterwards. */
  override async join(chunks: Uint8Array[], o: { format: "mp4" | "webm"; duration: number; audio: Parameters<NodeBackend["join"]>[1]["audio"] }) {
    if (o.format !== "mp4") return super.join(chunks, o);
    let video: Uint8Array;
    try {
      video = this.engine.joinMp4(chunks.map(buf));
    } catch {
      return super.join(chunks, o); // chunks from another encoder
    }
    return o.audio.length ? this.muxAudio(video, { format: "mp4", duration: o.duration, audio: o.audio }) : video;
  }

  override async render(node: TNode, o: RenderFrameOptions) {
    const dpr = o.dpr ?? 1;
    const { json, frames } = this.serialize(node, o.images);
    const width = Math.round(o.width * dpr), height = Math.round(o.height * dpr);
    const r = await admit(this.engine, width * height * 12 + 2 ** 21, false, o.signal);
    try {
      return await this.engine.render(json, { width, height, dpr, format: o.format, quality: o.quality, css: o.css, timeMs: o.timeMs }, frames);
    } finally {
      r.release();
      wake();
    }
  }

  async encodeNodeVideo(o: NodeVideoEncodeOptions): Promise<NodeVideoSink | null> {
    if (o.format !== "mp4") return null;
    const window = Math.max(2, this.concurrency);
    const crf = Math.round(35 - (Math.max(0, Math.min(100, o.quality)) / 100) * 20);
    // With a background video every frame is a new picture: holds still encode (overlay unchanged).
    const cfr = !!this.n.constantFrameRate || !!o.base;
    for (const i of o.images) if (this.putImages.get(i.src) !== i.data) (this.engine.putImage(i.src, buf(i.data)), this.putImages.set(i.src, i.data));
    const vopts = {
      width: o.width, height: o.height, renderWidth: o.renderWidth, renderHeight: o.renderHeight, dpr: o.dpr, fps: o.fps, crf,
      encoder: process.env.OPTICAL_ENCODER ?? this.n.encoder ?? "auto",
      preset: this.n.x264Preset, threads: this.n.encoderThreads, bframes: this.n.bframes ?? (cfr ? 3 : 0), css: o.css, inFlight: window,
      ...(o.base ? { baseArgs: baseDecodeArgs(o.base, o.width, o.height, o.fps, Math.round(o.duration * o.fps)), ffmpeg: this.ffmpeg } : {}),
    };
    const reservation = await admit(this.engine, this.engine.estimateVideoBytes(vopts), true, o.signal);
    let job: NativeVideoJob;
    try {
      job = await this.engine.openVideo(vopts, reservation);
    } catch (e) {
      reservation.release();
      wake();
      throw e;
    }
    let seq = 0;
    return {
      window,
      frame: (node, pts, timeMs) => {
        const { json, frames } = this.serialize(node);
        return job.addFrame(seq++, pts, json, timeMs, frames);
      },
      ...(this.n.compositor === false || process.env.OPTICAL_COMPOSITOR === "0" ? {} : {
        layers: (frame: LayerFrame, pts: number, timeMs: number) => {
          const { json, frames } = this.serialize(frame as unknown as TNode);
          return job.addLayers(seq++, pts, json, timeMs, frames);
        },
      }),
      hold: (pts, code) => (cfr || code ? job.addFrame(seq++, pts, null) : Promise.resolve()),
      finish: async (frames) => {
        const mp4 = await job.finish(frames).finally(wake);
        if (process.env.OPTICAL_PROFILE) console.error("layers rasterised/composited:", job.layerStats(), "frames", frames, "ms raster/composite/convert/encode:", (loadEngineModule() as any)?.profileMs?.().map(Math.round));
        const video = new Uint8Array(mp4.buffer, mp4.byteOffset, mp4.byteLength);
        return o.audio.length ? this.muxAudio(video, { format: "mp4", duration: o.duration, audio: o.audio }) : video;
      },
      abort: () => (job.abort(), wake()),
    };
  }
}

const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);

/** Whether the native engine is built and loadable here. */
export const nativeAvailable = () => loadEngine() !== null;

export function createNativeStudio(opts: StudioOptions & { backend?: NativeBackendOptions }): NodeStudio {
  return new NodeStudio(new NativeBackend(opts.backend), opts);
}

export { loadBrand } from "../node/index.js";
