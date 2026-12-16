import type { MeasuredNode } from "./layout.js";
import type { TNode, RgbaImage } from "./compile.js";
import type { MediaInfo } from "./prepare.js";

export type StillFormat = "png" | "jpeg" | "webp" | "raw";
export type AnimFormat = "gif" | "apng" | "webp";
export type VideoFormat = "mp4" | "webm";

export interface ImageBytes {
  src: string;
  data: Uint8Array;
}

export interface RenderFrameOptions {
  width: number;
  height: number;
  format: StillFormat;
  quality?: number;
  /** output pixels = css px × dpr */
  dpr?: number;
  images?: ImageBytes[];
  /** stylesheets for the frame */
  css?: string[];
  /** timeline position, drives CSS @keyframes */
  timeMs?: number;
  signal?: AbortSignal;
}

export interface VideoReadOptions {
  /** output pixel size of decoded frames */
  width: number;
  height: number;
  fit: "cover" | "contain" | "fill";
  fps: number;
  trimIn: number;
  trimOut?: number;
  speed: number;
  loop: boolean;
}

export interface VideoReader<T = RgbaImage> {
  /** Next sequential frame at `fps`, or null when the source has ended. */
  next(): Promise<T | null>;
  close(): void;
}

export interface AudioClip {
  src: string;
  /** scene time the clip starts */
  at: number;
  trimIn: number;
  trimOut?: number;
  volume: number;
  speed: number;
  loop: boolean;
  fadeIn?: number;
  fadeOut?: number;
}

/**
 * A full-frame background video the encoder composites itself (decode → scale → overlay in
 * ffmpeg), under RGBA overlay frames that carry everything else. Much cheaper than pulling every
 * video frame through the layout engine.
 */
export interface BaseVideo {
  src: string;
  trimIn: number;
  trimOut?: number;
  speed: number;
  loop: boolean;
  fit: "cover" | "fill";
  /** piecewise-linear zoom as [time, scale] points (scene seconds), e.g. Ken Burns */
  zoom?: [number, number][];
  /** scene time of the first output frame (for chunked renders) */
  timeOffset: number;
}

/** Extra display frames after a picture, relative to the requested range. */
export interface FrameHold {
  after: number;
  skip: number;
}

export interface VideoEncodeOptions {
  holds?: FrameHold[];
  variableFrameRate?: boolean;
  width: number;
  height: number;
  fps: number;
  format: VideoFormat;
  /** 0-100; maps to CRF / bitrate */
  quality: number;
  duration: number;
  audio: AudioClip[];
  /** composite this video under the frames (only when `supportsBaseVideo`) */
  base?: BaseVideo;
  /** Hold the last piped frame until `duration` (only when `supportsStaticTail`). */
  staticTail?: boolean;
  /** Low-res draft encode hint (allows faster encoder presets). */
  draft?: boolean;
  /** Partial chunk encode hint (skips final-file passes like +faststart). */
  partial?: boolean;
  signal?: AbortSignal;
}

export interface VideoSink {
  /** RGBA frame, width*height*4 bytes, in order. */
  add(frame: Uint8Array): Promise<void>;
  finish(): Promise<Uint8Array>;
  abort(): void;
}

export class CompositionError extends Error {}

/**
 * A sink that takes compiled frames instead of pixels: the backend rasterises and encodes them
 * itself, so frame buffers never enter the JS heap. Pictures are numbered by `pts` (frames from
 * the start of the clip); a frame that repeats the previous picture is `hold`, which costs
 * nothing in variable-frame-rate output.
 */
export interface NodeVideoSink {
  captureSource?(id: string, output: unknown): boolean;
  /** The sink decodes directly to GPU-compatible surfaces. */
  ownsVideo?: boolean;
  frame(node: TNode, pts: number, timeMs: number): Promise<void>;
  /** Hold the previous picture. `code`: emit it as a coded frame anyway (keeps the timeline dense). */
  hold(pts: number, code?: boolean): Promise<void>;
  /**
   * Optional: composite this picture from separately cached layers (see `compileLayers`).
   * `baseKey` and each layer's `key` identify raster content: equal keys reuse the raster.
   */
  layers?(frame: LayerFrame, pts: number, timeMs: number): Promise<void>;
  /** `frames`: total frames in the clip (its end). */
  finish(frames: number): Promise<Uint8Array>;
  abort(): void;
  /** How many frames the caller should keep in flight. */
  readonly window: number;
}

