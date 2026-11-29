
fn main() {
  napi_build::setup();
  #[cfg(feature = "x264")]
  x264();
}

#[cfg(feature = "x264")]
fn x264() {
  // libx264 is linked dynamically from the system (apt: libx264-dev). Bindings are generated
  // against the installed header so `x264_param_t`'s layout always matches the library.
  use std::{env, path::PathBuf};
  let include = env::var("X264_INCLUDE").unwrap_or_else(|_| "/usr/include".into());
  println!("cargo:rerun-if-env-changed=X264_INCLUDE");
  println!("cargo:rerun-if-changed=src/x264_wrapper.h");
  // Not linked: libx264 is opened at runtime (see x264.rs), so an engine built with x264 still
  // loads on machines without it and encodes with OpenH264 there.
  let bindings = bindgen::Builder::default()
    .header("src/x264_wrapper.h")
    .clang_arg(format!("-I{include}"))
    .allowlist_function("x264_.*")
    .allowlist_type("x264_.*")
    .allowlist_var("X264_.*")
    .layout_tests(false)
    .dynamic_library_name("X264Lib")
    .dynamic_link_require_all(true)
    .generate()
    .expect("generate x264 bindings (is libx264-dev installed?)");
  let out = PathBuf::from(env::var("OUT_DIR").unwrap());
  bindings.write_to_file(out.join("x264.rs")).unwrap();
}
