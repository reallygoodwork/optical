//! Minimal fast-start MP4 (ISO BMFF) muxer for one H.264 track with per-sample durations.
//!
//! Durations come from timestamps, so a frame held for two seconds is one sample lasting two
//! seconds: identical frames are never encoded at all (variable frame rate). With `cfr`
//! the caller instead feeds every frame and all samples share one duration.

pub struct VideoTrack {
  pub width: u32,
  pub height: u32,
  /// Ticks per second of the timestamps below.
  pub timescale: u32,
  pub sps: Vec<u8>,
  pub pps: Vec<u8>,
  /// (data in AVCC, pts, dts, keyframe) in decode order.
  pub samples: Vec<(Vec<u8>, i64, i64, bool)>,
  /// Presentation end (ticks): the end of the last frame.
  pub end: i64,
}

struct W(Vec<u8>);
impl W {
  fn u8(&mut self, v: u8) { self.0.push(v) }
  fn u16(&mut self, v: u16) { self.0.extend_from_slice(&v.to_be_bytes()) }
  fn u32(&mut self, v: u32) { self.0.extend_from_slice(&v.to_be_bytes()) }
  fn i32(&mut self, v: i32) { self.0.extend_from_slice(&v.to_be_bytes()) }
  fn bytes(&mut self, b: &[u8]) { self.0.extend_from_slice(b) }
  fn zeros(&mut self, n: usize) { self.0.resize(self.0.len() + n, 0) }
  /// Write a box: header, body from `f`, then patch the size.
  fn bx(&mut self, kind: &[u8; 4], f: impl FnOnce(&mut W)) {
    let at = self.0.len();
    self.u32(0);
    self.bytes(kind);
    f(self);
    let size = (self.0.len() - at) as u32;
    self.0[at..at + 4].copy_from_slice(&size.to_be_bytes());
  }
  fn full(&mut self, kind: &[u8; 4], version: u8, flags: u32, f: impl FnOnce(&mut W)) {
    self.bx(kind, |w| {
      w.u32(((version as u32) << 24) | flags);
      f(w)
    })
  }
}

const MATRIX: [u32; 9] = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
const MOVIE_TS: u32 = 1000;

pub fn mux(t: &VideoTrack) -> Vec<u8> {
  let mdat_payload: usize = t.samples.iter().map(|s| s.0.len()).sum();
  let mut ftyp = W(Vec::new());
  ftyp.bx(b"ftyp", |w| {
    w.bytes(b"isom");
    w.u32(0x200);
    for b in [b"isom", b"iso2", b"avc1", b"mp41"] { w.bytes(b) }
  });
  // moov size doesn't depend on the chunk offset values, so build once to measure, once for real.
  let probe = moov(t, 0);
  let first = ftyp.0.len() + probe.len() + 8;
  let moov = moov(t, first as u64);
  let mut out = Vec::with_capacity(first + mdat_payload);
  out.extend_from_slice(&ftyp.0);
  out.extend_from_slice(&moov);
  out.extend_from_slice(&((mdat_payload + 8) as u32).to_be_bytes());
  out.extend_from_slice(b"mdat");
  for s in &t.samples { out.extend_from_slice(&s.0) }
  out
}

fn moov(t: &VideoTrack, first_offset: u64) -> Vec<u8> {
  let dts0 = t.samples.first().map(|s| s.2).unwrap_or(0);
  let min_pts = t.samples.iter().map(|s| s.1).min().unwrap_or(0);
  let shift = min_pts - dts0; // presentation delay introduced by reordering
  let media_dur = (t.end - dts0).max(0) as u64;
  let present_dur = (t.end - min_pts).max(0) as u64;
  let movie_dur = present_dur * MOVIE_TS as u64 / t.timescale as u64;
  let mut w = W(Vec::new());
  w.bx(b"moov", |w| {
    w.full(b"mvhd", 0, 0, |w| {
      w.u32(0); w.u32(0); w.u32(MOVIE_TS); w.u32(movie_dur as u32);
      w.u32(0x10000); w.u16(0x100); w.zeros(10);
      for m in MATRIX { w.u32(m) }
      w.zeros(24); w.u32(2);
    });
    w.bx(b"trak", |w| {
      w.full(b"tkhd", 0, 3, |w| {
        w.u32(0); w.u32(0); w.u32(1); w.u32(0); w.u32(movie_dur as u32);
        w.zeros(8); w.u16(0); w.u16(0); w.u16(0); w.u16(0);
        for m in MATRIX { w.u32(m) }
        w.u32(t.width << 16); w.u32(t.height << 16);
      });
      if shift > 0 {
        w.bx(b"edts", |w| w.full(b"elst", 0, 0, |w| {
          w.u32(1); w.u32(movie_dur as u32); w.i32(shift as i32); w.u16(1); w.u16(0);
        }));
      }
      w.bx(b"mdia", |w| {
        w.full(b"mdhd", 0, 0, |w| {
          w.u32(0); w.u32(0); w.u32(t.timescale); w.u32(media_dur as u32);
          w.u16(0x55c4); w.u16(0); // 'und'
        });
        w.full(b"hdlr", 0, 0, |w| { w.u32(0); w.bytes(b"vide"); w.zeros(12); w.bytes(b"VideoHandler\0"); });
        w.bx(b"minf", |w| {
          w.full(b"vmhd", 0, 1, |w| w.zeros(8));
          w.bx(b"dinf", |w| w.full(b"dref", 0, 0, |w| { w.u32(1); w.full(b"url ", 0, 1, |_| {}); }));
          w.bx(b"stbl", |w| stbl(w, t, first_offset, dts0));
        });
      });
    });
  });
  w.0
}

