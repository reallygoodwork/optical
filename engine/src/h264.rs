//! H.264 encoders behind one interface: x264 (GPL, optional feature, best compression) and
//! OpenH264 (BSD, always built in). `Encoder::new` picks per `EncoderConfig::encoder`.
use crate::yuv::I420;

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
  /// Worker threads for this job. Small by default: parallelism comes from running jobs side by side.
  pub threads: u32,
  /// x264 rate-control lookahead in frames.
  pub lookahead: u32,
  pub bframes: u32,
  pub keyint: u32,
  pub sync_lookahead: bool,
  /// "auto" (x264 when built in, else OpenH264), "x264" or "openh264".
  pub encoder: String,
}

/// Encoders usable here, best first: x264 needs the feature *and* libx264 on this machine.
pub fn available() -> Vec<&'static str> {
  let mut v = Vec::new();
  #[cfg(feature = "x264")]
  if crate::x264::available() {
    v.push("x264");
  }
  v.push("openh264");
  v
}

pub enum Encoder {
  #[cfg(feature = "x264")]
  X264(crate::x264::X264),
  OpenH264(OpenH264),
}

impl Encoder {
  pub fn new(c: &EncoderConfig) -> Result<Self, String> {
    match c.encoder.as_str() {
      // x264 when it's built in and installed, otherwise OpenH264
      "auto" => {
        #[cfg(feature = "x264")]
        if crate::x264::available() {
          return crate::x264::X264::new(c).map(Self::X264);
        }
        OpenH264::new(c).map(Self::OpenH264)
      }
      #[cfg(feature = "x264")]
      "x264" => crate::x264::X264::new(c).map(Self::X264),
      #[cfg(not(feature = "x264"))]
      "x264" => Err("this engine was built without x264 (feature \"x264\"); use encoder \"openh264\"".into()),
      "openh264" => OpenH264::new(c).map(Self::OpenH264),
      e => Err(format!("unknown encoder {e}; available: {}", available().join(", "))),
    }
  }

  pub fn name(&self) -> &'static str {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(_) => "x264",
      Self::OpenH264(_) => "openh264",
    }
  }

  /// Encode picture number `pts` (0, 1, 2…). `force_p`: no B-frame may span this picture.
  pub fn encode(&mut self, img: &I420, pts: i64, #[allow(unused)] force_p: bool) -> Result<Option<Sample>, String> {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(e) => e.encode(img, pts, force_p),
      Self::OpenH264(e) => e.encode(img, pts),
    }
  }

  pub fn delayed(&self) -> i32 {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(e) => e.delayed(),
      Self::OpenH264(_) => 0,
    }
  }

  pub fn flush_one(&mut self) -> Result<Option<Sample>, String> {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(e) => e.flush_one(),
      Self::OpenH264(_) => Ok(None),
    }
  }

  pub fn sps(&self) -> &[u8] {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(e) => &e.sps,
      Self::OpenH264(e) => &e.sps,
    }
  }

  pub fn pps(&self) -> &[u8] {
    match self {
      #[cfg(feature = "x264")]
      Self::X264(e) => &e.pps,
      Self::OpenH264(e) => &e.pps,
    }
  }
}

/* ------------------------------------------------------------------------------------------
 * OpenH264 (Cisco, BSD-2-Clause), compiled from source. Constrained Baseline: no B-frames, no
 * CABAC, so files are larger than x264's at the same quality.
 * ----------------------------------------------------------------------------------------*/

pub struct OpenH264 {
  enc: openh264::encoder::Encoder,
  pub sps: Vec<u8>,
  pub pps: Vec<u8>,
}

// Driven from one thread at a time (the video job's encoder lock).
unsafe impl Send for OpenH264 {}

/// x264-style CRF → OpenH264 QP. Constrained Baseline needs a slightly lower QP for similar
/// quality; calibrated by SSIM against x264 on the benchmark corpus.
fn qp_for(crf: f32) -> u8 {
  (crf - 1.0).round().clamp(10.0, 45.0) as u8
}

