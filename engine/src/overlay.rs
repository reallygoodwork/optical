//! Transparent overlays blended onto I420 frames (background video composited natively).
use crate::yuv::I420;
use rayon::prelude::*;

/// Premultiplied overlay in YUV space, cropped to the bounding box of its visible pixels.
pub struct Overlay {
  /// Visible luma rows/cols: [y0, y1) × [x0, x1), even-aligned.
  pub y0: usize,
  pub y1: usize,
  pub x0: usize,
  pub x1: usize,
  pub bw: usize,
  /// per luma pixel in the box: (alpha 0..255, alpha × Y)
  luma: Vec<(u8, u16)>,
  /// per chroma pixel in the box: (alpha, alpha × U, alpha × V)
  chroma: Vec<(u8, u16, u16)>,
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
      return Self { y0: 0, y1: 0, x0: 0, x1: 0, bw: 0, luma: vec![], chroma: vec![] };
    }
    let (y0, x0) = (y0 & !1, x0 & !1);
    let (y1, x1) = ((y1 + 1) & !1, ((x1 + 1) & !1));
    let (y1, x1) = (y1.min(h), x1.min(w));
    let bw = x1 - x0;
    let bh = y1 - y0;
    let mut luma = vec![(0u8, 0u16); bw * bh];
    luma.par_chunks_mut(bw).enumerate().for_each(|(dy, row)| {
      let s = &src[((y0 + dy) * sw + x0) * 4..];
      for (dx, out) in row.iter_mut().enumerate() {
        let p = &s[dx * 4..dx * 4 + 4];
        let a = p[3];
        if a != 0 {
          let (y, _, _) = yuv(p[0] as i32, p[1] as i32, p[2] as i32);
          *out = (a, ((y as u32 * a as u32 + 127) / 255) as u16);
        }
      }
    });
    let (cw, chh) = (bw / 2, bh / 2);
    let mut chroma = vec![(0u8, 0u16, 0u16); cw * chh];
    chroma.par_chunks_mut(cw.max(1)).enumerate().for_each(|(cy, row)| {
      for (cx, out) in row.iter_mut().enumerate() {
        let (mut ar, mut ag, mut ab, mut aa) = (0u32, 0u32, 0u32, 0u32);
        for dy in 0..2 {
          for dx in 0..2 {
            let i = ((y0 + cy * 2 + dy) * sw + x0 + cx * 2 + dx) * 4;
            let a = src[i + 3] as u32;
            ar += src[i] as u32 * a; ag += src[i + 1] as u32 * a; ab += src[i + 2] as u32 * a; aa += a;
          }
        }
        if aa == 0 { continue; }
        // colour of the block weighted by coverage; alpha is the block's mean coverage
        let (r, g, b) = ((ar / aa) as i32, (ag / aa) as i32, (ab / aa) as i32);
        let (_, u, v) = yuv(r, g, b);
        let a = (aa + 2) / 4;
        *out = (a as u8, ((u as u32 * a + 127) / 255) as u16, ((v as u32 * a + 127) / 255) as u16);
      }
    });
    Self { y0, y1, x0, x1, bw, luma, chroma }
  }

  /// dst = overlay + dst × (1 − α), inside the bounding box only.
  pub fn blend(&self, dst: &mut I420) {
    if self.bw == 0 { return; }
    let w = dst.width as usize;
    let cwid = dst.cw() as usize;
    let (x0, x1, y0, y1, bw) = (self.x0, self.x1, self.y0, self.y1, self.bw);
    dst.y[y0 * w..y1 * w].par_chunks_mut(w).enumerate().for_each(|(dy, row)| {
      let src = &self.luma[dy * bw..dy * bw + bw];
      for (d, &(a, py)) in row[x0..x1].iter_mut().zip(src) {
        if a == 255 { *d = py as u8 } else if a != 0 { *d = (py as u32 + div255(*d as u32 * (255 - a as u32))) as u8 }
      }
    });
    let cw = bw / 2;
    let (cx0, cy0, cy1) = (x0 / 2, y0 / 2, y1 / 2);
    for (plane, which) in [(&mut dst.u, 0), (&mut dst.v, 1)] {
      plane[cy0 * cwid..cy1 * cwid].par_chunks_mut(cwid).enumerate().for_each(|(dy, row)| {
        let src = &self.chroma[dy * cw..dy * cw + cw];
        for (d, &(a, pu, pv)) in row[cx0..cx0 + cw].iter_mut().zip(src) {
          let p = if which == 0 { pu } else { pv } as u32;
          if a == 255 { *d = p as u8 } else if a != 0 { *d = (p + div255(*d as u32 * (255 - a as u32))).min(255) as u8 }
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
