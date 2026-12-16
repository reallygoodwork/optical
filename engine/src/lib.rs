//! Optical native engine: Takumi raster + in-process H.264 + MP4, behind a memory governor.
/// Rust allocations (Takumi's per-frame scratch, bitmaps, YUV planes) go to mimalloc: it reuses
/// large blocks across frames and returns idle memory to the OS, so RSS stays flat without the
/// page-fault cost of mmapping every frame-sized buffer.
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

pub mod composite;
pub mod governor;
pub mod h264;
pub mod mp4;
pub mod overlay;
pub mod raster;
pub mod video;
#[cfg(feature = "x264")]
pub mod x264;
pub mod yuv;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use raster::{FrameImage, Job, Raster};
use std::sync::Arc;
use takumi::prelude::{OutputFormat, Quality};

fn err(e: impl std::fmt::Display) -> Error {
  Error::from_reason(e.to_string())
}

#[napi(object)]
pub struct FrameIn {
  pub key: String,
  pub width: u32,
  pub height: u32,
  pub data: Buffer,
}

fn frames_in(f: Option<Vec<FrameIn>>) -> Vec<FrameImage> {
  f.unwrap_or_default().into_iter().map(|f| FrameImage { key: f.key, width: f.width, height: f.height, data: f.data.to_vec() }).collect()
}

#[napi(object)]
pub struct StillOptions {
  /// Device pixels (already multiplied by dpr).
  pub width: u32,
  pub height: u32,
  pub dpr: Option<f64>,
  /// png | jpeg | webp | raw
  pub format: String,
  pub quality: Option<u32>,
  pub css: Option<Vec<String>>,
  pub time_ms: Option<f64>,
}

#[napi(object)]
pub struct VideoOptions {
  /// Encoded size (even), device pixels.
  pub width: u32,
  pub height: u32,
  /// Render size before the crop to even dimensions.
  pub render_width: u32,
  pub render_height: u32,
  pub dpr: Option<f64>,
  pub fps: u32,
  pub crf: Option<f64>,
  pub preset: Option<String>,
  pub threads: Option<u32>,
  pub lookahead: Option<u32>,
  pub bframes: Option<u32>,
  pub keyint: Option<u32>,
  /// "auto" (x264 when built in, else OpenH264), "x264" or "openh264".
  pub encoder: Option<String>,
  /// Threaded lookahead (faster, holds a few more frames). Default true.
  pub sync_lookahead: Option<bool>,
  pub css: Option<Vec<String>>,
  /// Frames the caller keeps in flight; sizes the memory reservation.
  pub in_flight: Option<u32>,
  /// Background video: ffmpeg arguments that write `width`×`height` yuv420p frames to stdout.
  /// Frames then carry only the transparent overlay, blended in YUV.
  pub base_args: Option<Vec<String>>,
  pub ffmpeg: Option<String>,
}

#[napi(object)]
pub struct MemoryStats {
  pub reserved_mb: f64,
  pub budget_mb: f64,
  pub jobs: u32,
  pub max_jobs: u32,
}

/// Memory (and optionally a video-job slot) held until released or passed to `openVideo`.
#[napi]
pub struct Reservation {
  permit: parking_lot::Mutex<Option<governor::Permit>>,
}

#[napi]
impl Reservation {
  #[napi]
  pub fn release(&self) {
    self.permit.lock().take();
  }
}

#[napi]
pub struct Engine {
  raster: Arc<Raster>,
}

