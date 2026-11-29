//! Takumi rendering with fonts, decoded images and stylesheets held once per engine.
use parking_lot::RwLock;
use std::{collections::HashMap, sync::Arc};
use takumi::prelude::*;
use takumi_core::resources::image_buffer::ImageBuffer;

pub struct Raster {
  pub fonts: RwLock<Fonts>,
  pub images: RwLock<HashMap<Arc<str>, ImageSource>>,
  pub cache: Cache,
}

pub struct FrameImage {
  pub key: String,
  pub width: u32,
  pub height: u32,
  pub data: Vec<u8>,
}

pub struct Job<'a> {
  pub node_json: &'a str,
  pub width: u32,
  pub height: u32,
  pub dpr: f32,
  pub css: &'a [String],
  pub time_ms: u64,
  pub frames: Vec<FrameImage>,
}

impl Raster {
  pub fn new() -> Self {
    Self { fonts: RwLock::new(Fonts::default()), images: RwLock::new(HashMap::new()), cache: Cache::shared() }
  }

  pub fn register_font(&self, name: &str, data: Vec<u8>, weight: Option<f32>, italic: bool) -> std::result::Result<(), String> {
    let o = FontOverride { family_name: Some(name.into()), weight, style: Some(if italic { FontStyle::italic() } else { FontStyle::normal() }), ..Default::default() };
    self.fonts.write().register(FontResource::new(data).override_info(o)).map(|_| ()).map_err(|e| e.to_string())
  }

  pub fn put_image(&self, src: &str, data: &[u8]) -> std::result::Result<(), String> {
    let img = self.cache.decode_image(data, ImageCacheMode::None).map_err(|e| format!("{src}: {e:?}"))?;
    self.images.write().insert(src.into(), img);
    Ok(())
  }

  pub fn has_image(&self, src: &str) -> bool {
    self.images.read().contains_key(src)
  }

  /// Per-frame pixel buffers (video frames, source layers) as images, keyed as the node refers to them.
  pub fn frame_images(frames: Vec<FrameImage>) -> std::result::Result<HashMap<Arc<str>, ImageSource>, String> {
    let mut m = HashMap::new();
    for f in frames {
      let buf = ImageBuffer::from_rgba_bytes(f.data, f.width, f.height).ok_or("frame buffer size mismatch")?;
      m.insert(Arc::<str>::from(f.key), ImageSource::from(buf));
    }
    Ok(m)
  }

  pub fn render(&self, j: Job) -> std::result::Result<Bitmap, String> {
    let extra = Self::frame_images(j.frames)?;
    self.render_with(j.node_json, j.width, j.height, j.dpr, j.css, j.time_ms, &extra, false).map(|r| r.0)
  }

  /// Lay out only (box geometry), no painting.
  #[allow(clippy::too_many_arguments)]
  pub fn layout(&self, node_json: &str, width: u32, height: u32, dpr: f32, css: &[String], time_ms: u64, extra: &HashMap<Arc<str>, ImageSource>) -> std::result::Result<MeasuredNode, String> {
    let node: Node = serde_json::from_str(node_json).map_err(|e| format!("node: {e}"))?;
    let mut images = self.images.read().clone();
    for (k, v) in extra {
      images.insert(k.clone(), v.clone());
    }
    let mut vp = Viewport::new((width, height));
    vp.device_pixel_ratio = dpr;
    let sheet = if css.is_empty() { Default::default() } else { self.cache.parse_stylesheet(css.to_vec()) };
    let fonts = self.fonts.read();
    let o = RenderOptions::builder().viewport(vp).node(node).fonts(&fonts).images(images).stylesheet(sheet).time_ms(time_ms).build();
    takumi::measure(o).map_err(|e| e.to_string())
  }

  /// Render, optionally also laying out the tree (for box geometry).
  #[allow(clippy::too_many_arguments)]
  pub fn render_with(&self, node_json: &str, width: u32, height: u32, dpr: f32, css: &[String], time_ms: u64, extra: &HashMap<Arc<str>, ImageSource>, want_layout: bool) -> std::result::Result<(Bitmap, Option<MeasuredNode>), String> {
    let j = Job { node_json, width, height, dpr, css, time_ms, frames: Vec::new() };
    let node: Node = serde_json::from_str(j.node_json).map_err(|e| format!("node: {e}"))?;
    let mut images = self.images.read().clone();
    for (k, v) in extra {
      images.insert(k.clone(), v.clone());
    }
    // width/height are device pixels (already multiplied by dpr), matching @takumi-rs/core
    let mut vp = Viewport::new((j.width, j.height));
    vp.device_pixel_ratio = j.dpr;
    let sheet = if j.css.is_empty() { Default::default() } else { self.cache.parse_stylesheet(j.css.to_vec()) };
    let fonts = self.fonts.read();
    let layout = if want_layout {
      let o = RenderOptions::builder().viewport(vp).node(node.clone()).fonts(&fonts).images(images.clone()).stylesheet(sheet.clone()).time_ms(j.time_ms).build();
      Some(takumi::measure(o).map_err(|e| e.to_string())?)
    } else {
      None
    };
    let opts = RenderOptions::builder().viewport(vp).node(node).fonts(&fonts).images(images).stylesheet(sheet).time_ms(j.time_ms).build();
    takumi::render(opts).map(|b| (b, layout)).map_err(|e| e.to_string())
  }
}
