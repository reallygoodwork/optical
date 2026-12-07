//! A video job: frames are rendered and colour-converted in parallel (any thread), then encoded
//! strictly in order by whichever thread finds the next one ready. No dedicated threads, no
//! frame queue beyond what the caller keeps in flight.
use crate::governor::{Permit, GOVERNOR};
use crate::mp4::{mux, VideoTrack};
use crate::h264::{Encoder, EncoderConfig};
use crate::yuv::I420;
use crate::overlay::Overlay;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};

/// Background video decoded by ffmpeg straight to I420 at the output size.
/// A dedicated reader thread prefetches frames into a small recycled buffer pool so pipe reads
/// overlap with overlay blending and H.264 encoding.
pub struct Base {
  child: Child,
  ready: Option<Receiver<I420>>,
  recycle: Option<SyncSender<I420>>,
  reader: Option<JoinHandle<()>>,
  frame: I420,
  ended: bool,
}

impl Base {
  pub fn spawn(ffmpeg: &str, args: &[String], width: u32, height: u32) -> Result<Self, String> {
    let mut child = Command::new(ffmpeg).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("{ffmpeg}: {e}"))?;
    let mut stdout = child.stdout.take().ok_or_else(|| format!("{ffmpeg}: missing stdout"))?;
    const POOL: usize = 4;
    let (ready_tx, ready_rx) = mpsc::sync_channel::<I420>(POOL);
    let (free_tx, free_rx) = mpsc::sync_channel::<I420>(POOL);
    for _ in 0..POOL {
      let _ = free_tx.send(I420::new(width, height));
    }
    let reader = thread::spawn(move || {
      while let Ok(mut buf) = free_rx.recv() {
        let ok = stdout.read_exact(&mut buf.y).is_ok()
          && stdout.read_exact(&mut buf.u).is_ok()
          && stdout.read_exact(&mut buf.v).is_ok();
        if !ok || ready_tx.send(buf).is_err() {
          break;
        }
      }
    });
    let mut frame = I420::new(width, height);
    frame.y.fill(16);
    Ok(Self { child, ready: Some(ready_rx), recycle: Some(free_tx), reader: Some(reader), frame, ended: false })
  }
  /// Next frame; the last one is held when the stream ends early.
  fn next(&mut self) -> &mut I420 {
    if !self.ended {
      match self.ready.as_ref().and_then(|rx| rx.recv().ok()) {
        Some(next) => {
          let prev = std::mem::replace(&mut self.frame, next);
          if let Some(tx) = &self.recycle {
            let _ = tx.try_send(prev);
          }
        }
        None => {
          self.ended = true;
        }
      }
    }
    &mut self.frame
  }
}