impl OpenH264 {
  pub fn new(c: &EncoderConfig) -> Result<Self, String> {
    use openh264::encoder::*;
    let qp = qp_for(c.crf);
    let cfg = EncoderConfig::new()
      // Measured on the corpus: camera mode is ~2× faster than screen-content mode for the same
      // size and SSIM (the non-real-time usage types are rejected by this OpenH264 build).
      .usage_type(UsageType::CameraVideoRealTime)
      .rate_control_mode(RateControlMode::Off)
      .qp(QpRange::new(qp, qp))
      .max_frame_rate(FrameRate::from_hz(c.fps as f32))
      .skip_frames(false)
      .scene_change_detect(true)
      .intra_frame_period(IntraFramePeriod::from_num_frames(c.keyint.max(1)))
      .num_threads(c.threads.clamp(1, 4) as u16)
      .complexity(Complexity::High)
      .vui(VuiConfig::bt709());
    let enc = Encoder::with_api_config(openh264::OpenH264API::from_source(), cfg).map_err(|e| format!("openh264: {e}"))?;
    Ok(Self { enc, sps: Vec::new(), pps: Vec::new() })
  }

  fn encode(&mut self, img: &I420, pts: i64) -> Result<Option<Sample>, String> {
    use openh264::formats::YUVSlices;
    let (w, h) = (img.width as usize, img.height as usize);
    let src = YUVSlices::new((&img.y, &img.u, &img.v), (w, h), (w, img.cw() as usize, img.cw() as usize));
    let bs = self.enc.encode(&src).map_err(|e| format!("openh264: {e}"))?;
    let mut data = Vec::new();
    let mut key = false;
    for li in 0..bs.num_layers() {
      let Some(layer) = bs.layer(li) else { continue };
      for ni in 0..layer.nal_count() {
        let Some(nal) = layer.nal_unit(ni) else { continue };
        let body = strip_start_code(nal);
        let Some(&hdr) = body.first() else { continue };
        match hdr & 0x1f {
          7 => self.sps = body.to_vec(),
          8 => self.pps = body.to_vec(),
          t => {
            if t == 5 { key = true; }
            if t == 9 { continue; } // access unit delimiters aren't needed in MP4
            data.extend_from_slice(&(body.len() as u32).to_be_bytes());
            data.extend_from_slice(body);
          }
        }
      }
    }
    Ok((!data.is_empty()).then_some(Sample { data, pts, dts: pts, key }))
  }
}

fn strip_start_code(n: &[u8]) -> &[u8] {
  if n.starts_with(&[0, 0, 0, 1]) { &n[4..] } else if n.starts_with(&[0, 0, 1]) { &n[3..] } else { n }
}

#[cfg(test)]
mod tests {
  use super::*;
  fn cfg(encoder: &str) -> EncoderConfig {
    EncoderConfig { width: 64, height: 48, fps: 30, crf: 20.0, preset: "veryfast".into(), threads: 1, lookahead: 0, bframes: 0, keyint: 250, sync_lookahead: false, encoder: encoder.into() }
  }
  #[test]
  fn openh264_encodes_keyframe_with_headers() {
    let mut e = Encoder::new(&cfg("openh264")).unwrap();
    assert_eq!(e.name(), "openh264");
    let mut img = I420::new(64, 48);
    img.y.fill(120);
    let s = e.encode(&img, 0, false).unwrap().expect("a picture");
    assert!(s.key);
    assert_eq!(e.sps()[0] & 0x1f, 7);
    assert_eq!(e.pps()[0] & 0x1f, 8);
    let len = u32::from_be_bytes([s.data[0], s.data[1], s.data[2], s.data[3]]) as usize;
    assert!(len + 4 <= s.data.len());
    let s2 = e.encode(&img, 1, false).unwrap().expect("a picture");
    assert!(!s2.key);
  }
  #[test]
  fn auto_prefers_x264_when_built_in() {
    let e = Encoder::new(&cfg("auto")).unwrap();
    assert_eq!(e.name(), available()[0]);
  }
}
