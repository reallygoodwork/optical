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

  pub fn render(&self, j: Job) -> std::result::Result<Bitmap, String> {
    let node: Node = serde_json::from_str(j.node_json).map_err(|e| format!("node: {e}"))?;
    let mut images = self.images.read().clone();
    for f in j.frames {
      let buf = ImageBuffer::from_rgba_bytes(f.data, f.width, f.height).ok_or("frame buffer size mismatch")?;
      images.insert(f.key.into(), ImageSource::from(buf));
    }
    // width/height are device pixels (already multiplied by dpr), matching @takumi-rs/core
    let mut vp = Viewport::new((j.width, j.height));
    vp.device_pixel_ratio = j.dpr;
    let sheet = if j.css.is_empty() { Default::default() } else { self.cache.parse_stylesheet(j.css.to_vec()) };
    let fonts = self.fonts.read();
    let opts = RenderOptions::builder().viewport(vp).node(node).fonts(&fonts).images(images).stylesheet(sheet).time_ms(j.time_ms).build();
    takumi::render(opts).map_err(|e| e.to_string())
  }
}
