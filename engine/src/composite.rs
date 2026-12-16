//! Layer compositor. Each top-level layer is rasterised once at its rest pose and cached; frames
//! are assembled by compositing cached layers with their per-frame translate / scale (≤ 1) /
//! rotate / opacity, the way a browser animates transforms. Only layers whose content changes
//! are rasterised again.
use rayon::prelude::*;

/// A layer raster, premultiplied RGBA, cropped to its visible pixels.
pub struct LayerRaster {
  /// top-left of the crop in frame pixels (rest pose)
  pub x0: i32,
  pub y0: i32,
  pub w: usize,
  pub h: usize,
  pub data: Vec<u8>,
  /// transform origin (centre of the layer's box) in frame pixels
  pub cx: f32,
  pub cy: f32,
  /// covers the whole frame with alpha 255 (everything beneath it is hidden at rest pose)
  pub opaque_full: bool,
  /// set when the origin isn't known yet (computed by a layout pass the first time it's needed)
  pub origin: std::sync::OnceLock<(f32, f32)>,
}

impl LayerRaster {
  pub fn bytes(&self) -> usize {
    self.data.len()
  }

  /// From a straight-alpha frame-sized bitmap; `opaque_full` keeps the whole frame (backgrounds).
  pub fn from_straight(src: &[u8], fw: usize, fh: usize, cx: f32, cy: f32, opaque_full: bool) -> Self {
    let (mut y0, mut y1, mut x0, mut x1) = (fh, 0usize, fw, 0usize);
    if opaque_full {
      (y0, y1, x0, x1) = (0, fh, 0, fw);
    } else {
      for y in 0..fh {
        let row = &src[y * fw * 4..(y + 1) * fw * 4];
        if let Some(first) = row.chunks_exact(4).position(|p| p[3] != 0) {
          let last = fw - 1 - row.chunks_exact(4).rev().position(|p| p[3] != 0).unwrap_or(0);
          y0 = y0.min(y);
          y1 = y + 1;
          x0 = x0.min(first);
          x1 = x1.max(last + 1);
        }
      }
    }
    if y1 <= y0 || x1 <= x0 {
      return Self { x0: 0, y0: 0, w: 0, h: 0, data: vec![], cx, cy, opaque_full: false, origin: Default::default() };
    }
    let (w, h) = (x1 - x0, y1 - y0);
    let mut data = vec![0u8; w * h * 4];
    data.par_chunks_mut(w * 4).enumerate().for_each(|(r, out)| {
      let s = &src[((y0 + r) * fw + x0) * 4..((y0 + r) * fw + x1) * 4];
      for (o, p) in out.chunks_exact_mut(4).zip(s.chunks_exact(4)) {
        let a = p[3] as u32;
        o[0] = div255(p[0] as u32 * a) as u8;
        o[1] = div255(p[1] as u32 * a) as u8;
        o[2] = div255(p[2] as u32 * a) as u8;
        o[3] = p[3];
      }
    });
    let opaque_full = x0 == 0 && y0 == 0 && w == fw && h == fh && data.par_chunks(4096).all(|c| c.chunks_exact(4).all(|p| p[3] == 255));
    Self { x0: x0 as i32, y0: y0 as i32, w, h, data, cx, cy, opaque_full, origin: Default::default() }
  }

  /// Own a decoded media buffer directly, without a full-frame Takumi paint or crop.
  pub fn surface(mut data: Vec<u8>, w: usize, h: usize, x0: i32, y0: i32, fw: usize, fh: usize) -> Self {
    let mut opaque = true;
    for pixel in data.chunks_exact_mut(4) {
      let alpha = pixel[3] as u32;
      if alpha != 255 {
        opaque = false;
        for byte in &mut pixel[..3] { *byte = div255(*byte as u32 * alpha) as u8; }
      }
    }
    Self { data, w, h, x0, y0, cx: x0 as f32 + w as f32 * 0.5, cy: y0 as f32 + h as f32 * 0.5,
      opaque_full: opaque && x0 == 0 && y0 == 0 && w == fw && h == fh, origin: Default::default() }
  }

  pub fn needs_origin(p: &Pose) -> bool {
    !p.is_integer_shift()
  }
}

