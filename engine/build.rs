use std::{env, path::PathBuf};

fn main() {
  napi_build::setup();
  // libx264 is linked dynamically from the system (apt: libx264-dev). Bindings are generated
  // against the installed header so `x264_param_t`'s layout always matches the library.
  let include = env::var("X264_INCLUDE").unwrap_or_else(|_| "/usr/include".into());
  println!("cargo:rerun-if-env-changed=X264_INCLUDE");
  println!("cargo:rerun-if-changed=src/x264_wrapper.h");
  if let Ok(dir) = env::var("X264_LIB_DIR") {
    println!("cargo:rustc-link-search=native={dir}");
  }
  println!("cargo:rustc-link-lib=dylib=x264");
  let bindings = bindgen::Builder::default()
    .header("src/x264_wrapper.h")
    .clang_arg(format!("-I{include}"))
    .allowlist_function("x264_.*")
    .allowlist_type("x264_.*")
    .allowlist_var("X264_.*")
    .layout_tests(false)
    .generate()
    .expect("generate x264 bindings (is libx264-dev installed?)");
  let out = PathBuf::from(env::var("OUT_DIR").unwrap());
  bindings.write_to_file(out.join("x264.rs")).unwrap();
}
