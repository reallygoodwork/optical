//! Transparent overlays blended onto I420 frames (background video composited natively).
use crate::yuv::I420;
use rayon::prelude::*;

/// Premultiplied overlay in YUV space, cropped to the bounding box of its visible pixels.
/// Stored as Structure-of-Arrays `u8` planes so `blend` stays branchless and auto-vectorizes.
pub struct Overlay {
  /// Visible luma rows/cols: [y0, y1) × [x0, x1), even-aligned.
  pub y0: usize,
  pub y1: usize,
  pub x0: usize,
  pub x1: usize,
  pub bw: usize,
  /// per luma pixel in the box: alpha (0..255) and premultiplied alpha × Y / 255
  luma_a: Vec<u8>,
  luma_py: Vec<u8>,
  /// per chroma pixel in the box: alpha and premultiplied U, V
  chroma_a: Vec<u8>,
  chroma_pu: Vec<u8>,
  chroma_pv: Vec<u8>,
}

fn yuv(r: i32, g: i32, b: i32) -> (i32, i32, i32) {
  let y = ((11966 * r + 40254 * g + 4064 * b + 32768) >> 16) + 16;
  let u = ((-6596 * r - 22189 * g + 28785 * b + 32768) >> 16) + 128;
  let v = ((28785 * r - 26145 * g - 2640 * b + 32768) >> 16) + 128;
  (y, u.clamp(0, 255), v.clamp(0, 255))
}

/// Rounded x / 255 for x ≤ 65025, without a division.
#[inline(always)]
fn div255(x: u32) -> u32 {
  let x = x + 128;
  (x + (x >> 8)) >> 8
}

#[inline(always)]
fn blend_span(dst: &mut [u8], alpha: &[u8], premul: &[u8]) {
  for ((d, &a), &p) in dst.iter_mut().zip(alpha).zip(premul) {
    let out = p as u32 + div255(*d as u32 * (255u32 - a as u32));
    *d = out.min(255) as u8;
  }
}

impl Overlay {
  /// From straight-alpha RGBA `src` (`sw` wide), for a `w`×`h` (even) frame.
  pub fn from_rgba(src: &[u8], sw: usize, w: usize, h: usize) -> Self {
    let (mut y0, mut y1, mut x0, mut x1) = (h, 0, w, 0);
    for y in 0..h {
      let row = &src[y * sw * 4..y * sw * 4 + w * 4];
      if let Some(first) = row.chunks_exact(4).position(|p| p[3] != 0) {
        let last = w - 1 - row.chunks_exact(4).rev().position(|p| p[3] != 0).unwrap_or(0);
        y0 = y0.min(y); y1 = y + 1; x0 = x0.min(first); x1 = x1.max(last + 1);
      }
    }
    if y1 == 0 {
      return Self { y0: 0, y1: 0, x0: 0, x1: 0, bw: 0, luma_a: vec![], luma_py: vec![], chroma_a: vec![], chroma_pu: vec![], chroma_pv: vec![] };
    }
    let (y0, x0) = (y0 & !1, x0 & !1);
    let (y1, x1) = ((y1 + 1) & !1, ((x1 + 1) & !1));
    let (y1, x1) = (y1.min(h), x1.min(w));
    let bw = x1 - x0;
    let bh = y1 - y0;
    let mut luma_a = vec![0u8; bw * bh];
    let mut luma_py = vec![0u8; bw * bh];
    let band = (bw * 64).max(1);
    luma_a.par_chunks_mut(band).zip(luma_py.par_chunks_mut(band)).enumerate().for_each(|(bi, (a_band, py_band))| {
      let dy0 = bi * 64;
      let rows = a_band.len() / bw;
      for r in 0..rows {
        let dy = dy0 + r;
        let s = &src[((y0 + dy) * sw + x0) * 4..];
        let ar = &mut a_band[r * bw..(r + 1) * bw];
        let pr = &mut py_band[r * bw..(r + 1) * bw];
        for dx in 0..bw {
          let p = &s[dx * 4..dx * 4 + 4];
          let a = p[3];
          if a != 0 {
            let (y, _, _) = yuv(p[0] as i32, p[1] as i32, p[2] as i32);
            ar[dx] = a;
            pr[dx] = ((y as u32 * a as u32 + 127) / 255) as u8;
          }
        }
      }
    });
    let (cw, chh) = (bw / 2, bh / 2);
    let mut chroma_a = vec![0u8; cw * chh];
    let mut chroma_pu = vec![0u8; cw * chh];
    let mut chroma_pv = vec![0u8; cw * chh];
    let cband = (cw * 32).max(1);
    chroma_a
      .par_chunks_mut(cband)
      .zip(chroma_pu.par_chunks_mut(cband))
      .zip(chroma_pv.par_chunks_mut(cband))
      .enumerate()
      .for_each(|(bi, ((a_band, pu_band), pv_band))| {
        let cy0 = bi * 32;
        let rows = a_band.len() / cw.max(1);
        for r in 0..rows {
          let cy = cy0 + r;
          let ar = &mut a_band[r * cw..(r + 1) * cw];
          let ur = &mut pu_band[r * cw..(r + 1) * cw];
          let vr = &mut pv_band[r * cw..(r + 1) * cw];
          for cx in 0..cw {
            let (mut rr, mut gg, mut bb, mut aa) = (0u32, 0u32, 0u32, 0u32);
            for dy in 0..2 {
              for dx in 0..2 {
                let i = ((y0 + cy * 2 + dy) * sw + x0 + cx * 2 + dx) * 4;
                let a = src[i + 3] as u32;
                rr += src[i] as u32 * a; gg += src[i + 1] as u32 * a; bb += src[i + 2] as u32 * a; aa += a;
              }
            }
            if aa == 0 { continue; }
            let (_, u, v) = yuv((rr / aa) as i32, (gg / aa) as i32, (bb / aa) as i32);
            let a = (aa + 2) / 4;
            ar[cx] = a as u8;
            ur[cx] = ((u as u32 * a + 127) / 255) as u8;
            vr[cx] = ((v as u32 * a + 127) / 255) as u8;
          }
        }
      });
    Self { y0, y1, x0, x1, bw, luma_a, luma_py, chroma_a, chroma_pu, chroma_pv }
  }

