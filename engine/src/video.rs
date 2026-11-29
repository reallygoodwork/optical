//! A video job: frames are rendered and colour-converted in parallel (any thread), then encoded
//! strictly in order by whichever thread finds the next one ready. No dedicated threads, no
//! frame queue beyond what the caller keeps in flight.
use crate::governor::{Permit, GOVERNOR};
use crate::mp4::{mux, VideoTrack};
use crate::x264::{Encoder, EncoderConfig};
use crate::yuv::I420;
use crate::overlay::Overlay;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};

/// Background video decoded by ffmpeg straight to I420 at the output size.
pub struct Base {
  child: Child,
  frame: I420,
  ended: bool,
}

impl Base {
  pub fn spawn(ffmpeg: &str, args: &[String], width: u32, height: u32) -> Result<Self, String> {
    let child = Command::new(ffmpeg).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("{ffmpeg}: {e}"))?;
    let mut frame = I420::new(width, height);
    frame.y.fill(16);
    Ok(Self { child, frame, ended: false })
  }
  /// Next frame; the last one is held when the stream ends early.
  fn next(&mut self) -> &mut I420 {
    if !self.ended {
      let out = self.child.stdout.as_mut();
      let ok = out.is_some_and(|o| {
        o.read_exact(&mut self.frame.y).is_ok() && o.read_exact(&mut self.frame.u).is_ok() && o.read_exact(&mut self.frame.v).is_ok()
      });
      if !ok { self.ended = true; }
    }
    &mut self.frame
  }
}