/// glibc raises its mmap threshold after a large block is freed, so later multi-MB frame buffers
/// land in per-thread arenas and are never returned: RSS ratchets up render after render.
/// Pinning the threshold keeps every frame-sized allocation mmapped and released on free.
fn tune_allocator() {
  #[cfg(all(target_os = "linux", target_env = "gnu"))]
  unsafe {
    unsafe extern "C" {
      fn mallopt(param: i32, value: i32) -> i32;
    }
    const M_TRIM_THRESHOLD: i32 = -1;
    const M_MMAP_THRESHOLD: i32 = -3;
    // Applies to C allocations only (x264's per-encoder frame pools, allocated once per job);
    // Rust allocations go to mimalloc.
    let mmap = std::env::var("OPTICAL_MMAP_THRESHOLD_KB").ok().and_then(|v| v.parse::<i32>().ok()).unwrap_or(4096);
    mallopt(M_MMAP_THRESHOLD, mmap << 10);
    mallopt(M_TRIM_THRESHOLD, 1 << 20);
  }
}

#[napi]
impl Engine {
  #[napi(constructor)]
  pub fn new() -> Self {
    static TUNED: std::sync::Once = std::sync::Once::new();
    TUNED.call_once(tune_allocator);
    Self { raster: Arc::new(Raster::new()) }
  }

  #[napi]
  pub fn register_font(&self, name: String, data: Buffer, weight: Option<f64>, italic: Option<bool>) -> Result<()> {
    self.raster.register_font(&name, data.to_vec(), weight.map(|w| w as f32), italic.unwrap_or(false)).map_err(err)
  }

  /// Decode an image once and keep it for every later render that references `src`.
  #[napi]
  pub fn put_image(&self, src: String, data: Buffer) -> Result<()> {
    self.raster.put_image(&src, &data).map_err(err)
  }

  #[napi]
  pub fn has_image(&self, src: String) -> bool {
    self.raster.has_image(&src)
  }

  #[napi]
  pub fn render(&self, node_json: String, opts: StillOptions, frames: Option<Vec<FrameIn>>) -> AsyncTask<RenderTask> {
    AsyncTask::new(RenderTask { raster: self.raster.clone(), node_json, opts, frames: frames_in(frames) })
  }

  /// Open an encoder. Pass a reservation from `tryReserve(…, true)` to skip the blocking wait.
  #[napi]
  pub fn open_video(&self, opts: VideoOptions, reservation: Option<&Reservation>) -> AsyncTask<OpenVideoTask> {
    let permit = reservation.and_then(|r| r.permit.lock().take());
    AsyncTask::new(OpenVideoTask { raster: self.raster.clone(), opts: Some(opts), permit })
  }

  #[napi]
  pub fn set_memory_budget(&self, mb: f64) {
    governor::GOVERNOR.set_budget((mb * 1048576.0) as u64);
  }

  /// H.264 encoders in this build, best first ("x264" only when built with that feature).
  #[napi]
  pub fn encoders(&self) -> Vec<String> {
    h264::available().into_iter().map(String::from).collect()
  }

  /// Reserve memory without blocking; null when the budget (or the job slots) are full.
  #[napi]
  pub fn try_reserve(&self, bytes: f64, job: bool) -> Option<Reservation> {
    governor::GOVERNOR.try_acquire(bytes as u64, job).map(|p| Reservation { permit: parking_lot::Mutex::new(Some(p)) })
  }

  /// Bytes a video job with these options reserves.
  #[napi]
  pub fn estimate_video_bytes(&self, opts: VideoOptions) -> f64 {
    video::estimate_bytes(&encoder_config(&opts), opts.in_flight.unwrap_or_else(cores)) as f64
  }

  /// Concatenate MP4 chunks this engine wrote (same size and encoder settings) on one timeline,
  /// without re-encoding. Each chunk must start on a keyframe (they all do).
  #[napi]
  pub fn join_mp4(&self, chunks: Vec<Buffer>) -> Result<Buffer> {
    let mut all: Vec<(Vec<u8>, i64, i64, bool)> = Vec::new();
    let mut real = Vec::new();
    let mut at = 0i64;
    let mut head: Option<mp4::Parsed> = None;
    for c in &chunks {
      let mut p = mp4::parse(c).map_err(err)?;
      if let Some(h) = &head {
        if (h.width, h.height, h.timescale, &h.sps, &h.pps) != (p.width, p.height, p.timescale, &p.sps, &p.pps) {
          return Err(err("chunks were encoded with different settings"));
        }
      }
      for (data, pts, key) in p.samples.drain(..) {
        real.push(pts + at);
        all.push((data, 0, 0, key));
      }
      at += p.length;
      head.get_or_insert(p);
    }
    let h = head.ok_or_else(|| err("no chunks"))?;
    let samples = video::decode_times(all, real, at);
    Ok(mp4::mux(&mp4::VideoTrack { width: h.width, height: h.height, timescale: h.timescale, sps: h.sps, pps: h.pps, samples, end: at }).into())
  }