impl Drop for Base {
  fn drop(&mut self) {
    self.ready.take();
    self.recycle.take();
    let _ = self.child.kill();
    let _ = self.child.wait();
    if let Some(h) = self.reader.take() {
      let _ = h.join();
    }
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
  /// picture waiting for the next one's time, to know whether a hold follows it
  queued: Option<(I420, i64)>,
  /// presentation time (frames) of each coded picture, by coding index
  pts: Vec<i64>,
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
      enc: Mutex::new(Some(Enc { encoder, samples: Vec::new(), last: None, queued: None, pts: Vec::new(), base, overlay: None, bytes: 0 })),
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
      let idx = e.pts.len() as i64;
      let after_gap = e.pts.last().is_some_and(|&p| pts - p > 1);
      e.pts.push(pts);
      let Enc { base, overlay, encoder, samples, bytes, .. } = e;
      let t0 = std::time::Instant::now();
      let frame = base.as_mut().unwrap().next();
      let t1 = std::time::Instant::now();
      if let Some(o) = overlay { o.blend(frame) }
      let t2 = std::time::Instant::now();
      let r = encoder.encode(frame, idx, after_gap)?;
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
      Item::Repeat => match (&e.queued, &e.last) {
        (Some((q, _)), _) => q.clone(),
        (None, Some(l)) => l.clone(),
        _ => return Err("repeat before first frame".into()),
      },
    };
    // Code each picture once the next one's time is known: a picture on either side of a hold
    // is forced to P, so no B-frame spans a gap. Tools that take frame durations from decode
    // order (ffmpeg re-encodes) then keep the timing exactly.
    if let Some((q, qpts)) = e.queued.take() {
      Self::code(e, q, qpts, pts - qpts > 1)?;
    }
    e.queued = Some((img, pts));
    Ok(())
  }

  fn code(e: &mut Enc, img: I420, pts: i64, gap_after: bool) -> Result<(), String> {
    let idx = e.pts.len() as i64;
    let gap_before = e.pts.last().is_some_and(|&p| pts - p > 1);
    e.pts.push(pts);
    if let Some(s) = e.encoder.encode(&img, idx, gap_before || gap_after)? {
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
    if let Some((q, qpts)) = e.queued.take() {
      Self::code(&mut e, q, qpts, true)?;
    }
    e.last = None;
    // Keep flushing until x264 holds nothing: with threaded lookahead a call can return no
    // picture while frames are still in flight.
    while e.encoder.delayed() > 0 {
      if let Some(s) = e.encoder.flush_one()? {
        e.samples.push((s.data, s.pts, s.dts, s.key));
      }
    }
    if e.samples.is_empty() {
      return Err("encoder produced no frames".into());
    }
    let samples = retime(std::mem::take(&mut e.samples), &e.pts, end);
    let track = VideoTrack {
      width: self.cfg.width,
      height: self.cfg.height,
      timescale: self.cfg.fps,
      sps: e.encoder.sps().to_vec(),
      pps: e.encoder.pps().to_vec(),
      samples,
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

/// x264 codes pictures numbered 0, 1, 2… (so B-frame reordering stays a couple of pictures deep
/// however long a picture is held). Map them to real presentation times, then give each sample
/// the latest decode time that still precedes every picture decoded after it: the minimum
/// presentation time from here on, made strictly increasing. That keeps dts ≤ pts with the
/// smallest composition offsets, so holds live in sample durations (which remuxers keep), not
/// in offsets.
fn retime(samples: Vec<(Vec<u8>, i64, i64, bool)>, pts: &[i64], end: i64) -> Vec<(Vec<u8>, i64, i64, bool)> {
  let real: Vec<i64> = samples.iter().map(|s| pts[s.1 as usize]).collect();
  decode_times(samples, real, end)
}

/// Samples in decode order with their presentation times → (data, pts, dts, key).
pub fn decode_times(samples: Vec<(Vec<u8>, i64, i64, bool)>, real: Vec<i64>, end: i64) -> Vec<(Vec<u8>, i64, i64, bool)> {
  let min_pts = real.iter().copied().min().unwrap_or(0);
  let mut dts = real.clone();
  // `s`: the reorder delay the edit list hides. The last sample must decode early enough to
  // still last one frame inside the clip once shifted by `s`; take the smallest `s` that works.
  for s in 0..=16i64 {
    dts.clone_from(&real);
    if let Some(last) = dts.last_mut() { *last = (*last).min(end - 1 - s); }
    for i in (0..dts.len().saturating_sub(1)).rev() {
      dts[i] = dts[i].min(dts[i + 1] - 1);
    }
    if dts.first().is_none_or(|&d0| min_pts - d0 <= s) { break; }
  }
  samples.into_iter().zip(real).zip(dts).map(|(((data, _, _, key), p), d)| (data, p, d, key)).collect()
}

#[cfg(test)]
mod tests {
  use super::retime;
  #[test]
  fn retime_keeps_dts_monotonic_and_below_pts() {
    // coded order I0 P3 B1 B2 P4 with a long hold after picture 0
    let real = [0i64, 40, 41, 42, 90];
    let s = vec![(vec![], 0, -2, true), (vec![], 3, -1, false), (vec![], 1, 0, false), (vec![], 2, 1, false), (vec![], 4, 2, false)];
    let r = retime(s, &real, *real.iter().max().unwrap() + 1);
    for w in r.windows(2) { assert!(w[0].2 < w[1].2); }
    for x in &r { assert!(x.2 <= x.1, "dts {} > pts {}", x.2, x.1); }
    assert_eq!(r.iter().map(|x| x.1).collect::<Vec<_>>(), vec![0, 42, 40, 41, 90]);
    // the hold after picture 0 is a decode-time gap, not a composition offset
    assert_eq!(r.iter().map(|x| x.2).collect::<Vec<_>>(), vec![0, 39, 40, 41, 90]);
    // plain CFR with B-frames: a uniform 2-picture delay, like ffmpeg writes
    let real: Vec<i64> = (0..8).collect();
    let s = vec![(vec![], 0, 0, true), (vec![], 3, 0, false), (vec![], 1, 0, false), (vec![], 2, 0, false), (vec![], 6, 0, false), (vec![], 4, 0, false), (vec![], 5, 0, false), (vec![], 7, 0, false)];
    let r = retime(s, &real, *real.iter().max().unwrap() + 1);
    for w in r.windows(2) { assert!(w[0].2 < w[1].2); }
    for x in &r { assert!(x.2 <= x.1 && x.1 - x.2 <= 3); }
    // the last sample keeps a full frame before the end once shifted
    let shift = 0 - r[0].2;
    assert!(8 - r.last().unwrap().2 - shift >= 1);
  }
}