fn stbl(w: &mut W, t: &VideoTrack, first_offset: u64, dts0: i64) {
  w.full(b"stsd", 0, 0, |w| {
    w.u32(1);
    w.bx(b"avc1", |w| {
      w.zeros(6); w.u16(1); w.zeros(16);
      w.u16(t.width as u16); w.u16(t.height as u16);
      w.u32(0x480000); w.u32(0x480000); w.u32(0); w.u16(1);
      let mut name = [0u8; 32];
      let label = b"Optical H.264";
      name[0] = label.len() as u8;
      name[1..1 + label.len()].copy_from_slice(label);
      w.bytes(&name); w.u16(0x18); w.u16(0xffff);
      w.bx(b"avcC", |w| {
        w.u8(1); w.u8(t.sps[1]); w.u8(t.sps[2]); w.u8(t.sps[3]);
        w.u8(0xff); // 4-byte NAL lengths
        w.u8(0xe1); w.u16(t.sps.len() as u16); w.bytes(&t.sps);
        w.u8(1); w.u16(t.pps.len() as u16); w.bytes(&t.pps);
        // High profile: chroma 4:2:0, 8-bit, no SPS ext
        if matches!(t.sps[1], 100 | 110 | 122 | 144) { w.u8(0xfd); w.u8(0xf8); w.u8(0xf8); w.u8(0); }
      });
    });
  });
  // stts: decode-time deltas, run-length encoded
  let n = t.samples.len();
  let mut deltas: Vec<u32> = Vec::with_capacity(n);
  let max_pts = t.samples.iter().map(|s| s.1).max().unwrap_or(0);
  for i in 0..n {
    let d = if i + 1 < n { t.samples[i + 1].2 - t.samples[i].2 } else { t.end - max_pts };
    deltas.push(d.max(1) as u32);
  }
  let runs = rle(&deltas);
  w.full(b"stts", 0, 0, |w| { w.u32(runs.len() as u32); for (c, d) in &runs { w.u32(*c); w.u32(*d) } });
  // ctts only when there's reordering
  if t.samples.iter().any(|s| s.1 != s.2) {
    let offs: Vec<u32> = t.samples.iter().map(|s| (s.1 - s.2).max(0) as u32).collect();
    let runs = rle(&offs);
    w.full(b"ctts", 0, 0, |w| { w.u32(runs.len() as u32); for (c, d) in &runs { w.u32(*c); w.u32(*d) } });
  }
  let keys: Vec<u32> = t.samples.iter().enumerate().filter(|s| s.1.3).map(|s| s.0 as u32 + 1).collect();
  if keys.len() != n {
    w.full(b"stss", 0, 0, |w| { w.u32(keys.len() as u32); for k in &keys { w.u32(*k) } });
  }
  // one chunk holding every sample
  w.full(b"stsc", 0, 0, |w| { w.u32(1); w.u32(1); w.u32(n as u32); w.u32(1); });
  w.full(b"stsz", 0, 0, |w| { w.u32(0); w.u32(n as u32); for s in &t.samples { w.u32(s.0.len() as u32) } });
  if first_offset + t.samples.iter().map(|s| s.0.len() as u64).sum::<u64>() > u32::MAX as u64 {
    w.full(b"co64", 0, 0, |w| { w.u32(1); w.bytes(&first_offset.to_be_bytes()); });
  } else {
    w.full(b"stco", 0, 0, |w| { w.u32(1); w.u32(first_offset as u32); });
  }
  let _ = dts0;
}

fn rle(v: &[u32]) -> Vec<(u32, u32)> {
  let mut out: Vec<(u32, u32)> = Vec::new();
  for &d in v {
    match out.last_mut() {
      Some((c, x)) if *x == d => *c += 1,
      _ => out.push((1, d)),
    }
  }
  out
}
