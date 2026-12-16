import { Renderer } from "@takumi-rs/core";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, dirname, resolve, isAbsolute } from "node:path";
import type { AudioClip, Backend, BaseVideo, FontFaceInput, ImageBytes, VideoEncodeOptions, VideoReader, VideoReadOptions, VideoSink } from "../core/backend.js";
import type { RgbaImage, TNode } from "../core/compile.js";
import type { MediaInfo } from "../core/prepare.js";
import { Studio, type RenderInput, type StudioOptions } from "../core/studio.js";
import { audioPlanFor } from "../core/audio.js";

export interface NodeBackendOptions {
  /** ffmpeg binary. Default: $OPTICAL_FFMPEG, $FFMPEG_PATH, then "ffmpeg" on PATH. */
  ffmpeg?: string;
  ffprobe?: string;
  /** Frames rendered in parallel. Default: 2 × cores, max 16. */
  concurrency?: number;
  /** x264 preset. "veryfast" is the sweet spot for speed vs size. */
  x264Preset?: string;
  /** Hardware H.264 encoder for MP4: "none" (default, deterministic libx264), "auto", "videotoolbox", or "nvenc". */
  hwaccel?: "none" | "auto" | "videotoolbox" | "nvenc";
  /** Extra font directories for Typst. */
  typstFontPaths?: string[];
  /** Fetch implementation for remote media (default global fetch). */
  fetch?: typeof fetch;
}

export class NodeBackend implements Backend {
  readonly name = "node" as const;
  readonly supportsBaseVideo: boolean = true;
  readonly supportsStaticTail: boolean = true;
  readonly supportsHolds = true;
  readonly concurrency: number;
  readonly renderer = new Renderer();
  readonly ffmpeg: string;
  private ffprobe: string;
  private probes = new Map<string, Promise<MediaInfo>>();
  private stills = new Map<string, Promise<RgbaImage | null>>();
  protected fontBytes: { family: string; data: Uint8Array; weight?: number; style?: "normal" | "italic" }[] = [];
  private pdfRenderer: Promise<any> | null = null;
  private pdfFontCount = 0;
  private typstCompiler: any = null;
  private detectedHwCodec: Promise<"h264_videotoolbox" | "h264_nvenc" | null> | null = null;

  constructor(private readonly o: NodeBackendOptions = {}) {
    this.concurrency = o.concurrency ?? Math.min(16, availableParallelism() * 2);
    this.ffmpeg = o.ffmpeg ?? process.env.OPTICAL_FFMPEG ?? process.env.FFMPEG_PATH ?? "ffmpeg";
    this.ffprobe = o.ffprobe ?? process.env.OPTICAL_FFPROBE ?? process.env.FFPROBE_PATH ?? this.ffmpeg.replace(/ffmpeg(\.exe)?$/, "ffprobe$1");
  }

  async registerFonts(faces: FontFaceInput[]) {
    await Promise.all(
      faces.map(async (f) => {
        const data = await this.loadBytes(f.src);
        this.fontBytes.push({ family: f.family, data, weight: f.weight, style: f.style });
        await this.renderer.registerFont({ name: f.family, data, weight: f.weight, style: f.style } as any);
      }),
    );
  }