  /// dst = overlay + dst × (1 − α), inside the bounding box only.
  pub fn blend(&self, dst: &mut I420) {
    if self.bw == 0 { return; }
    let w = dst.width as usize;
    let cwid = dst.cw() as usize;
    let (x0, x1, y0, y1, bw) = (self.x0, self.x1, self.y0, self.y1, self.bw);
    const ROWS: usize = 64;
    dst.y[y0 * w..y1 * w].par_chunks_mut(w * ROWS).enumerate().for_each(|(bi, band)| {
      let dy0 = bi * ROWS;
      for (r, row) in band.chunks_exact_mut(w).enumerate() {
        let off = (dy0 + r) * bw;
        blend_span(&mut row[x0..x1], &self.luma_a[off..off + bw], &self.luma_py[off..off + bw]);
      }
    });
    let cw = bw / 2;
    let (cx0, cy0, cy1) = (x0 / 2, y0 / 2, y1 / 2);
    const CROWS: usize = 32;
    for (plane, premul) in [(&mut dst.u, &self.chroma_pu), (&mut dst.v, &self.chroma_pv)] {
      plane[cy0 * cwid..cy1 * cwid].par_chunks_mut(cwid * CROWS).enumerate().for_each(|(bi, band)| {
        let dy0 = bi * CROWS;
        for (r, row) in band.chunks_exact_mut(cwid).enumerate() {
          let off = (dy0 + r) * cw;
          blend_span(&mut row[cx0..cx0 + cw], &self.chroma_a[off..off + cw], &premul[off..off + cw]);
        }
      });
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn opaque_white_box_over_black() {
    let (w, h) = (8usize, 8usize);
    let mut rgba = vec![0u8; w * h * 4];
    for y in 2..4 { for x in 2..6 { let i = (y * w + x) * 4; rgba[i..i + 4].copy_from_slice(&[255, 255, 255, 255]); } }
    let o = Overlay::from_rgba(&rgba, w, w, h);
    assert_eq!((o.x0, o.x1, o.y0, o.y1), (2, 6, 2, 4));
    let mut f = I420::new(8, 8);
    f.y.fill(16);
    o.blend(&mut f);
    assert_eq!(f.y[2 * 8 + 2], 235);
    assert_eq!(f.y[0], 16);
    assert_eq!(f.y[2 * 8 + 6], 16);
  }
  #[test]
  fn div255_exact() {
    for x in 0..=65025u32 { assert_eq!(div255(x), (x + 127) / 255, "{x}"); }
  }
  #[test]
  fn empty_overlay_is_noop() {
    let o = Overlay::from_rgba(&vec![0u8; 16 * 4], 4, 4, 4);
    let mut f = I420::new(4, 4);
    f.y.fill(50);
    o.blend(&mut f);
    assert!(f.y.iter().all(|&v| v == 50));
  }
}