const LO: u32 = 0x00ff_00ff;

/// Lerp two packed pixels' even lanes (0x00AA00BB form) by f/256.
#[inline(always)]
fn lerp_lanes(a: u32, b: u32, f: u32) -> u32 {
  ((a * (256 - f) + b * f) >> 8) & LO
}

/// Scale both 8-bit lanes of `x` (0x00AA00BB form) by m/256.
#[inline(always)]
fn mul_lanes(x: u32, m: u32) -> u32 {
  ((x * m) >> 8) & LO
}

/// Packed premultiplied source-over: s + d·(255 − sa)/255, per byte.
#[inline(always)]
fn over_px(s: u32, d: u32) -> u32 {
  let inv = 255 - (s >> 24);
  if inv == 0 {
    return s;
  }
  let rb = (d & LO) * inv + 0x0080_0080;
  let rb = ((rb + ((rb >> 8) & LO)) >> 8) & LO;
  let ag = ((d >> 8) & LO) * inv + 0x0080_0080;
  let ag = ((ag + ((ag >> 8) & LO)) >> 8) & LO;
  // saturating add per byte (premultiplied inputs never overflow, except by rounding)
  let lo = (s & LO) + rb;
  let hi = ((s >> 8) & LO) + ag;
  let lo = (lo | (((lo & 0x0100_0100) >> 8) * 0xff)) & LO;
  let hi = (hi | (((hi & 0x0100_0100) >> 8) * 0xff)) & LO;
  lo | (hi << 8)
}

#[inline(always)]
fn as_px(b: &[u8]) -> &[u32] {
  // RGBA rows are 4-byte aligned in practice (allocator alignment); fall back to a copy-free
  // reinterpretation only when it is.
  let (pre, mid, post) = unsafe { b.align_to::<u32>() };
  assert!(pre.is_empty() && post.is_empty(), "pixel buffer not 4-byte aligned");
  mid
}

#[inline(always)]
fn as_px_mut(b: &mut [u8]) -> &mut [u32] {
  let (pre, mid, post) = unsafe { b.align_to_mut::<u32>() };
  assert!(pre.is_empty() && post.is_empty(), "pixel buffer not 4-byte aligned");
  mid
}

#[inline(always)]
fn div255(x: u32) -> u32 {
  let x = x + 128;
  (x + (x >> 8)) >> 8
}

/// Composite pose in frame pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pose {
  pub tx: f32,
  pub ty: f32,
  pub scale: f32,
  pub rotate_deg: f32,
  pub opacity: f32,
}

impl Pose {
  fn is_integer_shift(&self) -> bool {
    (self.scale - 1.0).abs() < 1e-6 && self.rotate_deg.abs() < 1e-6 && (self.tx - self.tx.round()).abs() < 1e-3 && (self.ty - self.ty.round()).abs() < 1e-3
  }
}

/// Each in-flight worker borrows an independent canvas. Track the actual picture
/// in that buffer, not seq-1: tasks may run and return buffers out of order.
#[derive(Default)]
pub struct Canvas {
  pub pixels: Vec<u8>,
  base: String,
  previous: Vec<Stamp>,
}

#[derive(PartialEq)]
struct Stamp {
  key: String,
  pose: Pose,
  rows: std::ops::Range<usize>,
}

impl Canvas {
  pub fn invalidate(&mut self) {
    self.base.clear();
    self.previous.clear();
  }