  async loadBytes(src: string): Promise<Uint8Array> {
    if (src.startsWith("data:")) {
      const [, meta, body] = /^data:([^,]*),(.*)$/s.exec(src) ?? [];
      return meta?.endsWith(";base64") ? Buffer.from(body!, "base64") : Buffer.from(decodeURIComponent(body!));
    }
    if (/^https?:\/\//.test(src)) {
      const res = await (this.o.fetch ?? fetch)(src);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${src}`);
      return new Uint8Array(await res.arrayBuffer());
    }
    return readFile(src.startsWith("file://") ? new URL(src) : src);
  }

  probe(src: string): Promise<MediaInfo> {
    let p = this.probes.get(src);
    if (!p) {
      p = run(this.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", mediaPath(src)]).then((out) => {
        const j = JSON.parse(out.toString());
        const v = j.streams?.find((s: any) => s.codec_type === "video");
        const a = j.streams?.find((s: any) => s.codec_type === "audio");
        const [num, den] = String(v?.avg_frame_rate ?? "0/1").split("/").map(Number);
        return {
          duration: Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0),
          width: v?.width ?? 0,
          height: v?.height ?? 0,
          hasAudio: !!a,
          hasVideo: !!v,
          fps: den ? num! / den : undefined,
        };
      });
      this.probes.set(src, p);
      p.catch(() => this.probes.delete(src));
    }
    return p;
  }

  async render(node: TNode, o: { width: number; height: number; format: "png" | "jpeg" | "webp" | "raw"; quality?: number; dpr?: number; images?: ImageBytes[]; css?: string[]; timeMs?: number; signal?: AbortSignal }): Promise<Uint8Array> {
    const dpr = o.dpr ?? 1;
    return this.renderer.render(node as any, { width: Math.round(o.width * dpr), height: Math.round(o.height * dpr), format: o.format, quality: o.quality, devicePixelRatio: dpr, images: o.images?.length ? o.images : undefined, css: o.css?.length ? o.css : undefined, timeMs: o.timeMs, signal: o.signal } as any);
  }

  renderSvg(node: TNode, o: { width: number; height: number; images?: ImageBytes[]; css?: string[] }) {
    return this.renderer.renderSvg(node as any, { width: o.width, height: o.height, images: o.images?.length ? o.images : undefined, css: o.css?.length ? o.css : undefined } as any);
  }

  async measure(node: TNode) {
    const m = await this.renderer.measure(node as any, {});
    return { width: m.width, height: m.height };
  }

  async measureLayout(node: TNode, o: { width: number; height: number; images?: ImageBytes[]; css?: string[] }) {
    return (await this.renderer.measure(node as any, { width: o.width, height: o.height, images: o.images?.length ? o.images : undefined, css: o.css?.length ? o.css : undefined } as any)) as any;
  }

  renderAnimation(frames: TNode[], o: { width: number; height: number; fps: number; durations?: number[]; format: "gif" | "apng" | "webp"; dpr?: number; quality?: number; images?: ImageBytes[]; css?: string[] }) {
    return this.renderer.renderAnimation({
      scenes: frames.map((node, i) => ({ node: node as any, durationMs: o.durations?.[i] ?? Math.round(((i + 1) * 1000) / o.fps) - Math.round((i * 1000) / o.fps) })),
      width: Math.round(o.width * (o.dpr ?? 1)), height: Math.round(o.height * (o.dpr ?? 1)), fps: o.fps, format: o.format, devicePixelRatio: o.dpr ?? 1,
      ...(o.format === "webp" ? { quality: o.quality ?? 80 } : {}),
      images: o.images?.length ? o.images : undefined,
      css: o.css?.length ? o.css : undefined,
    });
  }

  async pdf(pages: TNode[], o: { width: number; height: number; images?: ImageBytes[]; title?: string; css?: string[] }) {
    this.pdfRenderer ??= (async () => {
      const { PdfRenderer } = await import("takumi-pdf");
      return new PdfRenderer();
    })();
    const r = await this.pdfRenderer;
    if (this.pdfFontCount < this.fontBytes.length) {
      const pending = this.fontBytes.slice(this.pdfFontCount);
      this.pdfFontCount = this.fontBytes.length;
      await Promise.all(pending.map((f) => r.registerFont({ name: f.family, data: f.data, weight: f.weight, style: f.style } as any)));
    }
    const common = {
      images: o.images?.length ? o.images : undefined,
      css: o.css?.length ? o.css : undefined,
      metadata: o.title ? { title: o.title } : undefined,
    };
    if (pages.length === 1) {
      return r.render(pages[0] as any, { viewport: { width: o.width, height: o.height }, ...common });
    }
    const doc: TNode = {
      type: "container",
      style: { display: "flex", flexDirection: "column" },
      children: pages.map((p, i) => ({ ...p, style: { ...(p as any).style, ...(i < pages.length - 1 ? { breakAfter: "page" } : {}) } }) as TNode),
    };
    return r.render(doc as any, { size: { width: o.width, height: o.height }, margin: 0, ...common });
  }

  async openVideo(src: string, o: VideoReadOptions): Promise<VideoReader> {
    const frameBytes = o.width * o.height * 4;
    const self = this;
    let proc: ChildProcess | null = null;
    let reader: ByteReader | null = null;
    let produced = 0;
    const start = () => {
      const args = ["-v", "error", "-nostdin", "-ss", String(o.trimIn)];
      if (o.trimOut !== undefined) args.push("-t", String(Math.max(0.01, o.trimOut - o.trimIn)));
      args.push("-i", mediaPath(src), "-an", "-vf", `setpts=(PTS-STARTPTS)/${o.speed},fps=${o.fps},${fitFilter(o.width, o.height, o.fit)}`, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1");
      proc = spawn(self.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      reader = new ByteReader(proc.stdout!);
    };
    start();
    return {
      async next() {
        let buf = await reader!.read(frameBytes);
        if (!buf && o.loop && produced > 0) {
          proc?.kill("SIGKILL");
          start();
          buf = await reader!.read(frameBytes);
        }
        if (!buf) return null;
        produced++;
        return { width: o.width, height: o.height, data: buf };
      },
      close() {
        proc?.kill("SIGKILL");
      },
    };
  }

  videoFrameAt(src: string, time: number, o: { width: number; height: number; fit: "cover" | "contain" | "fill" }) {
    const key = `${src}|${time.toFixed(3)}|${o.width}x${o.height}|${o.fit}`;
    let p = this.stills.get(key);
    if (!p) {
      p = run(this.ffmpeg, ["-v", "error", "-nostdin", "-ss", String(time), "-i", mediaPath(src), "-an", "-frames:v", "1", "-vf", fitFilter(o.width, o.height, o.fit), "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]).then((buf) =>
        buf.length >= o.width * o.height * 4 ? { width: o.width, height: o.height, data: new Uint8Array(buf.buffer, buf.byteOffset, o.width * o.height * 4) } : null,
      );
      this.stills.set(key, p);
      if (this.stills.size > 512) this.stills.delete(this.stills.keys().next().value!);
    }
    return p;
  }

  /** One ffmpeg pass that keeps only the requested timestamps: far cheaper than N seeks. */
  async videoFramesAt(src: string, times: number[], o: { width: number; height: number; fit: "cover" | "contain" | "fill" }): Promise<(RgbaImage | null)[]> {
    if (times.length <= 1) return Promise.all(times.map((t) => this.videoFrameAt(src, t, o)));
    const info = await this.probe(src);
    if (!info.fps) return Promise.all(times.map((t) => this.videoFrameAt(src, t, o)));
    const clamp = (t: number) => Math.max(0, Math.min(t, Math.max(0, info.duration - 1 / info.fps!)));
    const sorted = [...new Set(times.map(clamp))].sort((a, b) => a - b);
    const start = sorted[0]!;
    const idx = sorted.map((t) => Math.round((t - start) * info.fps!));
    const sel = [...new Set(idx)].map((n) => `eq(n,${n})`).join("+");
    const buf = await run(this.ffmpeg, ["-v", "error", "-nostdin", "-ss", String(start), "-i", mediaPath(src), "-an", "-frames:v", String(idx[idx.length - 1]! + 1), "-vf", `select='${sel}',${fitFilter(o.width, o.height, o.fit)}`, "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
    const size = o.width * o.height * 4;
    const frames = Array.from({ length: Math.floor(buf.length / size) }, (_, i) => ({ width: o.width, height: o.height, data: new Uint8Array(buf.buffer, buf.byteOffset + i * size, size) }));
    const uniq = [...new Set(idx)];
    const byTime = new Map(sorted.map((t, i) => [t, frames[uniq.indexOf(idx[i]!)] ?? frames[frames.length - 1] ?? null]));
    return times.map((t) => byTime.get(clamp(t)) ?? null);
  }

  private async resolveHwCodec(): Promise<"h264_videotoolbox" | "h264_nvenc" | null> {
    const mode = this.o.hwaccel ?? "none";
    if (mode === "none") return null;
    if (mode === "videotoolbox") return "h264_videotoolbox";
    if (mode === "nvenc") return "h264_nvenc";
    this.detectedHwCodec ??= run(this.ffmpeg, ["-v", "error", "-hide_banner", "-encoders"])
      .then((buf) => {
        const txt = buf.toString();
        if (process.platform === "darwin" && txt.includes("h264_videotoolbox")) return "h264_videotoolbox" as const;
        if (txt.includes("h264_nvenc")) return "h264_nvenc" as const;
        return null;
      })
      .catch(() => null);
    return this.detectedHwCodec;
  }

  async encodeVideo(o: VideoEncodeOptions): Promise<VideoSink> {
    const dir = await mkdtemp(join(tmpdir(), "optical-"));
    const out = join(dir, `out.${o.format}`);
    const args = ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${o.width}x${o.height}`, "-r", String(o.fps), "-i", "pipe:0"];
    const filters: string[] = [];
    let vmap = "0:v";
    const picture = [o.base ? "format=yuva420p" : "format=yuv420p"];
    if (o.holds?.length) {
      // N counts piped frames. Restore scene timestamps before expanding to CFR,
      // so held pictures cross the pipe and undergo colour conversion only once.
      let skipped = 0;
      const shifts = o.holds.map(({ after, skip }) => {
        const index = after - skipped;
        skipped += skip;
        return `+${skip}*gt(N,${index})`;
      });
      picture.push(`setpts='N${shifts.join("")}'`);
      if (!o.variableFrameRate) picture.push(`fps=${o.fps}`);
    }
    if (o.base) {
      args.push(...baseInputArgs(o.base, o.fps));
      if (o.holds?.length) filters.push(`[0:v]${picture.join(",")}[overlay]`);
      filters.push(baseFilter(o.base, o.width, o.height, o.fps, !!o.staticTail, o.holds?.length ? "[overlay]" : "[0:v]"));
      vmap = "[v]";
    } else if (o.staticTail || o.holds?.length) {
      if (o.staticTail) picture.push("tpad=stop_mode=clone:stop=-1");
      filters.push(`[0:v]${picture.join(",")}[v]`);
      vmap = "[v]";
    }
    const audio = audioArgs(o.audio, o.duration, o.base ? 2 : 1);
    args.push(...audio.inputs);
    if (audio.filter) filters.push(audio.filter);
    if (filters.length) args.push("-filter_complex", filters.join(";"), "-map", vmap);
    if (audio.filter) args.push("-map", "[aout]");
    const q = Math.max(0, Math.min(100, o.quality));
    if (o.format === "mp4") {
      const crf = Math.round(35 - (q / 100) * 20); // q75 -> crf 20
      const hw = await this.resolveHwCodec();
      if (hw === "h264_videotoolbox") {
        args.push("-c:v", "h264_videotoolbox", "-q:v", String(Math.max(25, Math.min(90, q))), "-pix_fmt", "yuv420p");
      } else if (hw === "h264_nvenc") {
        args.push("-c:v", "h264_nvenc", "-preset", "p3", "-cq", String(crf), "-pix_fmt", "yuv420p");
      } else {
        const preset = this.o.x264Preset ?? (o.draft ? "superfast" : "veryfast");
        args.push("-c:v", "libx264", "-preset", preset, "-crf", String(crf), "-pix_fmt", "yuv420p");
      }
      if (!o.partial) args.push("-movflags", "+faststart");
      if (audio.filter) args.push("-c:a", "aac", "-b:a", "192k");
    } else {
      const crf = Math.round(45 - (q / 100) * 20);
      args.push("-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-crf", String(crf), "-b:v", "0", "-pix_fmt", "yuv420p");
      if (audio.filter) args.push("-c:a", "libopus", "-b:a", "160k");
    }
    if (o.variableFrameRate && o.holds?.length) {
      args.push("-fps_mode", "passthrough");
      // Reordered H.264 pictures can inherit the duration of an earlier long hold.
      if (o.format === "mp4") args.push("-bf", "0");
    }
    args.push("-t", String(o.duration), out);
    const proc = spawn(this.ffmpeg, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr!.on("data", (d) => (stderr += d));
    const exited = new Promise<number>((res) => proc.on("close", (c) => res(c ?? 1)));
    proc.stdin!.on("error", () => {});
    return {
      async add(frame) {
        if (!proc.stdin!.write(frame)) await new Promise<void>((res) => proc.stdin!.once("drain", () => res()));
      },
      async finish() {
        proc.stdin!.end();
        const code = await exited;
        if (code !== 0) {
          await rm(dir, { recursive: true, force: true });
          throw new Error(`ffmpeg encode failed (${code}): ${stderr.slice(-800)}`);
        }
        const data = await readFile(out);
        await rm(dir, { recursive: true, force: true });
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      },
      abort() {
        proc.kill("SIGKILL");
        void rm(dir, { recursive: true, force: true });
      },
    };
  }

  /** Lay audio clips under an encoded video without re-encoding the picture. */
  async muxAudio(video: Uint8Array, o: { format: "mp4" | "webm"; duration: number; audio: AudioClip[] }): Promise<Uint8Array> {
    if (!o.audio.length) return video;
    const dir = await mkdtemp(join(tmpdir(), "optical-mux-"));
    try {
      const vin = join(dir, `v.${o.format}`), out = join(dir, `out.${o.format}`);
      await writeFile(vin, video);
      const audio = audioArgs(o.audio, o.duration);
      await run(this.ffmpeg, ["-v", "error", "-y", "-i", vin, ...audio.inputs, "-filter_complex", audio.filter, "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", o.format === "mp4" ? "aac" : "libopus", "-b:a", o.format === "mp4" ? "192k" : "160k", ...(o.format === "mp4" ? ["-movflags", "+faststart"] : []), "-t", String(o.duration), out]);
      return new Uint8Array(await readFile(out));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async typst(source: string, o: { inputs?: Record<string, string>; fontFiles?: Uint8Array[] }) {
    if (!this.typstCompiler) {
      let mod: any;
      try {
        mod = await import("@myriaddreamin/typst-ts-node-compiler");
      } catch {
        throw new Error("Typst needs the optional dependency @myriaddreamin/typst-ts-node-compiler");
      }
      const fontArgs: any[] = [];
      const fonts = o.fontFiles ?? this.fontBytes.map((f) => f.data);
      if (fonts.length) fontArgs.push({ fontBlobs: fonts.map((f) => Buffer.from(f)) });
      if (this.o.typstFontPaths?.length) fontArgs.push({ fontPaths: this.o.typstFontPaths });
      this.typstCompiler = mod.NodeCompiler.create({ fontArgs });
    }
    const pdf = this.typstCompiler.pdf({ mainFileContent: source, inputs: o.inputs ?? {} });
    return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
  }

  async canEncode() {
    return true;
  }

  /** Join video-only chunks (from `frames: [from, to]` renders) and lay the scene's audio under them. */
  async join(chunks: Uint8Array[], o: { format: "mp4" | "webm"; duration: number; audio: AudioClip[] }): Promise<Uint8Array> {
    const dir = await mkdtemp(join(tmpdir(), "optical-join-"));
    try {
      const list: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const p = join(dir, `c${i}.${o.format}`);
        await writeFile(p, chunks[i]!);
        list.push(`file '${p}'`);
      }
      await writeFile(join(dir, "list.txt"), list.join("\n"));
      const out = join(dir, `out.${o.format}`);
      const audio = audioArgs(o.audio, o.duration);
      const args = ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), ...audio.inputs];
      if (audio.filter) args.push("-filter_complex", audio.filter, "-map", "0:v", "-map", "[aout]", "-c:a", o.format === "mp4" ? "aac" : "libopus");
      args.push("-c:v", "copy", ...(o.format === "mp4" ? ["-movflags", "+faststart"] : []), "-t", String(o.duration), out);
      await run(this.ffmpeg, args);
      return new Uint8Array(await readFile(out));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/* ---------------------------------------------------------------------------------------------
 * Studio for Node
 * -------------------------------------------------------------------------------------------*/

export class NodeStudio extends Studio {
  declare readonly backend: NodeBackend;

  /**
   * Split a video render into `parts` frame ranges. Render each with
   * `studio.render(input, { format, frames })` (on separate workers if you like), then `join`.
   */
  async plan(input: RenderInput, parts: number, o: { fps?: number } = {}) {
    const ps = await this.prepare(this.scene(input), { defaultDuration: 5, fps: o.fps });
    const per = Math.ceil(ps.frames / parts);
    // align chunk boundaries to whole seconds-ish so each chunk starts on a keyframe
    const ranges: [number, number][] = [];
    for (let f = 0; f < ps.frames; f += per) ranges.push([f, Math.min(ps.frames, f + per)]);
    return { frames: ps.frames, fps: ps.fps, duration: ps.frames / ps.fps, ranges };
  }

  async join(input: RenderInput, chunks: Uint8Array[], o: { format?: "mp4" | "webm"; fps?: number } = {}) {
    const ps = await this.prepare(this.scene(input), { defaultDuration: 5, fps: o.fps });
    return this.backend.join(chunks, { format: o.format ?? "mp4", duration: ps.frames / ps.fps, audio: audioPlanFor(ps) });
  }
}

/** Read a brand JSON file, resolving relative font and asset paths against the file's folder. */
export async function loadBrand(file: string) {
  const brand = JSON.parse(await readFile(file, "utf8"));
  const base = dirname(resolve(file));
  const fix = (v: unknown) => (typeof v === "string" && !/^(https?:|data:|file:|\$)/.test(v) && !isAbsolute(v) ? resolve(base, v) : v);
  for (const f of brand.fontFaces ?? []) f.src = fix(f.src);
  for (const k of Object.keys(brand.assets ?? {})) brand.assets[k] = fix(brand.assets[k]);
  return brand;
}

export function createNodeStudio(opts: StudioOptions & { backend?: NodeBackendOptions }): NodeStudio {
  return new NodeStudio(new NodeBackend(opts.backend), opts);
}

/* ---------------------------------------------------------------------------------------------
 * ffmpeg helpers
 * -------------------------------------------------------------------------------------------*/

function mediaPath(src: string) {
  return src.startsWith("file://") ? new URL(src).pathname : src;
}

function fitFilter(w: number, h: number, fit: "cover" | "contain" | "fill") {
  if (fit === "fill") return `scale=${w}:${h}:flags=bicubic,format=rgba`;
  if (fit === "contain") return `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=bicubic,format=rgba,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
  // crop to the target aspect in source space first, then scale: never builds an oversized intermediate
  return `crop='min(iw,ih*${w}/${h})':'min(ih,iw*${h}/${w})',scale=${w}:${h}:flags=bicubic,format=rgba`;
}

function baseInputArgs(b: BaseVideo, fps: number) {
  const a: string[] = [];
  if (b.loop) a.push("-stream_loop", "-1");
  const start = b.trimIn + b.timeOffset * b.speed;
  a.push("-ss", String(start));
  if (b.trimOut !== undefined && !b.loop) a.push("-t", String(Math.max(0.01, b.trimOut - start)));
  a.push("-i", mediaPath(b.src));
  return a;
}

/** [1:v] → speed, fps, cover crop, scale, optional zoom, hold last frame → overlay [0:v] on top → [v] */
function baseFilter(b: BaseVideo, w: number, h: number, fps: number, staticTail: boolean, input: string) {
  const overlay = staticTail ? "overlay=format=yuv420:eof_action=repeat:shortest=0" : "overlay=format=yuv420:shortest=1";
  return `[1:v]${baseChain(b, w, h, fps)}[bg];[bg]${input}${overlay}[v]`;
}

/** ffmpeg arguments that decode a base video to `frames` raw yuv420p frames of w×h on stdout. */
export function baseDecodeArgs(b: BaseVideo, w: number, h: number, fps: number, frames: number) {
  return ["-v", "error", "-nostdin", ...baseInputArgs(b, fps), "-filter_complex", `[0:v]${baseChain(b, w, h, fps)},format=yuv420p[v]`, "-map", "[v]", "-frames:v", String(frames), "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"];
}

function baseChain(b: BaseVideo, w: number, h: number, fps: number) {
  const f: string[] = [`setpts=(PTS-STARTPTS)/${b.speed}`, `fps=${fps}`];
  if (b.fit === "cover") f.push(`crop='min(iw,ih*${w}/${h})':'min(ih,iw*${h}/${w})'`);
  if (b.zoom?.length && !(b.zoom.length === 1 && b.zoom[0]![1] === 1)) {
    // Zoom: resize per frame, then crop the centre. The crop offset is computed from the same
    // zoom formula because ffmpeg's crop centring uses the first frame's size after a resize.
    const z = `(${zoomExpr(b.zoom, b.timeOffset)})`;
    const zw = `trunc(${w}*${z}/2)*2`, zh = `trunc(${h}*${z}/2)*2`;
    f.push(`scale=w='${zw}':h='${zh}':eval=frame:flags=bilinear`, `crop=w=${w}:h=${h}:x='(${zw}-${w})/2':y='(${zh}-${h})/2'`);
  } else f.push(`scale=${w}:${h}:flags=bilinear`);
  f.push("setsar=1", "tpad=stop_mode=clone:stop=-1");
  return f.join(",");
}

/** Piecewise-linear zoom as an ffmpeg expression of frame time `t` (scene seconds). */
function zoomExpr(pts: [number, number][], offset: number) {
  const T = offset ? `(t+${offset})` : "t";
  const sorted = [...pts].sort((a, b) => a[0] - b[0]);
  let e = String(sorted[sorted.length - 1]![1]);
  for (let i = sorted.length - 1; i > 0; i--) {
    const [t0, v0] = sorted[i - 1]!, [t1, v1] = sorted[i]!;
    const seg = t1 > t0 ? `${v0}+(${v1 - v0})*(${T}-${t0})/${t1 - t0}` : String(v1);
    e = `if(lt(${T},${t1}),${seg},${e})`;
  }
  return `if(lt(${T},${sorted[0]![0]}),${sorted[0]![1]},${e})`;
}

function audioArgs(clips: AudioClip[], duration: number, firstIndex = 1) {
  if (!clips.length) return { inputs: [] as string[], filter: "" };
  const inputs: string[] = [];
  const chains: string[] = [];
  clips.forEach((c, i) => {
    if (c.loop) inputs.push("-stream_loop", "-1");
    inputs.push("-i", mediaPath(c.src));
    const idx = i + firstIndex;
    const f: string[] = [];
    if (c.trimIn || c.trimOut !== undefined) f.push(`atrim=start=${c.trimIn}${c.trimOut !== undefined ? `:end=${c.trimOut}` : ""}`);
    f.push("asetpts=PTS-STARTPTS");
    if (c.speed !== 1) f.push(`atempo=${Math.min(2, Math.max(0.5, c.speed))}`);
    if (c.volume !== 1) f.push(`volume=${c.volume}`);
    if (c.fadeIn) f.push(`afade=t=in:st=0:d=${c.fadeIn}`);
    if (c.fadeOut) {
      const len = Math.max(0, Math.min(duration - c.at, (c.trimOut ?? Infinity) - c.trimIn));
      if (Number.isFinite(len)) f.push(`afade=t=out:st=${Math.max(0, len - c.fadeOut)}:d=${c.fadeOut}`);
    }
    if (c.at > 0) f.push(`adelay=${Math.round(c.at * 1000)}:all=1`);
    f.push("aformat=sample_rates=48000:channel_layouts=stereo");
    chains.push(`[${idx}:a]${f.join(",")}[a${i}]`);
  });
  const mix = clips.length > 1 ? `${clips.map((_, i) => `[a${i}]`).join("")}amix=inputs=${clips.length}:normalize=0:duration=longest,` : "[a0]";
  return { inputs, filter: `${chains.join(";")};${mix}apad,atrim=0:${duration}[aout]` };
}

function run(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => reject(new Error(`${cmd} not available (${e.message}). Install ffmpeg or set OPTICAL_FFMPEG.`)));
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-600)}`))));
  });
}

/** Pull exact-size chunks out of a readable stream. */
class ByteReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private ended = false;
  private waiter: (() => void) | null = null;
  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (d: Buffer) => {
      this.chunks.push(d);
      this.size += d.length;
      if (this.size > 64 * 1024 * 1024) (stream as any).pause?.();
      this.waiter?.();
    });
    stream.on("end", () => {
      this.ended = true;
      this.waiter?.();
    });
    stream.on("error", () => {
      this.ended = true;
      this.waiter?.();
    });
    this.stream = stream;
  }
  private stream: NodeJS.ReadableStream;
  async read(n: number): Promise<Uint8Array | null> {
    while (this.size < n && !this.ended) {
      (this.stream as any).resume?.();
      await new Promise<void>((r) => (this.waiter = r));
      this.waiter = null;
    }
    if (this.size < n) return null;
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0]!;
      const take = Math.min(c.length, n - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.size -= n;
    return out;
  }
}

export { Studio } from "../core/studio.js";
export * from "../index.js";