  /// Video encoders allowed to run at once (default: core count). Others wait their turn.
  #[napi]
  pub fn set_max_jobs(&self, n: u32) {
    governor::GOVERNOR.set_max_jobs(n);
  }

  #[napi]
  pub fn memory(&self) -> MemoryStats {
    let (used, budget, jobs, max_jobs) = governor::GOVERNOR.stats();
    MemoryStats { reserved_mb: used as f64 / 1048576.0, budget_mb: budget as f64 / 1048576.0, jobs, max_jobs }
  }
}

pub struct RenderTask {
  raster: Arc<Raster>,
  node_json: String,
  opts: StillOptions,
  frames: Vec<FrameImage>,
}

impl Task for RenderTask {
  type Output = Vec<u8>;
  type JsValue = Buffer;
  fn compute(&mut self) -> Result<Vec<u8>> {
    let o = &self.opts;
    let px = o.width as u64 * o.height as u64;
    let _ = px; // stills are admitted by the caller (tryReserve), never blocked here
    let css = o.css.clone().unwrap_or_default();
    let bmp = self
      .raster
      .render(Job { node_json: &self.node_json, width: o.width, height: o.height, dpr: o.dpr.unwrap_or(1.0) as f32, css: &css, time_ms: o.time_ms.unwrap_or(0.0) as u64, frames: std::mem::take(&mut self.frames) })
      .map_err(err)?;
    let q = Quality::new(o.quality.unwrap_or(75).min(100) as u8);
    let fmt = match o.format.as_str() {
      "raw" => return Ok(bmp.into_raw()),
      "png" => OutputFormat::Png,
      "jpeg" => OutputFormat::Jpeg { quality: q },
      // like @takumi-rs/core: no quality means lossless
      "webp" if o.quality.is_none() => OutputFormat::WebPLossless,
      "webp" => OutputFormat::WebP { quality: q },
      f => return Err(err(format!("unknown still format {f}"))),
    };
    let mut out = Vec::new();
    takumi::write_image(&bmp, &mut out, fmt).map_err(err)?;
    Ok(out)
  }
  fn resolve(&mut self, _env: Env, out: Vec<u8>) -> Result<Buffer> {
    Ok(out.into())
  }
}

pub struct OpenVideoTask {
  raster: Arc<Raster>,
  opts: Option<VideoOptions>,
  permit: Option<governor::Permit>,
}

fn cores() -> u32 {
  std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(2)
}