  pub fn paint(&mut self, fw: usize, fh: usize, base_key: &str, base: &[u8],
               layers: &[(&LayerRaster, Pose, (f32, f32))], keys: impl Iterator<Item = String>) {
    const BAND: usize = 16;
    let full = self.base != base_key || self.pixels.len() != fw * fh * 4;
    self.pixels.resize(fw * fh * 4, 0);
    let mut dirty = vec![full; fh.div_ceil(BAND)];
    let current: Vec<_> = layers.iter().zip(keys).map(|(&(l, pose, (cx, cy)), key)| {
      // Project the raster rectangle onto Y. Include a pixel for filtering and rounding.
      let (s, c) = pose.rotate_deg.to_radians().sin_cos();
      let mid = cy + pose.ty + pose.scale * (s * (l.x0 as f32 + l.w as f32 * 0.5 - cx)
        + c * (l.y0 as f32 + l.h as f32 * 0.5 - cy));
      let extent = pose.scale.abs() * (s.abs() * l.w as f32 + c.abs() * l.h as f32) * 0.5 + 1.0;
      let start = ((mid - extent).floor() as usize).min(fh) / BAND;
      let end = ((mid + extent).ceil() as usize).min(fh).div_ceil(BAND);
      Stamp { key, pose, rows: start..end }
    }).collect();
    if !full {
      for i in 0..current.len().max(self.previous.len()) {
        let (old, new) = (self.previous.get(i), current.get(i));
        if old != new {
          for stamp in [old, new].into_iter().flatten() {
            dirty[stamp.rows.clone()].fill(true);
          }
        }
      }
    }
    self.pixels.par_chunks_mut(fw * 4 * BAND).enumerate().for_each(|(b, band)| {
      if !dirty[b] { return; }
      let offset = b * fw * 4 * BAND;
      if base.len() == fw * fh * 4 {
        band.copy_from_slice(&base[offset..offset + band.len()]);
      } else {
        band.fill(0);
      }
      for (&(l, p, origin), stamp) in layers.iter().zip(&current) {
        if stamp.rows.contains(&b) {
          blit_band(band, b * BAND, fw, fh, l, p, origin);
        }
      }
    });
    self.base = base_key.to_owned();
    self.previous = current;
  }
}

/// dst (premultiplied RGBA, fw×fh) = layer ∘ pose over dst.
/// `origin`: transform origin (frame px); only read for scaled / rotated / sub-pixel poses.
pub fn blit(dst: &mut [u8], fw: usize, fh: usize, l: &LayerRaster, p: Pose, origin: (f32, f32)) {
  composite(dst, fw, fh, &[(l, p, origin)]);
}

/// Composite every layer, in order, one cache-sized band of rows at a time: the band stays in
/// L2 while all layers are applied, instead of streaming the whole frame once per layer.
pub fn composite(dst: &mut [u8], fw: usize, fh: usize, layers: &[(&LayerRaster, Pose, (f32, f32))]) {
  const BAND: usize = 16;
  dst.par_chunks_mut(fw * 4 * BAND).enumerate().for_each(|(b, band)| {
    for &(l, p, origin) in layers {
      blit_band(band, b * BAND, fw, fh, l, p, origin);
    }
  });
}

/// Rows [a, b) of the frame that fall in `band` (which starts at frame row `row0`).
#[inline]
fn for_rows(band: &mut [u8], row0: usize, a: usize, b: usize, fw: usize, mut f: impl FnMut(usize, &mut [u8])) {
  let n = band.len() / (fw * 4);
  for y in a.max(row0)..b.min(row0 + n) {
    f(y - a, &mut band[(y - row0) * fw * 4..(y - row0 + 1) * fw * 4]);
  }
}

