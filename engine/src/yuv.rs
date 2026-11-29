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
      let rows = if r0 + 1 < h { 2 } else { 1 };
      for dy in 0..rows {
        let s = &src[(r0 + dy) * sw * 4..(r0 + dy) * sw * 4 + w * 4];
        let yr = &mut yrows[dy * w..dy * w + w];
        for (px, out) in s.chunks_exact(4).zip(yr.iter_mut()) {
          let (r, g, b) = (px[0] as i32, px[1] as i32, px[2] as i32);
          *out = (((YR * r + YG * g + YB * b + 32768) >> 16) + 16) as u8;
        }
      }
      for cx in 0..cw {
        let x0 = cx * 2;
        let cols = if x0 + 1 < w { 2 } else { 1 };
        let (mut r, mut g, mut b, mut n) = (0i32, 0i32, 0i32, 0i32);
        for dy in 0..rows {
          for dx in 0..cols {
            let i = ((r0 + dy) * sw + x0 + dx) * 4;
            r += src[i] as i32; g += src[i + 1] as i32; b += src[i + 2] as i32; n += 1;
          }
        }
        let (r, g, b) = (r / n, g / n, b / n);
        urow[cx] = (((UR * r + UG * g + UB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
        vrow[cx] = (((VR * r + VG * g + VB * b + 32768) >> 16) + 128).clamp(0, 255) as u8;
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