impl Drop for Base {
  fn drop(&mut self) {
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

pub enum Item {
  Image(I420),
  /// Transparent layer to blend over the background video.
  Overlay(Overlay),
  /// Re-encode the previous picture (constant-frame-rate output only).
  Repeat,
}

struct Order {
  pending: BTreeMap<u32, (Item, i64)>,
  next: u32,
  draining: bool,
}

struct Enc {
  encoder: Encoder,
  samples: Vec<(Vec<u8>, i64, i64, bool)>,
  last: Option<I420>,
  base: Option<Base>,
  overlay: Option<Overlay>,
  bytes: usize,
}

pub struct Video {
  pub cfg: EncoderConfig,
  order: Mutex<Order>,
  enc: Mutex<Option<Enc>>,
  error: Mutex<Option<String>>,
  _permit: Mutex<Option<Permit>>,
}

/// Bytes a job will hold at peak: frames in flight (RGBA + raster scratch + YUV) plus x264's
/// lookahead / reference / thread buffers.
pub fn estimate_bytes(c: &EncoderConfig, in_flight: u32) -> u64 {
  let px = c.width as u64 * c.height as u64;
  let per_frame_flight = px * (4 * 2 + 2); // bitmap + takumi scratch + I420
  // x264 keeps padded full + half-res planes and mbtree data per buffered frame: ~3.5 B/px measured
  let x264 = px * 7 / 2 * (c.lookahead + c.threads * 2 + c.bframes + 4) as u64;
  per_frame_flight * in_flight.max(1) as u64 + x264 + (8 << 20)
}

impl Video {
  /// `permit`: a reservation already taken (see `Governor::try_acquire`); None blocks for one.
  pub fn open(cfg: EncoderConfig, in_flight: u32, base: Option<(&str, &[String])>, permit: Option<Permit>) -> Result<Self, String> {
    let permit = permit.unwrap_or_else(|| GOVERNOR.acquire(estimate_bytes(&cfg, in_flight), true));
    let encoder = Encoder::new(&cfg)?;
    let base = match base { Some((ff, args)) => Some(Base::spawn(ff, args, cfg.width, cfg.height)?), None => None };
    Ok(Self {
      cfg,
      order: Mutex::new(Order { pending: BTreeMap::new(), next: 0, draining: false }),
      enc: Mutex::new(Some(Enc { encoder, samples: Vec::new(), last: None, base, overlay: None, bytes: 0 })),
      error: Mutex::new(None),
      _permit: Mutex::new(Some(permit)),
    })
  }

  /// Hand over picture number `seq` (0, 1, 2… with no gaps) shown from `pts` (in frames).
  pub fn submit(&self, seq: u32, item: Item, pts: i64) -> Result<(), String> {
    {
      let mut o = self.order.lock();
      if seq < o.next || o.pending.contains_key(&seq) {
        return Err(format!("frame {seq} submitted twice"));
      }
      o.pending.insert(seq, (item, pts));
      if o.draining {
        return Ok(());
      }
      o.draining = true;
    }
    loop {
      let job = {
        let mut o = self.order.lock();
        let next = o.next;
        match o.pending.remove(&next) {
          Some(j) => {
            o.next += 1;
            j
          }
          None => {
            o.draining = false;
            return self.error.lock().clone().map_or(Ok(()), Err);
          }
        }
      };
      if let Err(e) = self.encode(job) {
        self.error.lock().get_or_insert(e);
      }
    }
  }

  fn encode(&self, (item, pts): (Item, i64)) -> Result<(), String> {
    let mut g = self.enc.lock();
    let e = g.as_mut().ok_or("video already finished")?;
    if e.base.is_some() {
      match item {
        Item::Overlay(o) => e.overlay = Some(o),
        Item::Repeat => {}
        Item::Image(_) => return Err("RGBA frame given to a background-video job".into()),
      }
      let Enc { base, overlay, encoder, samples, bytes, .. } = e;
      let t0 = std::time::Instant::now();
      let frame = base.as_mut().unwrap().next();
      let t1 = std::time::Instant::now();
      if let Some(o) = overlay { o.blend(frame) }
      let t2 = std::time::Instant::now();
      let r = encoder.encode(frame, pts)?;
      let t3 = std::time::Instant::now();
      if std::env::var_os("OPTICAL_PROFILE").is_some() {
        eprintln!("pts {pts} read {:?} blend {:?} encode {:?}", t1 - t0, t2 - t1, t3 - t2);
      }
      if let Some(s) = r {
        *bytes += s.data.len();
        samples.push((s.data, s.pts, s.dts, s.key));
      }
      return Ok(());
    }
    let img = match item {
      Item::Image(i) => i,
      Item::Overlay(_) => return Err("overlay given to a job without background video".into()),
      Item::Repeat => e.last.take().ok_or("repeat before first frame")?,
    };
    if let Some(s) = e.encoder.encode(&img, pts)? {
      e.bytes += s.data.len();
      e.samples.push((s.data, s.pts, s.dts, s.key));
    }
    e.last = Some(img);
    Ok(())
  }

  pub fn has_base(&self) -> bool {
    self.enc.lock().as_ref().is_some_and(|e| e.base.is_some())
  }

  /// Flush and mux. `end` is the presentation end in frames (the total frame count).
  pub fn finish(&self, end: i64) -> Result<Vec<u8>, String> {
    if let Some(e) = self.error.lock().clone() {
      return Err(e);
    }
    if !self.order.lock().pending.is_empty() {
      return Err("finish() with frames still pending (a frame number was skipped)".into());
    }
    let mut e = self.enc.lock().take().ok_or("video already finished")?;
    e.last = None;
    while e.encoder.delayed() > 0 {
      match e.encoder.flush_one()? {
        Some(s) => e.samples.push((s.data, s.pts, s.dts, s.key)),
        None => break,
      }
    }
    let track = VideoTrack {
      width: self.cfg.width,
      height: self.cfg.height,
      timescale: self.cfg.fps,
      sps: e.encoder.sps.clone(),
      pps: e.encoder.pps.clone(),
      samples: std::mem::take(&mut e.samples),
      end,
    };
    drop(e);
    self._permit.lock().take();
    Ok(mux(&track))
  }

  pub fn abort(&self) {
    self.enc.lock().take();
    self._permit.lock().take();
  }
}