fn blit_band(band: &mut [u8], row0: usize, fw: usize, fh: usize, l: &LayerRaster, p: Pose, origin: (f32, f32)) {
  if l.w == 0 || p.opacity <= 0.0 || p.scale <= 0.0 {
    return;
  }
  let op = (p.opacity.min(1.0) * 256.0).round() as u32; // 0..256
  if p.is_integer_shift() {
    let ox = l.x0 + p.tx.round() as i32;
    let oy = l.y0 + p.ty.round() as i32;
    let ys = oy.max(0) as usize;
    let ye = ((oy + l.h as i32).min(fh as i32)).max(0) as usize;
    let xs = ox.max(0);
    let xe = (ox + l.w as i32).min(fw as i32);
    if ys >= ye || xs >= xe {
      return;
    }
    let (xs, xe) = (xs as usize, xe as usize);
    for_rows(band, row0, ys, ye, fw, |r, row| {
      let sy = (ys as i64 + r as i64 - oy as i64) as usize;
      let srow = &l.data[sy * l.w * 4..(sy + 1) * l.w * 4];
      let sx0 = (xs as i32 - ox) as usize;
      let src = &srow[sx0 * 4..(sx0 + xe - xs) * 4];
      over_row(&mut row[xs * 4..xe * 4], src, op);
    });
    return;
  }
  // General affine: frame point q = C + T + S·R·(p − C), p = rest-pose frame point.
  let (sin, cos) = p.rotate_deg.to_radians().sin_cos();
  let ((cx, cy), s) = (origin, p.scale);
  let fwd = |x: f32, y: f32| {
    let (dx, dy) = (x - cx, y - cy);
    (cx + p.tx + s * (cos * dx - sin * dy), cy + p.ty + s * (sin * dx + cos * dy))
  };
  let corners = [
    fwd(l.x0 as f32, l.y0 as f32),
    fwd((l.x0 + l.w as i32) as f32, l.y0 as f32),
    fwd(l.x0 as f32, (l.y0 + l.h as i32) as f32),
    fwd((l.x0 + l.w as i32) as f32, (l.y0 + l.h as i32) as f32),
  ];
  let minx = corners.iter().map(|c| c.0).fold(f32::MAX, f32::min).floor().max(0.0) as usize;
  let maxx = (corners.iter().map(|c| c.0).fold(f32::MIN, f32::max).ceil() as i64).clamp(0, fw as i64) as usize;
  let miny = corners.iter().map(|c| c.1).fold(f32::MAX, f32::min).floor().max(0.0) as usize;
  let maxy = (corners.iter().map(|c| c.1).fold(f32::MIN, f32::max).ceil() as i64).clamp(0, fh as i64) as usize;
  if minx >= maxx || miny >= maxy {
    return;
  }
  // Inverse map, linear in the destination x along a row: raster coords (pixel centres at +.5)
  //   u(x) = u0 + du·x,  v(x) = v0 + dv·x
  let inv_s = 1.0 / s;
  let (du, dv) = (cos * inv_s, -sin * inv_s);
  let (dudy, dvdy) = (sin * inv_s, cos * inv_s);
  let ox = cx - l.x0 as f32 - 0.5;
  let oy = cy - l.y0 as f32 - 0.5;
  let (lw, lh) = (l.w as i32, l.h as i32);
  const ONE: f32 = 65536.0;
  for_rows(band, row0, miny, maxy, fw, |r, row| {
    let qy = (miny + r) as f32 + 0.5 - cy - p.ty;
    // u, v at qx = 0.5 (x index 0)
    let qx0 = 0.5 - cx - p.tx;
    let u0 = ox + du * qx0 + dudy * qy;
    let v0 = oy + dv * qx0 + dvdy * qy;
    // x range where −1 < u < w and −1 < v < h (anything else samples nothing)
    let (mut xa, mut xb) = (minx as f32, maxx as f32);
    for (o, d, hi) in [(u0, du, lw as f32), (v0, dv, lh as f32)] {
      if d.abs() < 1e-9 {
        if o <= -1.0 || o >= hi { return; }
      } else {
        let (t1, t2) = ((-1.0 - o) / d, (hi - o) / d);
        let (lo, up) = if t1 < t2 { (t1, t2) } else { (t2, t1) };
        xa = xa.max(lo.floor());
        xb = xb.min(up.ceil());
      }
    }
    if xa >= xb { return; }
    let (xa, xb) = (xa.max(0.0) as usize, (xb as usize).min(maxx));
    let mut u = ((u0 + du * xa as f32) * ONE) as i64;
    let mut v = ((v0 + dv * xa as f32) * ONE) as i64;
    let (dui, dvi) = ((du * ONE) as i64, (dv * ONE) as i64);
    let data = as_px(&l.data);
    let drow = as_px_mut(row);
    let lw_u = l.w;
    let fetch = |x: i32, y: i32| -> u32 { if x < 0 || y < 0 || x >= lw || y >= lh { 0 } else { data[y as usize * lw_u + x as usize] } };
    for x in xa..xb {
      let (ui, vi) = (u >> 16, v >> 16);
      let (fx, fy) = (((u >> 8) & 0xff) as u32, ((v >> 8) & 0xff) as u32);
      u += dui;
      v += dvi;
      if ui < -1 || vi < -1 || ui >= lw as i64 || vi >= lh as i64 { continue; }
      let (ui, vi) = (ui as i32, vi as i32);
      let (p00, p10, p01, p11) = if ui >= 0 && vi >= 0 && ui + 1 < lw && vi + 1 < lh {
        let i = vi as usize * lw_u + ui as usize;
        (data[i], data[i + 1], data[i + lw_u], data[i + lw_u + 1])
      } else {
        (fetch(ui, vi), fetch(ui + 1, vi), fetch(ui, vi + 1), fetch(ui + 1, vi + 1))
      };
      if (p00 | p10 | p01 | p11) == 0 { continue; }
      // separable bilinear on two lanes at a time (r,b) and (g,a)
      let rb = lerp_lanes(lerp_lanes(p00 & LO, p10 & LO, fx), lerp_lanes(p01 & LO, p11 & LO, fx), fy);
      let ag = lerp_lanes(lerp_lanes((p00 >> 8) & LO, (p10 >> 8) & LO, fx), lerp_lanes((p01 >> 8) & LO, (p11 >> 8) & LO, fx), fy);
      let (rb, ag) = if op >= 256 { (rb, ag) } else { (mul_lanes(rb, op), mul_lanes(ag, op)) };
      let src = rb | (ag << 8);
      if src >> 24 == 0 { continue; }
      drow[x] = over_px(src, drow[x]);
    }
  });
}

