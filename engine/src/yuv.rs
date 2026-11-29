//! RGBA → I420 (BT.709, limited range), parallel over row pairs.
use rayon::prelude::*;

#[derive(Clone)]
pub struct I420 {
  pub width: u32,
  pub height: u32,
  pub y: Vec<u8>,
  pub u: Vec<u8>,
  pub v: Vec<u8>,
}

impl I420 {
  pub fn new(width: u32, height: u32) -> Self {
    let (cw, ch) = (width.div_ceil(2) as usize, height.div_ceil(2) as usize);
    Self { width, height, y: vec![0; (width * height) as usize], u: vec![128; cw * ch], v: vec![128; cw * ch] }
  }
  pub fn cw(&self) -> u32 { self.width.div_ceil(2) }
  pub fn ch(&self) -> u32 { self.height.div_ceil(2) }
  pub fn bytes(&self) -> usize { self.y.len() + self.u.len() + self.v.len() }
}

// BT.709 limited-range coefficients, 16.16 fixed point.
const YR: i32 = 11966; const YG: i32 = 40254; const YB: i32 = 4064;
const UR: i32 = -6596; const UG: i32 = -22189; const UB: i32 = 28785;
const VR: i32 = 28785; const VG: i32 = -26145; const VB: i32 = -2640;

/// Convert straight-alpha RGBA (`src_w` wide) into `dst`, which may be smaller (cropped to even size).
/// Alpha is ignored (as ffmpeg's rgba → yuv420p does). Written as straight-line loops over row
/// pairs so the compiler vectorises them.
pub fn rgba_to_i420(src: &[u8], src_w: u32, dst: &mut I420) {
  let (w, h) = (dst.width as usize, dst.height as usize);
  let sw = src_w as usize;
  let cw = dst.cw() as usize;
  let I420 { y, u, v, .. } = dst;
  y.par_chunks_mut(w * 2)
    .zip(u.par_chunks_mut(cw))
    .zip(v.par_chunks_mut(cw))
    .enumerate()
    .for_each(|(cy, ((yrows, urow), vrow))| {
      let r0 = cy * 2;
      let r1 = (r0 + 1).min(h - 1);
      let s0 = &src[r0 * sw * 4..r0 * sw * 4 + w * 4];
      let s1 = &src[r1 * sw * 4..r1 * sw * 4 + w * 4];
      let rows = if r0 + 1 < h { 2 } else { 1 };
      let luma = |s: &[u8], out: &mut [u8]| {
        for (px, o) in s.chunks_exact(4).zip(out.iter_mut()) {
          *o = (((YR * px[0] as i32 + YG * px[1] as i32 + YB * px[2] as i32 + 32768) >> 16) + 16) as u8;
        }
      };
      luma(s0, &mut yrows[..w]);
      if rows == 2 { luma(s1, &mut yrows[w..2 * w]); }
      let pairs = w / 2;
      for cx in 0..pairs {
        let i = cx * 8;
        let r = (s0[i] as i32 + s0[i + 4] as i32 + s1[i] as i32 + s1[i + 4] as i32 + 2) >> 2;
        let g = (s0[i + 1] as i32 + s0[i + 5] as i32 + s1[i + 1] as i32 + s1[i + 5] as i32 + 2) >> 2;
        let b = (s0[i + 2] as i32 + s0[i + 6] as i32 + s1[i + 2] as i32 + s1[i + 6] as i32 + 2) >> 2;
        urow[cx] = (((UR * r + UG * g + UB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
        vrow[cx] = (((VR * r + VG * g + VB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
      }
      if cw > pairs {
        let i = pairs * 8;
        let (r, g, b) = ((s0[i] as i32 + s1[i] as i32 + 1) >> 1, (s0[i + 1] as i32 + s1[i + 1] as i32 + 1) >> 1, (s0[i + 2] as i32 + s1[i + 2] as i32 + 1) >> 1);
        urow[pairs] = (((UR * r + UG * g + UB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
        vrow[pairs] = (((VR * r + VG * g + VB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
      }
    });
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn white_black_gray() {
    let mut img = I420::new(2, 2);
    rgba_to_i420(&[255; 16], 2, &mut img);
    assert_eq!(img.y, vec![235; 4]);
    assert_eq!((img.u[0], img.v[0]), (128, 128));
    rgba_to_i420(&[0, 0, 0, 255].repeat(4), 2, &mut img);
    assert_eq!(img.y, vec![16; 4]);
  }
  #[test]
  fn crop_odd_source() {
    let src = vec![255u8; 5 * 3 * 4];
    let mut img = I420::new(4, 2);
    rgba_to_i420(&src, 5, &mut img);
    assert!(img.y.iter().all(|&v| v == 235));
  }
}