fn encoder_config(o: &VideoOptions) -> h264::EncoderConfig {
  h264::EncoderConfig {
    width: o.width,
    height: o.height,
    fps: o.fps,
    crf: o.crf.unwrap_or(20.0) as f32,
    preset: o.preset.clone().unwrap_or_else(|| "veryfast".into()),
    threads: o.threads.unwrap_or_else(|| std::env::var("OPTICAL_X264_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(cores().min(4))),
    lookahead: o.lookahead.unwrap_or(10),
    bframes: o.bframes.unwrap_or(3),
    keyint: o.keyint.unwrap_or(250),
    sync_lookahead: o.sync_lookahead.unwrap_or(true),
    encoder: o.encoder.clone().unwrap_or_else(|| "auto".into()),
  }
}

impl Task for OpenVideoTask {
  type Output = VideoJob;
  type JsValue = VideoJob;
  fn compute(&mut self) -> Result<VideoJob> {
    let o = self.opts.take().ok_or_else(|| err("open twice"))?;
    let cfg = encoder_config(&o);
    let ff = o.ffmpeg.clone().unwrap_or_else(|| "ffmpeg".into());
    let base = o.base_args.as_ref().map(|a| (ff.as_str(), a.as_slice()));
    let video = video::Video::open(cfg, o.in_flight.unwrap_or_else(cores), base, self.permit.take()).map_err(err)?;
    let has_base = base.is_some();
    Ok(VideoJob {
      inner: Arc::new(JobInner { layers: Default::default(), raster: self.raster.clone(), video, css: o.css.unwrap_or_default(), render_w: o.render_width, render_h: o.render_height, dpr: o.dpr.unwrap_or(1.0) as f32, has_base }),
    })
  }
  fn resolve(&mut self, _env: Env, out: VideoJob) -> Result<VideoJob> {
    Ok(out)
  }
}

struct JobInner {
  layers: parking_lot::Mutex<LayerCache>,
  raster: Arc<Raster>,
  video: video::Video,
  css: Vec<String>,
  render_w: u32,
  render_h: u32,
  dpr: f32,
  has_base: bool,
}

#[napi]
pub struct VideoJob {
  inner: Arc<JobInner>,
}

#[napi]
impl VideoJob {
  /// Render picture `seq` and queue it for encoding, shown from frame `pts`.
  /// With `nodeJson` null, repeats the previous picture (constant frame rate output).
  #[napi]
  pub fn add_frame(&self, seq: u32, pts: i64, node_json: Option<String>, time_ms: Option<f64>, frames: Option<Vec<FrameIn>>) -> AsyncTask<FrameTask> {
    AsyncTask::new(FrameTask { job: self.inner.clone(), seq, pts, node_json, time_ms: time_ms.unwrap_or(0.0) as u64, frames: frames_in(frames) })
  }

  /// Composite picture `seq` from layers (see `compileLayers`): cached layer rasters with
  /// per-frame transforms. Only layers whose content key is new are rasterised.
  #[napi]
  pub fn add_layers(&self, seq: u32, pts: i64, payload: String, time_ms: Option<f64>, frames: Option<Vec<FrameIn>>) -> AsyncTask<LayersTask> {
    AsyncTask::new(LayersTask { job: self.inner.clone(), seq, pts, payload, time_ms: time_ms.unwrap_or(0.0) as u64, frames: frames_in(frames) })
  }

  /// (layer rasters drawn, layer composites) so far.
  #[napi]
  pub fn layer_stats(&self) -> Vec<u32> {
    let c = self.inner.layers.lock();
    let bytes: usize = c.map.values().filter_map(|(c, _)| c.get().and_then(|r| r.as_ref().ok()).map(|r| r.bytes())).sum();
    let full = c.map.values().filter(|(c, _)| c.get().and_then(|r| r.as_ref().ok()).is_some_and(|r| r.w * r.h * 4 == (self.inner.render_w * self.inner.render_h * 4) as usize)).count();
    vec![c.rasterised, c.composited, c.map.len() as u32, (bytes >> 20) as u32, full as u32]
  }

  /// Add raw RGBA pixels (render_width × render_height) as picture `seq`.
  #[napi]
  pub fn add_rgba(&self, seq: u32, pts: i64, data: Buffer) -> AsyncTask<RgbaTask> {
    AsyncTask::new(RgbaTask { job: self.inner.clone(), seq, pts, data: data.to_vec() })
  }

  /// Flush, mux and return the MP4. `endFrame` is the total frame count.
  #[napi]
  pub fn finish(&self, end_frame: i64) -> AsyncTask<FinishTask> {
    AsyncTask::new(FinishTask { job: self.inner.clone(), end: end_frame })
  }

  #[napi]
  pub fn abort(&self) {
    self.inner.video.abort();
  }
}

fn to_i420(job: &JobInner, rgba: &[u8]) -> yuv::I420 {
  let mut img = yuv::I420::new(job.video.cfg.width, job.video.cfg.height);
  yuv::rgba_to_i420(rgba, job.render_w, &mut img);
  img
}

pub struct FrameTask {
  job: Arc<JobInner>,
  seq: u32,
  pts: i64,
  node_json: Option<String>,
  time_ms: u64,
  frames: Vec<FrameImage>,
}

impl Task for FrameTask {
  type Output = ();
  type JsValue = ();
  fn compute(&mut self) -> Result<()> {
    let j = &self.job;
    let item = match &self.node_json {
      None => video::Item::Repeat,
      Some(n) => {
        let bmp = j
          .raster
          .render(Job { node_json: n, width: j.render_w, height: j.render_h, dpr: j.dpr, css: &j.css, time_ms: self.time_ms, frames: std::mem::take(&mut self.frames) })
          .map_err(err)?;
        if j.has_base {
          video::Item::Overlay(overlay::Overlay::from_rgba(bmp.as_raw(), j.render_w as usize, j.video.cfg.width as usize, j.video.cfg.height as usize))
        } else {
          video::Item::Image(to_i420(j, bmp.as_raw()))
        }
      }
    };
    j.video.submit(self.seq, item, self.pts).map_err(err)
  }
  fn resolve(&mut self, _env: Env, _out: ()) -> Result<()> {
    Ok(())
  }
}

pub struct RgbaTask {
  job: Arc<JobInner>,
  seq: u32,
  pts: i64,
  data: Vec<u8>,
}

impl Task for RgbaTask {
  type Output = ();
  type JsValue = ();
  fn compute(&mut self) -> Result<()> {
    let j = &self.job;
    if self.data.len() < (j.render_w * j.render_h * 4) as usize {
      return Err(err("rgba frame too small"));
    }
    let img = to_i420(j, &self.data);
    self.data = Vec::new();
    j.video.submit(self.seq, video::Item::Image(img), self.pts).map_err(err)
  }
  fn resolve(&mut self, _env: Env, _out: ()) -> Result<()> {
    Ok(())
  }
}

pub struct FinishTask {
  job: Arc<JobInner>,
  end: i64,
}

impl Task for FinishTask {
  type Output = Vec<u8>;
  type JsValue = Buffer;
  fn compute(&mut self) -> Result<Vec<u8>> {
    self.job.video.finish(self.end).map_err(err)
  }
  fn resolve(&mut self, _env: Env, out: Vec<u8>) -> Result<Buffer> {
    Ok(out.into())
  }
}

/* ------------------------------------------------------------------------------------------
 * Layer compositing
 * ----------------------------------------------------------------------------------------*/

type Cell = Arc<std::sync::OnceLock<std::result::Result<Arc<composite::LayerRaster>, String>>>;

#[derive(Default)]
struct LayerCache {
  canvases: Vec<composite::Canvas>,
  map: std::collections::HashMap<String, (Cell, u32)>,
  rasterised: u32,
  composited: u32,
}

const LAYER_CACHE_BYTES: usize = 192 << 20;

impl LayerCache {
  fn cell(&mut self, key: &str, seq: u32) -> Cell {
    let e = self.map.entry(key.to_string()).or_insert_with(|| (Arc::new(std::sync::OnceLock::new()), seq));
    e.1 = e.1.max(seq);
    e.0.clone()
  }
  /// Drop rasters not used by recent frames once the cache is large.
  fn evict(&mut self, seq: u32) {
    let bytes: usize = self.map.values().filter_map(|(c, _)| c.get().and_then(|r| r.as_ref().ok()).map(|r| r.bytes())).sum();
    if bytes <= LAYER_CACHE_BYTES && self.map.len() <= 256 {
      return;
    }
    self.map.retain(|_, (_, last)| *last + 8 >= seq);
  }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Surface {
  pixels: Option<String>,
  left: f32,
  top: f32,
  width: f32,
  height: f32,
}

#[derive(serde::Deserialize)]
struct LayerIn<'a> {
  surface: Option<Surface>,
  key: String,
  #[serde(borrow)]
  node: &'a serde_json::value::RawValue,
  path: Vec<usize>,
  x: f32,
  y: f32,
  scale: f32,
  rotate: f32,
  opacity: f32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FramePayload<'a> {
  base_key: String,
  #[serde(borrow)]
  base: &'a serde_json::value::RawValue,
  #[serde(borrow)]
  layers: Vec<LayerIn<'a>>,
}

/// Centre of the box at `path` in the laid-out tree.
fn box_centre(m: &takumi::prelude::MeasuredNode, path: &[usize]) -> Option<(f32, f32)> {
  let mut n = m;
  for &i in path {
    n = n.children.get(i)?;
  }
  let [a, b, c, d, e, f] = n.transform;
  let (x, y) = (n.width / 2.0, n.height / 2.0);
  Some((a * x + c * y + e, b * x + d * y + f))
}

/// Nanoseconds spent per stage across all jobs (OPTICAL_PROFILE): raster, composite, convert, encode-submit.
pub static PROFILE: [std::sync::atomic::AtomicU64; 4] = [const { std::sync::atomic::AtomicU64::new(0) }; 4];
fn prof(i: usize, t: std::time::Instant) {
  PROFILE[i].fetch_add(t.elapsed().as_nanos() as u64, std::sync::atomic::Ordering::Relaxed);
}

pub struct LayersTask {
  job: Arc<JobInner>,
  seq: u32,
  pts: i64,
  payload: String,
  time_ms: u64,
  frames: Vec<FrameImage>,
}

impl Task for LayersTask {
  type Output = ();
  type JsValue = ();
  fn compute(&mut self) -> Result<()> {
    let j = self.job.clone();
    let p: FramePayload = serde_json::from_str(&self.payload).map_err(err)?;
    // Bypass layout only when the decoded dimensions match exactly. Smaller
    // sources and fractional placements still use Takumi's object-fit sampling.
    let mut direct = std::collections::HashMap::new();
    for layer in &p.layers {
      let Some(surface) = &layer.surface else { continue };
      let Some(key) = &surface.pixels else { continue };
      let Some(index) = self.frames.iter().position(|f| &f.key == key) else { continue };
      let frame = &self.frames[index];
      let (x, y) = (surface.left * j.dpr, surface.top * j.dpr);
      if x.fract() != 0.0 || y.fract() != 0.0 || frame.width as f32 != surface.width * j.dpr
        || frame.height as f32 != surface.height * j.dpr { continue; }
      let frame = self.frames.swap_remove(index);
      if frame.data.len() != frame.width as usize * frame.height as usize * 4 { return Err(err("invalid media surface")); }
      direct.insert(&layer.key, Arc::new(composite::LayerRaster::surface(frame.data, frame.width as usize,
        frame.height as usize, x as i32, y as i32, j.render_w as usize, j.render_h as usize)));
    }
    let extra = Raster::frame_images(std::mem::take(&mut self.frames)).map_err(err)?;
    let (fw, fh) = (j.render_w as usize, j.render_h as usize);
    let raster = |key: &str, node: &str, full: bool| -> Result<Arc<composite::LayerRaster>> {
      let cell = j.layers.lock().cell(key, self.seq);
      let r = cell.get_or_init(|| {
        let t = std::time::Instant::now();
        let _g = scopeguard(move || prof(0, t));
        let (bmp, _) = j.raster.render_with(node, j.render_w, j.render_h, j.dpr, &j.css, self.time_ms, &extra, false)?;
        j.layers.lock().rasterised += 1;
        Ok(Arc::new(composite::LayerRaster::from_straight(bmp.as_raw(), fw, fh, fw as f32 / 2.0, fh as f32 / 2.0, full)))
      });
      r.clone().map_err(err)
    };
    let base = raster(&p.base_key, p.base.get(), true)?;
    let tc = std::time::Instant::now();
    let mut raster_ns = 0u128;
    // Rasters first (cached ones are free), so occlusion is known before compositing.
    let mut rs = Vec::with_capacity(p.layers.len());
    for l in &p.layers {
      let tr = std::time::Instant::now();
      let r = match direct.remove(&l.key) {
        Some(r) => { let _ = r.origin.set((r.cx, r.cy)); r },
        None => raster(&l.key, l.node.get(), false)?,
      };
      rs.push(r);
      raster_ns += tr.elapsed().as_nanos();
    }
    // Occlusion: start from the topmost opaque full-frame layer at rest pose; nothing beneath shows.
    let rest = |l: &LayerIn| l.x == 0.0 && l.y == 0.0 && l.scale == 1.0 && l.rotate == 0.0 && l.opacity >= 1.0;
    let first = (0..p.layers.len()).rev().find(|&i| rs[i].opaque_full && rest(&p.layers[i]));
    let (base_key, background) = match first {
      Some(i) => (&p.layers[i].key, &rs[i].data),
      None => (&p.base_key, &base.data),
    };
    let mut canvas = j.layers.lock().canvases.pop().unwrap_or_default();
    let skip = first.map_or(0, |i| i + 1);
    let mut jobs = Vec::with_capacity(p.layers.len());
    for (l, r) in p.layers.iter().zip(&rs).skip(skip) {
      let pose = composite::Pose { tx: l.x * j.dpr, ty: l.y * j.dpr, scale: l.scale, rotate_deg: l.rotate, opacity: l.opacity };
      // transform origin: the layer box's centre, from one layout pass the first time it's needed
      let origin = if composite::LayerRaster::needs_origin(&pose) {
        *r.origin.get_or_init(|| {
          let o = || -> Option<(f32, f32)> {
            let m = j.raster.layout(l.node.get(), j.render_w, j.render_h, j.dpr, &j.css, self.time_ms, &extra).ok()?;
            box_centre(&m, &l.path)
          };
          o().unwrap_or((r.cx, r.cy)) // layout is in device pixels already
        })
      } else {
        (r.cx, r.cy)
      };
      jobs.push((&**r, pose, origin));
    }
    canvas.paint(fw, fh, base_key, background, &jobs, p.layers.iter().skip(skip).map(|l| l.key.clone()));
    PROFILE[1].fetch_add((tc.elapsed().as_nanos() - raster_ns) as u64, std::sync::atomic::Ordering::Relaxed);
    let tv = std::time::Instant::now();
    {
      let mut c = j.layers.lock();
      c.composited += p.layers.len() as u32;
      c.evict(self.seq);
    }
    let item = if j.has_base {
      canvas.invalidate();
      composite::demultiply(&mut canvas.pixels);
      video::Item::Overlay(overlay::Overlay::from_rgba(&canvas.pixels, fw, j.video.cfg.width as usize, j.video.cfg.height as usize))
    } else {
      video::Item::Image(to_i420(&j, &canvas.pixels))
    };
    j.layers.lock().canvases.push(canvas);
    prof(2, tv);
    let ts = std::time::Instant::now();
    let r = j.video.submit(self.seq, item, self.pts).map_err(err);
    prof(3, ts);
    r
  }
  fn resolve(&mut self, _env: Env, _out: ()) -> Result<()> {
    Ok(())
  }
}

struct Guard<F: FnMut()>(F);
impl<F: FnMut()> Drop for Guard<F> {
  fn drop(&mut self) {
    (self.0)()
  }
}
fn scopeguard<F: FnMut()>(f: F) -> Guard<F> {
  Guard(f)
}

#[napi]
pub fn profile_ms() -> Vec<f64> {
  PROFILE.iter().map(|a| a.load(std::sync::atomic::Ordering::Relaxed) as f64 / 1e6).collect()
}