/// Source-over for one row of premultiplied pixels, source scaled by `op`/256.
#[inline]
fn over_row(dst: &mut [u8], src: &[u8], op: u32) {
  let (d, s) = (as_px_mut(dst), as_px(src));
  if op >= 256 {
    for (d, &s) in d.iter_mut().zip(s) {
      let a = s >> 24;
      if a == 255 { *d = s } else if a != 0 { *d = over_px(s, *d) }
    }
  } else {
    for (d, &s) in d.iter_mut().zip(s) {
      if s >> 24 == 0 { continue; }
      let s = mul_lanes(s & LO, op) | (mul_lanes((s >> 8) & LO, op) << 8);
      *d = over_px(s, *d);
    }
  }
}

/// Premultiplied → straight alpha, in place (for transparent frames).
pub fn demultiply(buf: &mut [u8]) {
  buf.par_chunks_mut(4096).for_each(|c| {
    for p in c.chunks_exact_mut(4) {
      let a = p[3] as u32;
      if a != 0 && a != 255 {
        for i in 0..3 {
          p[i] = ((p[i] as u32 * 255 + a / 2) / a).min(255) as u8;
        }
      }
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;
  fn layer(w: usize, h: usize, px: [u8; 4], x0: i32, y0: i32) -> LayerRaster {
    LayerRaster { x0, y0, w, h, data: px.repeat(w * h), cx: x0 as f32 + w as f32 / 2.0, cy: y0 as f32 + h as f32 / 2.0, opaque_full: false, origin: Default::default() }
  }
  const ID: Pose = Pose { tx: 0.0, ty: 0.0, scale: 1.0, rotate_deg: 0.0, opacity: 1.0 };
  #[test]
  fn reused_bands_match_full_render() {
    let mut canvas = Canvas::default();
    let base = [12, 20, 26, 255].repeat(96 * 132);
    let still = layer(60, 90, [30, 40, 50, 128], 15, 8);
    let moving = LayerRaster::surface([240, 60, 40, 128].repeat(16 * 16), 16, 16, 32, 24, 96, 132);
    for i in [0, 26, 12, 12, 100, -35, 75, 0] {
      let mut jobs = vec![(&still, ID, (still.cx, still.cy))];
      if i != 100 {
        jobs.push((&moving, Pose { ty: i as f32, rotate_deg: i as f32 * 1.5, ..ID }, (moving.cx, moving.cy)));
      }
      let mut expected = base.clone();
      composite(&mut expected, 96, 132, &jobs);
      canvas.paint(96, 132, "base", &base, &jobs, (0..jobs.len()).map(|i| i.to_string()));
      assert!(canvas.pixels == expected, "stale pixels at {i}");
    }
  }

  #[test]
  fn integer_shift_copies_exactly() {
    let mut dst = vec![0u8; 8 * 8 * 4];
    let l = layer(2, 2, [10, 20, 30, 255], 1, 1);
    blit(&mut dst, 8, 8, &l, Pose { tx: 3.0, ty: 2.0, ..ID }, (l.cx, l.cy));
    assert_eq!(&dst[(3 * 8 + 4) * 4..(3 * 8 + 4) * 4 + 4], &[10, 20, 30, 255]);
    assert_eq!(&dst[(1 * 8 + 1) * 4..(1 * 8 + 1) * 4 + 4], &[0, 0, 0, 0]);
  }
  #[test]
  fn opacity_and_offscreen_clip() {
    let mut dst = vec![0u8; 4 * 4 * 4];
    let l = layer(4, 4, [255, 255, 255, 255], 0, 0);
    blit(&mut dst, 4, 4, &l, Pose { tx: -2.0, opacity: 0.5, ..ID }, (l.cx, l.cy));
    assert!((127..=128).contains(&dst[3]));
    assert_eq!(dst[(2) * 4 + 3], 0);
  }
  #[test]
  fn affine_identity_matches_fast_path() {
    let mut a = vec![0u8; 16 * 16 * 4];
    let mut b = a.clone();
    let mut l = layer(6, 4, [0; 4], 3, 5);
    for (i, v) in l.data.iter_mut().enumerate() { *v = if i % 4 == 3 { 255 } else { (i * 7 % 256) as u8 }; }
    blit(&mut a, 16, 16, &l, ID, (l.cx, l.cy));
    blit(&mut b, 16, 16, &l, Pose { rotate_deg: 1e-3, ..ID }, (l.cx, l.cy));
    let diff = a.iter().zip(&b).map(|(x, y)| (*x as i32 - *y as i32).abs()).max().unwrap();
    assert!(diff <= 2, "max diff {diff}");
  }
  #[test]
  fn rotate_180_flips() {
    let mut dst = vec![0u8; 4 * 2 * 4];
    let mut l = layer(4, 2, [0, 0, 0, 255], 0, 0);
    l.data[0..4].copy_from_slice(&[255, 0, 0, 255]); // top-left red
    blit(&mut dst, 4, 2, &l, Pose { rotate_deg: 180.0, ..ID }, (l.cx, l.cy));
    let br = ((1 * 4) + 3) * 4;
    assert!(dst[br] > 200, "bottom-right should be red: {:?}", &dst[br..br + 4]);
  }
}

#[cfg(test)]
mod bench {
  use super::*;
  /// cargo test --release blit_speed -- --ignored --nocapture
  #[test]
  #[ignore]
  fn blit_speed() {
    let (fw, fh) = (1080usize, 1920usize);
    let src: Vec<u8> = (0..fw * fh * 4).map(|i| if i % 4 == 3 { 200 } else { (i % 251) as u8 }).collect();
    let l = LayerRaster::from_straight(&src, fw, fh, 540.0, 960.0, false);
    let mut dst = vec![255u8; fw * fh * 4];
    for (name, p) in [("shift", Pose { tx: 3.0, ty: 0.0, scale: 1.0, rotate_deg: 0.0, opacity: 1.0 }), ("rotate", Pose { tx: 0.0, ty: 0.0, scale: 1.0, rotate_deg: 7.0, opacity: 1.0 }), ("scale+fade", Pose { tx: 0.5, ty: 0.0, scale: 0.9, rotate_deg: 0.0, opacity: 0.6 })] {
      let t = std::time::Instant::now();
      for _ in 0..20 { blit(&mut dst, fw, fh, &l, p, (540.0, 960.0)); }
      let ms = t.elapsed().as_secs_f64() * 1000.0 / 20.0;
      eprintln!("{name}: {ms:.2} ms per 1080×1920 layer ({:.2} ns/px wall, {} threads)", ms * 1e6 / (fw * fh) as f64, rayon::current_num_threads());
    }
    let t = std::time::Instant::now();
    let mut img = crate::yuv::I420::new(fw as u32, fh as u32);
    for _ in 0..20 { crate::yuv::rgba_to_i420(&dst, fw as u32, &mut img); }
    eprintln!("rgba→i420: {:.2} ms", t.elapsed().as_secs_f64() * 1000.0 / 20.0);
  }
}