export interface SurfaceBox {
  pixels?: RgbaImage;
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LayerFrame {
  baseKey: string;
  base: TNode;
  layers: { surface?: SurfaceBox; key: string; node: TNode; path: number[]; x: number; y: number; scale: number; rotate: number; opacity: number }[];
}

export interface NodeVideoEncodeOptions extends VideoEncodeOptions {
  composition?: import("./planner.js").CompositionPlan;
  from?: number;
  /** Raster size before the crop to even dimensions (device px). */
  renderWidth: number;
  renderHeight: number;
  dpr: number;
  css: string[];
  images: ImageBytes[];
}

export interface FontFaceInput {
  family: string;
  src: string;
  weight?: number;
  style?: "normal" | "italic";
}

/**
 * Everything platform-specific lives behind this interface. Node implements it with the native
 * Takumi binding + ffmpeg; browsers with Takumi WASM + WebCodecs via Mediabunny.
 */
export interface Backend {
  readonly name: "node" | "browser";
  /** How many frames to render in parallel. */
  readonly concurrency: number;
  registerFonts(faces: FontFaceInput[]): Promise<void>;
  loadBytes(src: string): Promise<Uint8Array>;
  probe(src: string): Promise<MediaInfo>;
  render(node: TNode, opts: RenderFrameOptions): Promise<Uint8Array>;
  renderSvg(node: TNode, opts: { width: number; height: number; images?: ImageBytes[]; css?: string[] }): Promise<string>;
  measure(node: TNode): Promise<{ width: number; height: number }>;
  /** Full layout of a frame: every node's box and every text line. Powers `studio.layout`. */
  measureLayout?(node: TNode, opts: { width: number; height: number; images?: ImageBytes[]; css?: string[] }): Promise<MeasuredNode>;
  renderAnimation(frames: TNode[], opts: { width: number; height: number; fps: number; /** ms per frame; defaults to 1000/fps */ durations?: number[]; format: AnimFormat; dpr?: number; quality?: number; images?: ImageBytes[]; css?: string[] }): Promise<Uint8Array>;
  pdf(pages: TNode[], opts: { width: number; height: number; images?: ImageBytes[]; title?: string; css?: string[] }): Promise<Uint8Array>;
  openVideo(src: string, opts: VideoReadOptions): Promise<VideoReader>;
  videoFrameAt(src: string, time: number, opts: { width: number; height: number; fit: "cover" | "contain" | "fill" }): Promise<RgbaImage | null>;
  encodeVideo(opts: VideoEncodeOptions): Promise<VideoSink>;
  /** Several frames from one decode pass (times ascending). Optional; falls back to videoFrameAt. */
  videoFramesAt?(src: string, times: number[], opts: { width: number; height: number; fit: "cover" | "contain" | "fill" }): Promise<(RgbaImage | null)[]>;
  /** Optional long-form document engine. */
  typst?(source: string, opts: { inputs?: Record<string, string>; fontFiles?: Uint8Array[] }): Promise<Uint8Array>;
  /** Encoder can composite a background video itself (VideoEncodeOptions.base). */
  readonly supportsBaseVideo?: boolean;
  /** Encoder can hold the last piped frame until `duration` (VideoEncodeOptions.staticTail). */
  readonly supportsStaticTail?: boolean;
  /** Encoder restores skipped frames using VideoEncodeOptions.holds. */
  readonly supportsHolds?: boolean;
  /** Optional: rasterise + encode compiled frames natively. Resolves null when it can't take this job. */
  encodeNodeVideo?(opts: NodeVideoEncodeOptions): Promise<NodeVideoSink | null>;
  /** Can this backend encode this video format right now? */
  canEncode?(format: VideoFormat): Promise<boolean>;
}
