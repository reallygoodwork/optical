//! Thin safe wrapper over libx264 (dynamically linked from the system).
#![allow(non_upper_case_globals, non_camel_case_types, non_snake_case, dead_code, clippy::all)]

mod sys {
  include!(concat!(env!("OUT_DIR"), "/x264.rs"));
}

use crate::yuv::I420;
use std::ffi::CString;

/// One encoded access unit: AVCC (4-byte length prefixed) NAL units for one picture.
pub struct Sample {
  pub data: Vec<u8>,
  pub pts: i64,
  pub dts: i64,
  pub key: bool,
}

#[derive(Clone, Debug)]
pub struct EncoderConfig {
  pub width: u32,
  pub height: u32,
  pub fps: u32,
  pub crf: f32,
  pub preset: String,
  /// x264 worker threads for this job. Small by default: parallelism comes from running jobs side by side.
  pub threads: u32,
  /// Rate-control lookahead in frames. Each frame of lookahead holds ~1.5 B/px of YUV.
  pub lookahead: u32,
  pub bframes: u32,
  pub keyint: u32,
  pub sync_lookahead: bool,
}

pub struct Encoder {
  h: *mut sys::x264_t,
  pic: sys::x264_picture_t,
  pub sps: Vec<u8>,
  pub pps: Vec<u8>,
}

// The encoder is only ever driven from one thread at a time.
unsafe impl Send for Encoder {}

impl Encoder {
  pub fn new(c: &EncoderConfig) -> Result<Self, String> {
    unsafe {
      let mut p: sys::x264_param_t = std::mem::zeroed();
      let preset = CString::new(c.preset.as_str()).map_err(|e| e.to_string())?;
      if sys::x264_param_default_preset(&mut p, preset.as_ptr(), std::ptr::null()) < 0 {
        return Err(format!("unknown x264 preset {}", c.preset));
      }
      p.i_log_level = sys::X264_LOG_ERROR as i32;
      p.i_width = c.width as i32;
      p.i_height = c.height as i32;
      p.i_csp = sys::X264_CSP_I420 as i32;
      p.i_fps_num = c.fps;
      p.i_fps_den = 1;
      p.i_timebase_num = 1;
      p.i_timebase_den = c.fps;
      // pictures are numbered consecutively (see video::retime); rate control sees a steady rate
      p.b_vfr_input = 0;
      p.i_threads = c.threads.max(1) as i32;
      p.b_sliced_threads = 0;
      // threaded lookahead: frames are analysed ahead on their own thread instead of inside encode()
      p.i_sync_lookahead = if c.sync_lookahead { -1 } else { 0 };
      p.rc.i_rc_method = sys::X264_RC_CRF as i32;
      p.rc.f_rf_constant = c.crf;
      p.rc.i_lookahead = c.lookahead as i32;
      p.i_bframe = c.bframes as i32;
      if c.bframes == 0 { p.i_bframe_pyramid = 0; }
      p.i_keyint_max = c.keyint as i32;
      p.b_annexb = 0;
      p.b_repeat_headers = 0;
      p.b_aud = 0;
      p.vui.b_fullrange = 0;
      p.vui.i_colorprim = 1; // BT.709
      p.vui.i_transfer = 1;
      p.vui.i_colmatrix = 1;
      let high = CString::new("high").unwrap();
      sys::x264_param_apply_profile(&mut p, high.as_ptr());

      let h = sys::x264_encoder_open_164(&mut p);
      if h.is_null() {
        return Err("x264_encoder_open failed".into());
      }
      let mut nals: *mut sys::x264_nal_t = std::ptr::null_mut();
      let mut n = 0i32;
      if sys::x264_encoder_headers(h, &mut nals, &mut n) < 0 {
        sys::x264_encoder_close(h);
        return Err("x264_encoder_headers failed".into());
      }
      let (mut sps, mut pps) = (Vec::new(), Vec::new());
      for nal in std::slice::from_raw_parts(nals, n as usize) {
        let bytes = std::slice::from_raw_parts(nal.p_payload, nal.i_payload as usize);
        // AVCC: skip the 4-byte length prefix
        match nal.i_type {
          7 => sps = bytes[4..].to_vec(),
          8 => pps = bytes[4..].to_vec(),
          _ => {}
        }
      }
      let mut pic: sys::x264_picture_t = std::mem::zeroed();
      sys::x264_picture_init(&mut pic);
      pic.img.i_csp = sys::X264_CSP_I420 as i32;
      pic.img.i_plane = 3;
      Ok(Self { h, pic, sps, pps })
    }
  }

  /// `force_p`: code this picture as a reference (P) frame, so no B-frame spans it.
  pub fn encode(&mut self, img: &I420, pts: i64, force_p: bool) -> Result<Option<Sample>, String> {
    unsafe {
      self.pic.i_pts = pts;
      self.pic.i_type = if force_p { sys::X264_TYPE_P as i32 } else { sys::X264_TYPE_AUTO as i32 };
      self.pic.img.plane[0] = img.y.as_ptr() as *mut u8;
      self.pic.img.plane[1] = img.u.as_ptr() as *mut u8;
      self.pic.img.plane[2] = img.v.as_ptr() as *mut u8;
      self.pic.img.i_stride[0] = img.width as i32;
      self.pic.img.i_stride[1] = img.cw() as i32;
      self.pic.img.i_stride[2] = img.cw() as i32;
      let pic = &mut self.pic as *mut _;
      self.call(pic)
    }
  }

  pub fn delayed(&self) -> i32 {
    unsafe { sys::x264_encoder_delayed_frames(self.h) }
  }

  /// Drain one delayed frame.
  pub fn flush_one(&mut self) -> Result<Option<Sample>, String> {
    unsafe { self.call(std::ptr::null_mut()) }
  }

  unsafe fn call(&mut self, pic: *mut sys::x264_picture_t) -> Result<Option<Sample>, String> {
    unsafe {
      let mut nals: *mut sys::x264_nal_t = std::ptr::null_mut();
      let mut n = 0i32;
      let mut out: sys::x264_picture_t = std::mem::zeroed();
      let size = sys::x264_encoder_encode(self.h, &mut nals, &mut n, pic, &mut out);
      if size < 0 {
        return Err("x264_encoder_encode failed".into());
      }
      if size == 0 {
        return Ok(None);
      }
      // NAL payloads are contiguous in memory
      let data = std::slice::from_raw_parts((*nals).p_payload, size as usize).to_vec();
      Ok(Some(Sample { data, pts: out.i_pts, dts: out.i_dts, key: out.b_keyframe != 0 }))
    }
  }
}

impl Drop for Encoder {
  fn drop(&mut self) {
    unsafe { sys::x264_encoder_close(self.h) }
  }
}
